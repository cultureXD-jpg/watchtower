#!/bin/bash
# Updates Coin Scout only. Its data and password are kept.
sleep 1
# pull, then run the freshly pulled copy of this script (bash keeps reading the old file, so new steps would be skipped)
if [ -z "$CS_PULLED" ]; then git -C /opt/watchtower pull -q; CS_PULLED=1 exec /bin/bash "$0"; fi
cd /opt/watchtower/coin-scout/server && npm install --omit=dev --no-audit --no-fund -q >/dev/null 2>&1
# never let systemd give up restarting the bot (it used to stop after 5 quick restarts)
U=/etc/systemd/system/coin-scout.service
if [ -f "$U" ] && ! grep -q StartLimitIntervalSec "$U"; then sed -i 's/^\[Unit\]$/[Unit]\nStartLimitIntervalSec=0/' "$U"; systemctl daemon-reload; fi
# v38: the nightly lab report (report only; never changes settings). Install or refresh its timer when the files change.
for f in coin-scout-lab.service coin-scout-lab.timer; do
  cmp -s "/opt/watchtower/coin-scout/server/systemd/$f" "/etc/systemd/system/$f" || { cp "/opt/watchtower/coin-scout/server/systemd/$f" /etc/systemd/system/ && LABNEW=1; }
done
[ -n "$LABNEW" ] && systemctl daemon-reload
systemctl is-active --quiet coin-scout-lab.timer || systemctl enable --now coin-scout-lab.timer >/dev/null 2>&1
systemctl restart coin-scout
