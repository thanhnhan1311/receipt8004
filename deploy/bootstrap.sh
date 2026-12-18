#!/usr/bin/env bash
# Waits for testnet BNB on the deployer, then deploys, seeds and publishes. Runs unattended.
# Progress goes to /var/log/receipt8004-status.txt (public facts only, never keys).
set -uo pipefail
export PATH=/opt/node22/bin:$PATH SECRETS_DIR=/opt/receipt8004-secrets SERVICE_DIR=/etc/receipt8004
STATUS=/var/log/receipt8004-status.txt
say() { echo "$(date '+%F %T') $1" | tee -a "$STATUS"; }
cd /opt/receipt8004
say "waiting for testnet BNB"
until node scripts/testnet.mjs funded >/tmp/r8004-funded.txt 2>&1; do sleep 20; done
say "funded: $(cat /tmp/r8004-funded.txt). deploying"
ok=0
for try in 1 2 3; do
  if bash deploy/vps-go.sh >> /var/log/receipt8004-go.log 2>&1; then ok=1; break; fi
  say "attempt $try failed, retrying in 60 s"; sleep 60
done
if [ $ok -ne 1 ]; then
  say "DEPLOY FAILED, last lines:"; tail -8 /var/log/receipt8004-go.log >> "$STATUS"; exit 1
fi
node scripts/testnet.mjs status >> "$STATUS" 2>&1
bash deploy/publish.sh
