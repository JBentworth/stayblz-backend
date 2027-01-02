#!/usr/bin/env bash
# Reload only the live Stayblz API in fork mode. Never starts the idle color.
set -euo pipefail
cd "$(dirname "$0")/.."
name=$(bash scripts/active-api-name.sh)
if [ "$name" = "stayblz-api" ]; then
  pm2 reload ecosystem.legacy.cjs --update-env
else
  pm2 reload "$name" --update-env
fi
pm2 save
port=$(bash scripts/active-api-port.sh)
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if curl -fsS --max-time 8 "http://127.0.0.1:${port}/api/health" >/dev/null; then
    exit 0
  fi
  sleep 3
done
echo "The live API did not answer /api/health on port ${port}" >&2
exit 1
