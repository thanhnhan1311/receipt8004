#!/usr/bin/env bash
# Hands Receipt8004's owner to PQGuardian as soon as the BEP-736 ML-DSA-65 precompile is live.
# Run by receipt8004-pq-handover.timer every 30 minutes. BSC Testnet (Chapel) gets the precompile
# with the Hooke hard fork on 21/12/2026 06:30 UTC. After one successful handover the timer turns
# itself off. Before that, each run only reads the chain.
set -uo pipefail
APP=${APP:-/opt/receipt8004}
export SECRETS_DIR=${SECRETS_DIR:-/opt/receipt8004-secrets}
export PATH="${NODEDIR:-/opt/node22/bin}:$PATH"
TIMER=receipt8004-pq-handover.timer
ts() { date -u +%FT%TZ; }
cd "$APP" || exit 1
if [ "$(date -u +%s)" -gt "$(date -u -d 2027-01-16 +%s)" ]; then
  echo "$(ts) past the hackathon; turning the timer off"
  systemctl disable --now "$TIMER"
  exit 0
fi
node scripts/pq-admin.mjs check
rc=$?
if [ "$rc" -eq 2 ]; then echo "$(ts) precompile not live yet"; exit 0; fi
if [ "$rc" -ne 0 ]; then echo "$(ts) check failed (exit $rc); next run retries"; exit 0; fi
if node scripts/pq-admin.mjs handover && node scripts/pq-admin.mjs status; then
  echo "$(ts) HANDOVER DONE"
  systemctl disable --now "$TIMER"
else
  echo "$(ts) handover failed; next run retries"
fi
