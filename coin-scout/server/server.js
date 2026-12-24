/* Coin Scout server: runs the bot 24/7 and serves the dashboard.
   The bot is the same code as Coin Scout.html, running inside a page that nobody needs to look at. */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const { JSDOM, VirtualConsole } = require('jsdom');
/* this server has no IPv6 address, so always connect over IPv4 (some sites offer IPv6 first and the connection just fails) */
require('dns').setDefaultResultOrder('ipv4first');
try{ require('net').setDefaultAutoSelectFamily(true); }catch(e){}

const DIR = __dirname;
const DATA = process.env.COINSCOUT_DATA || '/var/lib/coin-scout';
const PORT = +process.env.PORT || 80;
const HTML_FILE = path.join(DIR, '..', 'coin-scout.html');
const STORE_FILE = path.join(DATA, 'storage.json');
const PASS_FILE = path.join(DATA, 'password.txt');
fs.mkdirSync(DATA, {recursive:true});

const html = fs.readFileSync(HTML_FILE, 'utf8');
const VERSION = (html.match(/const VERSION = '([^']+)'/) || [])[1] || '?';
let PASSWORD = '';
try{ PASSWORD = fs.readFileSync(PASS_FILE, 'utf8').trim(); }catch(e){}
if (!PASSWORD){ console.error('No password set in ' + PASS_FILE); process.exit(1); }

/* ---------- saved data ---------- */
let saved = {};
try{ saved = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); }catch(e){}
if (!saved['coinscout:cfg']){
  /* first start: quick flips + pump.fun coins on, like Daniel's setup */
  saved['coinscout:cfg'] = JSON.stringify({tpUsd:5, stopLoss:10, halfAtTP:false, trailStart:12, trail:5, maxHoldMin:30, maxOpen:8, minAgeMin:5, allowCurve:true});
}

/* ---------- the bot ---------- */
let soonT = null, labC = {m:0, v:null}, lastCfg = '';
const vc = new VirtualConsole();
vc.on('error', (...a) => console.error('[bot]', ...a));
vc.on('warn', (...a) => console.warn('[bot]', ...a));
vc.on('jsdomError', e => console.error('[bot error]', e && (e.stack || e.message)));
if (process.env.COINSCOUT_MOCK) global.fetch = require(process.env.COINSCOUT_MOCK);
const dom = new JSDOM(html, {
  url:'http://localhost/', runScripts:'dangerously', pretendToBeVisual:true, virtualConsole:vc, storageQuota:300e6,
  beforeParse(w){
    w.__COINSCOUT_ENGINE__ = true;
    /* learning log archive: one finished coin per line, kept for good */
    w.__rss = () => process.memoryUsage.rss();   // lets the learning log stop adding coins if the server runs short of memory
    /* v38: after a trade the page asks for a write within 2 s (otherwise the state is written every 60 s) */
    w.__persistSoon = () => { if (soonT) return; soonT = setTimeout(() => { soonT = null; persist(); }, 2000); };
    /* v38: the nightly lab's report (lab.js), re-read only when the file changes */
    w.__labReport = () => { try{ const f = path.join(DATA, 'lab-report.json'), m = fs.statSync(f).mtimeMs; if (m !== labC.m) labC = {m, v:JSON.parse(fs.readFileSync(f, 'utf8'))}; return labC.v; }catch(e){ return null; } };
    w.__learnArchive = (line, kind) => { try{ fs.appendFileSync(path.join(DATA, kind === 'min' ? 'learn-min.jsonl' : 'learn.jsonl'), line + '\n'); }catch(e){ console.error('learn archive failed:', e.message); } };
    w.fetch = (...a) => fetch(...a);
    w.AbortController = AbortController;
    w.matchMedia = () => ({matches:true, addEventListener(){}, removeEventListener(){}});
    for (const [k, v] of Object.entries(saved)) w.localStorage.setItem(k, v);
  }
});
const W = dom.window;
saved = null;   // the page has its own copy now; this one was holding ~50 MB for nothing
const UP_SINCE = Date.now();
let lastUpdate = 0;

function flushPage(){ try{ if (typeof W.__flushSave === 'function') W.__flushSave(); }catch(e){ console.error('flush failed:', e.message); } }
/* write now (on exit, after a command): flush the page's pending save, then write */
function persist(){ flushPage(); writeStore(); }
function writeStore(){
  try{
    const o = {};
    for (let i = 0; i < W.localStorage.length; i++){ const k = W.localStorage.key(i); o[k] = W.localStorage.getItem(k); }
    const tmp = STORE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(o));
    fs.renameSync(tmp, STORE_FILE);
    /* v38: the settings without secrets, for the nightly lab (written only when they change) */
    const cfg = o['coinscout:cfg'];
    if (cfg && cfg !== lastCfg){ const c = JSON.parse(cfg); for (const k of ['heliusKey', 'tgToken', 'tgChat']) delete c[k]; fs.writeFileSync(path.join(DATA, 'cfg.json'), JSON.stringify(c)); lastCfg = cfg; }
  }catch(e){ console.error('save failed:', e.message); }
}
/* every 60 s (v38, was 15 s; trades and commands still write at once): flush, then write a moment later, once the page has let go of its previous copy */
setInterval(() => { flushPage(); setTimeout(writeStore, 20); }, 60000);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { persist(); process.exit(0); });
process.on('uncaughtException', e => console.error('uncaught:', e && e.stack));
process.on('unhandledRejection', e => console.error('unhandled:', e && (e.stack || e)));

/* ---------- web dashboard ---------- */
/* login: the browser's password popup (Basic auth) or a sign-in cookie from the login page.
   Some browsers, like the one built into the Claude app, never show the popup, so they use the page. */
const COOKIE = 'cs_login';
const TOKEN = require('crypto').createHash('sha256').update('coin-scout-login:' + PASSWORD).digest('hex');
function cookieOk(req){
  return (req.headers.cookie || '').split(';').some(c => c.trim() === COOKIE + '=' + TOKEN);
}
function authed(req){
  if (cookieOk(req)) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const dec = Buffer.from(h.slice(6), 'base64').toString();
  return dec.slice(dec.indexOf(':') + 1) === PASSWORD;
}
function loginPage(bad){
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Coin Scout sign in</title><style>' +
    ':root{color-scheme:light dark;--bg:#F2F0EA;--s:#fff;--i:#15171C;--m:#5D636F;--l:#DCD8CE;--a:#2E62F0;--d:#D9412A}@media (prefers-color-scheme:dark){:root{--bg:#0D0F13;--s:#15181E;--i:#ECEEF2;--m:#9399A5;--l:#262A33;--a:#7EA1FF;--d:#FF6B57}}' +
    'body{margin:0;background:var(--bg);color:var(--i);font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;padding:0 16px}form{background:var(--s);border:1px solid var(--l);border-radius:14px;padding:22px;width:100%;max-width:340px;display:grid;gap:12px}' +
    'h1{font-size:1.3rem;margin:0}p{margin:0;color:var(--m);font-size:.9rem}input{padding:10px 12px;border:1px solid var(--l);border-radius:9px;background:var(--bg);color:var(--i);font-size:1rem}button{padding:10px;border:0;border-radius:9px;background:var(--a);color:#fff;font-weight:600;font-size:1rem;cursor:pointer}.bad{color:var(--d)}</style></head><body>' +
    '<form method="post" action="/login"><h1>Coin Scout</h1><p>Enter your Coin Scout password. This browser stays signed in.</p>' + (bad ? '<p class="bad">That password didn’t match. Try again.</p>' : '') +
    '<input type="password" name="password" id="password" autocomplete="current-password" autofocus required aria-label="Password"><button type="submit">Sign in</button></form></body></html>';
}
function body(req){
  return new Promise((res, rej) => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try{ res(b ? JSON.parse(b) : {}); }catch(e){ rej(e); } });
  });
}
function json(res, code, obj, extra){
  res.writeHead(code, Object.assign({'Content-Type':'application/json', 'Cache-Control':'no-store'}, extra || {}));
  res.end(JSON.stringify(obj));
}

http.createServer(async (req, res) => {
  try{
    const url = req.url.split('?')[0];
    if (req.method === 'POST' && url === '/login'){
      let b = ''; req.on('data', c => { b += c; if (b.length > 4000) req.destroy(); });
      await new Promise(r => req.on('end', r));
      const pw = new URLSearchParams(b).get('password') || '';
      if (pw.trim() === PASSWORD){
        res.writeHead(303, {'Set-Cookie':COOKIE + '=' + TOKEN + '; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax', 'Location':'/'});
        return res.end();
      }
      res.writeHead(401, {'Content-Type':'text/html; charset=utf-8'}); return res.end(loginPage(true));
    }
    if (!authed(req)){
      if (req.method === 'GET' && (url === '/' || url === '/index.html')){
        /* the login page; browsers that support it can still use the password popup by refreshing with credentials */
        res.writeHead(200, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store'});
        return res.end(loginPage(false));
      }
      res.writeHead(401, {'Content-Type':'text/plain'});
      return res.end('Please sign in at / first.');
    }
    if (req.method === 'GET' && (url === '/' || url === '/index.html')){
      res.writeHead(200, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store'});
      return res.end(html);
    }
    if (req.method === 'GET' && url === '/api/state'){
      const d = W.eval('slim()');
      d.server = {upSince:UP_SINCE, version:VERSION};
      return json(res, 200, d);
    }
    if (req.method === 'POST' && url === '/api/cmd'){
      W.__cmd = await body(req);
      const r = W.eval('remoteCmd(window.__cmd)');
      persist();
      return json(res, 200, {ok:true, result:r});
    }
    if (req.method === 'GET' && url === '/api/export'){
      const name = 'coin-scout-data-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.json';
      res.writeHead(200, {'Content-Type':'application/json', 'Content-Disposition':'attachment; filename="' + name + '"'});
      return res.end(JSON.stringify(W.eval('exportData()')));
    }
    if (req.method === 'POST' && url === '/api/update'){
      /* ignore repeat taps: several restarts in a row made systemd give up and leave the bot off */
      if (Date.now() - lastUpdate < 120000) return json(res, 200, {ok:true, already:true});
      lastUpdate = Date.now();
      json(res, 200, {ok:true});
      persist();
      execFile('systemd-run', ['--collect', '--unit=coin-scout-update-' + Date.now(), '/bin/bash', path.join(DIR, 'update.sh')], err => { if (err) console.error('update failed to start:', err.message); });
      return;
    }
    res.writeHead(404); res.end('Not found');
  }catch(e){
    console.error('request failed:', e && e.stack);
    json(res, 500, {error:String(e && e.message)});
  }
}).listen(PORT, () => console.log('Coin Scout ' + VERSION + ' running on port ' + PORT));
