#!/usr/bin/env bash
# Roll back from blue/green to the single stayblz-api process on port 4000.
# Does not change DNS. Restores nginx proxy_pass if a bootstrap backup exists.
set -euo pipefail
cd "$(dirname "$0")/.."

export RENDER_GIT_COMMIT
RENDER_GIT_COMMIT=$(git rev-parse HEAD)
export STAYBLZ_JOB_LEASE=off

pm2 delete stayblz-api-blue >/dev/null 2>&1 || true
pm2 delete stayblz-api-green >/dev/null 2>&1 || true
pm2 start ecosystem.legacy.cjs --update-env
pm2 save

if sudo -n true 2>/dev/null; then
  bash scripts/write-stayblz-upstream.sh 4000 || true
  python3 - <<'PY'
import pathlib, subprocess
roots = [pathlib.Path("/etc/nginx/sites-enabled"), pathlib.Path("/etc/nginx/sites-available"), pathlib.Path("/etc/nginx/conf.d")]
for root in roots:
    if not root.exists():
        continue
    for bak in root.rglob("*.bak-stayblz-blue-green"):
        original = pathlib.Path(str(bak)[: -len(".bak-stayblz-blue-green")])
        subprocess.check_call(["sudo", "cp", str(bak), str(original)])
        print("restored", original)
PY
  sudo nginx -t && sudo nginx -s reload
fi

for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if curl -fsS --max-time 8 http://127.0.0.1:4000/api/health >/dev/null; then
    echo "legacy stayblz-api is answering on port 4000"
    exit 0
  fi
  sleep 3
done
echo "legacy stayblz-api did not answer /api/health" >&2
exit 1
