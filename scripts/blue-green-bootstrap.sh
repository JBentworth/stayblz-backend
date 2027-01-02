#!/usr/bin/env bash
# One-time conversion from the single stayblz-api process to blue/green.
# Does not stop the live API. Does not change DNS.
set -euo pipefail
cd "$(dirname "$0")/.."

if ! sudo -n true 2>/dev/null; then
  echo "passwordless sudo is required for nginx bootstrap" >&2
  exit 1
fi

bash scripts/write-stayblz-upstream.sh 4000

sudo python3 - <<'PY'
import pathlib, re, shutil
roots = [
    pathlib.Path("/etc/nginx/sites-enabled"),
    pathlib.Path("/etc/nginx/sites-available"),
    pathlib.Path("/etc/nginx/conf.d"),
]
pattern = re.compile(r"proxy_pass\s+http://(localhost|127\.0\.0\.1):4000\s*;")
changed = 0
for root in roots:
    if not root.exists():
        continue
    for path in root.rglob("*"):
        if not path.is_file() or path.name.startswith("stayblz-upstream"):
            continue
        try:
            text = path.read_text()
        except Exception:
            continue
        next_text = pattern.sub("proxy_pass http://stayblz_api;", text)
        if next_text == text:
            continue
        backup = pathlib.Path(str(path) + ".bak-stayblz-blue-green")
        if not backup.exists():
            shutil.copy2(path, backup)
        path.write_text(next_text)
        print("patched", path)
        changed += 1
print("patched_files", changed)
PY

sudo nginx -t
sudo nginx -s reload

if ! sudo grep -R "proxy_pass http://stayblz_api" /etc/nginx/sites-enabled /etc/nginx/conf.d /etc/nginx/sites-available >/dev/null 2>&1; then
  echo "nginx is not proxying to stayblz_api yet. Point /api and Barn Watch HLS at proxy_pass http://stayblz_api; then rerun this script." >&2
  exit 1
fi

echo "bootstrap nginx ready; live traffic still on port 4000"
