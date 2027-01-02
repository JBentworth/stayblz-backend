#!/usr/bin/env bash
# Point nginx at one Stayblz API port, then reload nginx.
set -euo pipefail
port=${1:-}
case "$port" in
  4000|4001) ;;
  *) echo "upstream port must be 4000 or 4001" >&2; exit 1 ;;
esac

body=$(cat <<EOF
# Written by the Stayblz deploy. Do not edit by hand during a deploy.
upstream stayblz_api {
  server 127.0.0.1:${port};
  keepalive 32;
}
EOF
)

if ! sudo -n true 2>/dev/null; then
  echo "passwordless sudo is required to switch the nginx upstream" >&2
  exit 1
fi

printf '%s\n' "$body" | sudo tee /etc/nginx/stayblz-upstream.conf >/dev/null
# conf.d is already in the http context. Include the upstream once.
printf '%s\n' "include /etc/nginx/stayblz-upstream.conf;" | sudo tee /etc/nginx/conf.d/stayblz-upstream-include.conf >/dev/null
# A leftover copy of the upstream block in conf.d would define stayblz_api twice.
sudo rm -f /etc/nginx/conf.d/stayblz-upstream.conf
sudo nginx -t
sudo nginx -s reload
