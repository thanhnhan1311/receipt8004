#!/usr/bin/env bash
# Deploy (once), add demo data (once), write the web config and start the service. Run as root.
set -euo pipefail
export PATH=/opt/node22/bin:$PATH
export SECRETS_DIR=/opt/receipt8004-secrets SERVICE_DIR=/etc/receipt8004
cd /opt/receipt8004
[ -f deployments/bsc-testnet.json ] || node scripts/testnet.mjs deploy
node scripts/testnet.mjs seed
node scripts/testnet.mjs web
chown -R root:receipt8004 "$SERVICE_DIR" && chmod 750 "$SERVICE_DIR" && chmod 640 "$SERVICE_DIR"/*
install -m 644 deploy/receipt8004.service /etc/systemd/system/receipt8004.service
systemctl daemon-reload
systemctl enable --now receipt8004
systemctl restart receipt8004
sleep 3
curl -fsS http://127.0.0.1:8787/api/info && echo
node scripts/testnet.mjs status
