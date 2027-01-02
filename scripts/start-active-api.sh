#!/usr/bin/env bash
# Start only the live Stayblz API color in fork mode.
set -euo pipefail
cd "$(dirname "$0")/.."
name=$(bash scripts/active-api-name.sh)
if [ "$name" = "stayblz-api" ]; then
  pm2 start ecosystem.legacy.cjs --update-env
else
  pm2 start ecosystem.config.cjs --only "$name" --update-env
fi
pm2 save
