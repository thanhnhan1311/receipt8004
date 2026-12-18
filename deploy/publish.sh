#!/usr/bin/env bash
# Puts the local service (127.0.0.1:8787) on public HTTPS: Tailscale Funnel if the tailnet allows
# it, otherwise a Cloudflare quick tunnel. Writes the URL to the status file.
set -uo pipefail
STATUS=/var/log/receipt8004-status.txt
say() { echo "$(date '+%F %T') $1" | tee -a "$STATUS"; }
URL=""
if command -v tailscale >/dev/null; then
  timeout 40 tailscale funnel --bg 8787 > /tmp/r8004-funnel.txt 2>&1 || true
  URL=$(tailscale funnel status 2>/dev/null | grep -o 'https://[^ ]*\.ts\.net' | head -1)
  [ -z "$URL" ] && say "tailscale funnel not enabled on this tailnet ($(grep -o 'https://login.tailscale.com[^ ]*' /tmp/r8004-funnel.txt | head -1)); using a Cloudflare quick tunnel"
fi
if [ -z "$URL" ]; then
  if [ ! -x /usr/local/bin/cloudflared ]; then
    curl -fsSL -o /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
    chmod +x /usr/local/bin/cloudflared
  fi
  cat > /etc/systemd/system/receipt8004-tunnel.service <<'UNIT'
[Unit]
Description=Receipt8004 public tunnel
After=receipt8004.service
[Service]
ExecStart=/usr/local/bin/cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8787
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable receipt8004-tunnel >/dev/null 2>&1
  systemctl restart receipt8004-tunnel
  for i in $(seq 1 45); do
    URL=$(journalctl -u receipt8004-tunnel --since "-3min" --no-pager 2>/dev/null | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1)
    [ -n "$URL" ] && break
    sleep 2
  done
fi
if [ -n "$URL" ]; then
  echo "$URL" > /opt/receipt8004-secrets/public-url.txt
  say "LIVE: $URL"
else
  say "service runs on 127.0.0.1:8787 but no public URL could be created"
fi
