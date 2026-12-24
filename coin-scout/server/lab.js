/* Coin Scout shadow lab: a nightly job that replays the bot's buy rules and exits on every coin in the learning log,
   so settings can be judged on hundreds of coins instead of waiting months for real paper trades.
   It only reports. It never changes settings and never touches storage.json.
   Reads:  DATA/learn-min.jsonl (only the new part since the last run; v38+ lines carry features, decisions and safety verdicts)
           DATA/cfg.json (the current settings, without secrets, written by server.js)
   Writes: DATA/lab/coins-YYYY-MM-DD.jsonl (compact copies of coins whose pool reached $15K), DATA/lab/res-*.json (cached results),
           DATA/lab-state.json, DATA/lab-report.json (read by the bot for the 9 PM summary and the dashboard)
   Runs from systemd (coin-scout-lab.timer, 8:40 PM Pacific) at the lowest priority with a memory cap. */
'use strict';
const fs = require('fs'), path = require('path'), readline = require('readline');
const DATA = process.env.COINSCOUT_DATA || '/var/lib/coin-scout';
const LAB = path.join(DATA, 'lab'); fs.mkdirSync(LAB, {recursive:true});
const STATE = path.join(DATA, 'lab-state.json'), REPORT = path.join(DATA, 'lab-report.json');
const LAB_VERSION = 2;            // bump when the replay logic changes, so cached day results are redone
const KEEP_DAYS = 30, MIN_LIQ_KEEP = 15000;
/* costs, calibrated so replaying the bot's exits on its 50 real trades gives their real result (−$3.41 vs −$3.39 a trade):
   the fill is 10% worse than the price feed on entry and 0.5% worse on exit, plus the network fee; stops overshoot like the real ones */
const COST = [0.10, 0.005], SLIP = 0.0234;
/* before suggesting anything: 7+ test days, 200+ trades on days the pick hadn't seen, 50+ for the current settings,
   $1+ a trade better, and better on 70% of those days */
const GUARD = {minDays:7, minOosTrades:200, minCurrent:50, minEdgeUsd:1, minDayShare:0.7};
const laDay = t => new Intl.DateTimeFormat('en-CA', {timeZone:'America/Los_Angeles'}).format(new Date(t));

let CFG = {};
try{ CFG = JSON.parse(fs.readFileSync(path.join(DATA, 'cfg.json'), 'utf8')) || {}; }catch(e){}
const num = (k, d) => CFG[k] !== '' && CFG[k] != null && isFinite(+CFG[k]) ? +CFG[k] : d;
const SIZE = num('tradeSize', 50), NETFEE = num('netFee', 0.3);
/* the bot's exits; with no quick-flip target ('let winners run') it sells at the take-profit % (a half sale there is not modelled) */
const LIVE = {X:num('minLiq', 40000), tpUsd:num('tpUsd', 10), tpPct:num('tpUsd', 10) > 0 ? null : num('takeProfit', 100) / 100, stop:num('stopLoss', 10) / 100,
  beAt:num('beAt', 6) / 100, trailStart:num('trailStart', 12) / 100, trail:num('trail', 5) / 100, hold:num('maxHoldMin', 30), liqPull:num('liqPull', 35) / 100};
const RULES = {minMcap:num('minMcap', 30000), maxMcap:num('maxMcap', 3e6), minAge:num('minAgeMin', 5), maxAgeHr:num('maxAgeHr', 24),
  maxPump1h:num('maxPump1h', 400) / 100, chart:CFG.useChart !== false};
/* the bot's own 'wait' reasons that the lab can't work out from minute prices: if the bot said one of these at that minute, no entry */
const UNMODELLED = new Set(['Not enough trading', 'More sellers than buyers', 'Still on the pump.fun curve']);

/* ---------- replay one trade on a coin's minute prices: [seconds since first sight, price / first price, pool $] ---------- */
const cpOut = (g, L) => g > 0 ? g / (1 + g / (Math.max(L || 0, 1) / 2)) : 0;
function sim(mp, entrySec, P){
  let k0 = -1;
  for (let i = 0; i < mp.length; i++) if (mp[i][0] >= entrySec){ const p = mp[i]; if (p[0] - entrySec <= 90 && p[1] > 0 && (p[2] == null || p[2] > 0)) k0 = i; break; }
  if (k0 < 0) return null;
  const [s0, r0, L0] = mp[k0], Lb = L0 == null ? 1e9 : L0, inv = SIZE - NETFEE;
  const tokens = inv / (r0 * (1 + inv / (Lb / 2)) * (1 + COST[0]));
  const value = (r, L) => cpOut(tokens * r, L == null ? 1e9 : L) * (1 - COST[1]) - NETFEE;
  const net0 = value(r0, L0) / SIZE - 1, tp = P.tpUsd > 0 ? P.tpUsd / SIZE : P.tpPct || null;
  let peak = -1, be = false, missN = 0, missAt = null, prevL = L0, last = null;
  for (let i = k0 + 1; i < mp.length; i++){
    const [sec, r, L] = mp[i];
    if (r == null){ if (missAt == null) missAt = sec; if (++missN >= 3 || sec - missAt >= 120) return {net:-1, why:'rug'}; continue; }
    missN = 0; missAt = null;
    const net = value(r, L) / SIZE - 1; last = net;
    const collapsed = L != null && prevL > 0 && L < 0.5 * prevL;
    if (P.liqPull && L0 && L != null && L < L0 * Math.sqrt(Math.max(r, 1e-12) / r0) * (1 - P.liqPull)) return {net, why:'liqpull'};
    peak = Math.max(peak, net); if (P.beAt && peak >= P.beAt) be = true;
    if (tp != null && net >= tp) return {net:tp, why:'tp'};
    const stop = be ? 0 : -P.stop;
    if (net <= stop) return {net:collapsed ? net : Math.max(net, Math.min(stop - SLIP, net0)), why:be ? 'be' : 'stop'};
    if (peak >= P.trailStart && 1 + net <= (1 + peak) * (1 - P.trail)){ const lvl = (1 + peak) * (1 - P.trail) - 1; return {net:collapsed ? net : Math.max(net, lvl - SLIP), why:'trail'}; }
    if (sec - s0 >= P.hold * 60) return {net, why:'time'};
    if (L != null) prevL = L;
  }
  return last != null ? {net:last, why:'end'} : null;   // the minute prices ran out first: valued at the last price
}
/* What the bot knew about a coin's safety by `sec` (+2 min for its checks to run): its own hard rejections, else the latest
   RugCheck verdict (its own or the shadow check). A verdict taken later isn't used, so later rugs don't flatter the replay. */
function verdictAt(c, sec){
  if ((c.ev || []).some(e => e[1] === 'rejected' && e[2] !== 'Too old' && e[0] <= sec + 120)) return 'bad';
  const vs = [c.rc, c.rcs].filter(v => v && v.dt != null && v.dt <= sec + 120 && !v.none).sort((a, b) => b.dt - a.dt);
  return !vs.length ? 'unk' : vs[0].ok ? 'ok' : 'bad';
}
/* per coin, for the daily counts only */
function verdictOf(c){ const v = c.rc || c.rcs; if ((c.ev || []).some(e => e[1] === 'rejected' && e[2] !== 'Too old')) return 'bad'; return !v || v.none ? 'unk' : v.ok ? 'ok' : 'bad'; }
/* the bot's latest decision at or before `sec` (+60 s) */
function evAt(c, sec){ let e = null; for (const x of c.ev || []) if (x[0] <= sec + 60) e = x; return e; }
/* the first minute a coin would pass the lab's version of the bot's buy checks at a minimum pool of X */
function candEntry(c, X){
  const pts = c.mp.filter(p => p[1] != null);
  for (let i = 0; i < pts.length; i++){
    const [sec, r, L] = pts[i];
    if (L == null || L < X) continue;
    if (c.created){ const age = (c.t0 + sec * 1000 - c.created) / 60000; if (age < RULES.minAge || age > RULES.maxAgeHr * 60) continue; }
    const mcap = (c.f && c.f.mcap || 0) * r; if (mcap < RULES.minMcap || mcap > RULES.maxMcap) continue;
    let r60 = null; for (let j = 0; j < i; j++) if (sec - pts[j][0] <= 3600){ r60 = pts[j][1]; break; }
    if (r60 && r / r60 - 1 > RULES.maxPump1h) continue;                     // 'Already pumped too much'
    const e = evAt(c, sec); if (e && e[1] === 'waiting' && UNMODELLED.has(e[2])) continue;
    if (RULES.chart){                                                       // stand-in for the chart check
      let r5 = null; for (let j = i - 1; j >= 0; j--) if (sec - pts[j][0] >= 270){ r5 = pts[j][1]; break; }
      const ch5 = r5 ? r / r5 - 1 : 0;
      if (ch5 < -0.10 || ch5 >= 0.6 || (ch5 > 0.03 && ch5 <= 0.20)) continue;
      const win = pts.slice(0, i + 1).filter(q => sec - q[0] <= 1800); if (win.length < 5) continue;
      let r2 = null; for (let j = i - 1; j >= 0; j--) if (sec - pts[j][0] >= 110){ r2 = pts[j][1]; break; }
      if (r2 && r / r2 - 1 > 0.15) continue;                                // 'just spiked'
      let hi = -Infinity, lo = Infinity; for (const q of win){ if (q[1] > hi) hi = q[1]; if (q[1] < lo) lo = q[1]; }
      if (r < hi * 0.75 || (lo > 0 && r >= lo * 3)) continue;
    }
    return sec;
  }
  return null;
}

/* ---------- 1. read only the new part of learn-min.jsonl; keep compact copies of coins whose pool reached $15K ---------- */
async function ingest(st){
  const file = path.join(DATA, 'learn-min.jsonl');
  if (!fs.existsSync(file)) return 0;
  const fst = fs.statSync(file), size = fst.size;
  if (st.offset > size || (st.ino && st.ino !== fst.ino)) st.offset = 0;   // the file was replaced
  st.ino = fst.ino;
  if (st.offset >= size) return 0;
  const rl = readline.createInterface({input:fs.createReadStream(file, {start:st.offset, end:size - 1}), crlfDelay:Infinity});
  const outs = {}; let bytes = 0, kept = 0;
  for await (const line of rl){
    const b = Buffer.byteLength(line) + 1;
    if (bytes + b > size - st.offset) break;               // last line still being written: read it next time
    bytes += b;
    try{
      const v = /"v":(\d+)/.exec(line); if (!v || +v[1] < 38) continue;   // older lines don't carry the decisions and verdicts
      const w = JSON.parse(line);
      if (!w.mp || !w.t0 || !w.mp.some(p => (p[2] || 0) >= MIN_LIQ_KEEP)) continue;
      const day = laDay(w.t0);
      (outs[day] = outs[day] || []).push(JSON.stringify({mint:w.mint, sym:w.sym, t0:w.t0, created:w.created, f:{mcap:w.f && w.f.mcap, dex:w.f && w.f.dex},
        mp:w.mp, ev:w.ev, rc:w.rc, rcs:w.rcs}));
      kept++;
    }catch(e){}
  }
  for (const [d, rows] of Object.entries(outs)) fs.appendFileSync(path.join(LAB, 'coins-' + d + '.jsonl'), rows.join('\n') + '\n');
  st.offset += bytes;
  return kept;
}

/* ---------- 2. one day at a time (memory: one day of coins): replay every variant, cache the results per day ---------- */
const VARIANTS = [{name:'current', X:LIVE.X, P:LIVE}];
for (const X of [20e3, 30e3, 40e3, 60e3]) for (const tpUsd of [5, 10, 15]) for (const stop of [0.05, 0.10, 0.15]) for (const hold of [10, 20, 30])
  VARIANTS.push({name:'$' + X / 1e3 + 'K pool, +' + Math.round(tpUsd / SIZE * 100) + '% target, −' + Math.round(stop * 100) + '% stop, ' + hold + ' min', X, P:Object.assign({}, LIVE, {tpUsd, tpPct:null, stop, hold})});
function dayFiles(){
  const all = fs.readdirSync(LAB).filter(f => /^coins-\d{4}-\d\d-\d\d\.jsonl$/.test(f)).sort();
  for (const f of all.slice(0, Math.max(0, all.length - KEEP_DAYS))){ for (const g of [f, f.replace('coins-', 'res-').replace('.jsonl', '.json')]) try{ fs.unlinkSync(path.join(LAB, g)); }catch(e){} }
  return all.slice(-KEEP_DAYS);
}
function dayResults(f, key){
  const cache = path.join(LAB, f.replace('coins-', 'res-').replace('.jsonl', '.json')), src = path.join(LAB, f);
  try{ if (fs.statSync(cache).mtimeMs > fs.statSync(src).mtimeMs){ const r = JSON.parse(fs.readFileSync(cache, 'utf8')); if (r.key === key) return r; } }catch(e){}
  const coins = []; const seen = new Set();
  for (const line of fs.readFileSync(src, 'utf8').split('\n')){ if (!line) continue; let c; try{ c = JSON.parse(line); }catch(e){ continue; } if (!c.mp || seen.has(c.mint)) continue; seen.add(c.mint); coins.push(c); }
  const entries = {};
  for (const X of new Set(VARIANTS.map(v => v.X))) entries[X] = coins.map(c => [c, candEntry(c, X)]).filter(x => x[1] != null);
  const res = {}, why = {}; let cens = 0;
  for (const v of VARIANTS){
    const o = {ok:[], unk:[]}, w = {};
    for (const [c, s] of entries[v.X]){
      const vd = verdictAt(c, s); if (vd === 'bad') continue;
      const t = sim(c.mp, s, v.P); if (!t) continue;
      o[vd].push(Math.round(t.net * SIZE * 100) / 100);
      if (v.name === 'current' && vd === 'ok'){ w[t.why] = (w[t.why] || 0) + 1; if (t.why === 'end') cens++; }
    }
    res[v.name] = o; if (v.name === 'current') why.current = w;
  }
  const out = {key, day:f.slice(6, 16), coins:coins.length, checked:coins.filter(c => verdictOf(c) !== 'unk').length,
    passed:coins.filter(c => verdictOf(c) === 'ok').length, res, why, cens};
  fs.writeFileSync(cache + '.tmp', JSON.stringify(out)); fs.renameSync(cache + '.tmp', cache);
  return out;
}

/* ---------- 3. statistics and the walk-forward test (pick the best variant on earlier days, score it on the next day) ---------- */
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
function bootCI(a, n = 2000){
  if (a.length < 5) return null;
  const m = [];
  for (let b = 0; b < n; b++){ let s = 0; for (let i = 0; i < a.length; i++) s += a[(Math.random() * a.length) | 0]; m.push(s / a.length); }
  m.sort((x, y) => x - y); return [m[(n * 0.025) | 0], m[(n * 0.975) | 0]];
}
const r2 = x => x == null || !isFinite(x) ? null : Math.round(x * 100) / 100;
function walkForward(days){
  const rows = [], picked = [], live = [];
  for (let i = 1; i < days.length; i++){
    let best = null, bm = -Infinity;
    for (const v of VARIANTS){ const x = days.slice(0, i).flatMap(d => d.res[v.name].ok); if (x.length >= 30 && mean(x) > bm){ bm = mean(x); best = v.name; } }
    if (!best) continue;
    const te = days[i].res[best].ok, tl = days[i].res.current.ok;
    if (!te.length) continue;
    rows.push({day:days[i].day, pick:best, test:r2(mean(te)), n:te.length, current:r2(mean(tl)), nCurrent:tl.length});
    picked.push(...te); live.push(...tl);
  }
  return {rows, picked, live};
}
const money = x => x == null || !isFinite(x) ? '—' : (x < 0 ? '−$' : '+$') + Math.abs(x).toFixed(2);
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
const nice = day => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', {month:'short', day:'numeric', timeZone:'UTC'});

(async () => {
  const t0 = Date.now();
  let st; try{ st = JSON.parse(fs.readFileSync(STATE, 'utf8')); }catch(e){}
  if (!st || !Number.isInteger(st.offset) || st.offset < 0) st = {offset:0};
  const kept = await ingest(st);
  fs.writeFileSync(STATE + '.tmp', JSON.stringify(st)); fs.renameSync(STATE + '.tmp', STATE);
  const key = JSON.stringify([LAB_VERSION, COST, SLIP, SIZE, NETFEE, LIVE, RULES, VARIANTS.map(v => v.name)]);
  const days = dayFiles().map(f => dayResults(f, key));
  const all = name => days.flatMap(d => d.res[name].ok), allUnk = name => days.flatMap(d => d.res[name].unk);
  const cur = all('current'), curUnk = allUnk('current');
  const top = VARIANTS.map(v => { const x = all(v.name); return {name:v.name, n:x.length, mean:r2(mean(x)), ci:(bootCI(x) || []).map(r2)}; })
    .filter(x => x.n >= 30).sort((a, b) => b.mean - a.mean).slice(0, 5);
  const wf = walkForward(days);
  const nDays = days.length, edge = wf.picked.length && wf.live.length ? mean(wf.picked) - mean(wf.live) : null;
  const won = wf.rows.filter(r => r.pick !== 'current' && r.current != null && r.test > r.current);
  const dayShare = wf.rows.length ? won.length / wf.rows.length : 0;
  const suggest = wf.rows.length >= GUARD.minDays && wf.picked.length >= GUARD.minOosTrades && wf.live.length >= GUARD.minCurrent &&
    edge != null && edge >= GUARD.minEdgeUsd && dayShare >= GUARD.minDayShare;
  /* the setting to look at: the one picked most often on the days it beat the current settings */
  const pickCount = {}; for (const r of won) pickCount[r.pick] = (pickCount[r.pick] || 0) + 1;
  const suggestion = suggest ? Object.entries(pickCount).sort((a, b) => b[1] - a[1])[0][0] : null;
  /* the 9 PM line describes the last full day: at 8:40 PM today's coins are still coming in (a coin is filed 1-2.5 h after it appears) */
  const today = laDay(Date.now());
  const shown = days.length >= 2 && days[days.length - 1].day === today ? days[days.length - 2] : days[days.length - 1] || null;
  const shownLabel = shown ? (shown.day === today ? 'today so far' : nice(shown.day)) : '';
  const shownCur = shown ? shown.res.current.ok : [];
  const curCI = bootCI(cur);
  /* plain-English lines for the dashboard (short) and the 9 PM Telegram summary (tg) */
  const short = !nDays ? 'collecting (first report after a day of data)'
    : plural(cur.length, 'replayed buy', 'replayed buys') + ' in ' + plural(nDays, 'day', 'days') + (cur.length ? ', ' + money(mean(cur)) + ' a trade' : '') + (suggest ? ' · a better setting passed the test, review it' : ' · no change suggested');
  const tg = !nDays ? 'Lab: collecting data, first report tomorrow.'
    : 'Lab, ' + shownLabel + ': ' + plural(shown.coins, 'coin', 'coins') + ' reached a $15K pool, ' + shown.passed + ' passed RugCheck, ' + shownCur.length + ' passed the lab’s version of the buy checks' + (shownCur.length ? ' (' + money(mean(shownCur)) + ' a trade with the current exits)' : '') + '.\n' +
      'Last ' + plural(nDays, 'day', 'days') + ': ' + plural(cur.length, 'replayed buy', 'replayed buys') + (cur.length ? ', ' + money(mean(cur)) + ' a trade' + (curCI ? ' (likely ' + money(curCI[0]) + ' to ' + money(curCI[1]) + ')' : '') : '') + '.' +
      (curUnk.length ? ' Coins RugCheck never checked: ' + money(mean(curUnk)) + ' a trade (' + curUnk.length + ').' : '') + '\n' +
      (suggest ? 'A different setting did better on days it hadn’t seen: ' + suggestion + '. Review before changing anything.'
        : 'No change suggested' + (wf.rows.length < GUARD.minDays ? ' (needs about ' + (GUARD.minDays + 1) + ' days of data with enough trades, has ' + plural(nDays, 'day', 'days') + ').' : wf.picked.length < GUARD.minOosTrades || wf.live.length < GUARD.minCurrent ? ' (not enough test trades yet).' : ': nothing beat the current settings by enough.'));
  const report = {at:Date.now(), v:LAB_VERSION, secs:(Date.now() - t0) / 1000, newCoins:kept, days:nDays, cost:COST, live:LIVE,
    note:LIVE.tpPct ? 'current settings sell everything at the take-profit %; a half sale there is not modelled' : '',
    perDay:days.map(d => ({day:d.day, coins:d.coins, checked:d.checked, passed:d.passed, current:d.res.current.ok.length, currentMean:r2(mean(d.res.current.ok)), why:d.why.current, ranOut:d.cens})),
    current:{n:cur.length, mean:r2(mean(cur)), ci:(curCI || []).map(r2), unchecked:{n:curUnk.length, mean:r2(mean(curUnk))}},
    top, walkForward:wf.rows, oos:{n:wf.picked.length, mean:r2(mean(wf.picked)), ci:(bootCI(wf.picked) || []).map(r2), currentN:wf.live.length, currentMean:r2(mean(wf.live)), edge:r2(edge), dayShare:r2(dayShare)},
    suggest, suggestion, short, tg, rss:Math.round(process.memoryUsage.rss() / 1e6)};
  fs.writeFileSync(REPORT + '.tmp', JSON.stringify(report)); fs.renameSync(REPORT + '.tmp', REPORT);
  console.log('lab: ' + kept + ' new coins, ' + nDays + ' days, ' + cur.length + ' replayed buys, ' + report.secs + ' s, rss ' + report.rss + ' MB');
})().catch(e => { console.error('lab failed:', e && e.stack); process.exit(1); });
