#!/usr/bin/env bash
# Receipt8004 on a Linux VPS: Node.js 22, dependencies, testnet keys. Run as root.
# Safe to run again after updating the code; it never replaces an existing key file.
set -euo pipefail
APP=/opt/receipt8004
SECRETS=/opt/receipt8004-secrets   # root only: the testnet key file
SERVICE=/etc/receipt8004           # relayer key and settings, readable by the service user
NODE_DIR=/opt/node22
STATE=/var/lib/receipt8004

if [ ! -x "$NODE_DIR/bin/node" ]; then
  echo "== installing Node.js 22 into $NODE_DIR"
  cd /tmp
  SUMS=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt)
  FILE=$(echo "$SUMS" | grep -o 'node-v22[0-9.]*-linux-x64\.tar\.xz' | head -1)
  curl -fsSLO "https://nodejs.org/dist/latest-v22.x/$FILE"
  echo "$SUMS" | grep " $FILE\$" | sha256sum -c -
  mkdir -p "$NODE_DIR"
  tar -xJf "$FILE" -C "$NODE_DIR" --strip-components=1
  rm -f "$FILE"
fi
export PATH="$NODE_DIR/bin:$PATH"
echo "== node $(node -v)"

cd "$APP"
echo "== installing dependencies (no dev tools)"
npm ci --omit=dev --no-audit --no-fund --loglevel=error

id receipt8004 >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin receipt8004
mkdir -p "$STATE" "$SERVICE" "$SECRETS"
chown receipt8004:receipt8004 "$STATE"
chmod 700 "$SECRETS"
SECRETS_DIR="$SECRETS" SERVICE_DIR="$SERVICE" node scripts/testnet.mjs init
chown -R root:receipt8004 "$SERVICE"
chmod 750 "$SERVICE"
chmod 640 "$SERVICE"/*

# Hand over to the bootstrap: it waits for testnet BNB, then deploys and publishes by itself.
systemctl stop receipt8004-bootstrap 2>/dev/null || true
systemctl reset-failed receipt8004-bootstrap 2>/dev/null || true
systemd-run --unit=receipt8004-bootstrap --collect bash "$APP/deploy/bootstrap.sh" >/dev/null
echo "== bootstrap started. It waits for testnet BNB on the deployer above, then deploys by itself."
echo "== progress: cat /var/log/receipt8004-status.txt"
