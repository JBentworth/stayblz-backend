#!/usr/bin/env bash
# Print the pm2 name of the live Stayblz API. Legacy stayblz-api wins while it is online.
set -euo pipefail
cd "$(dirname "$0")/.."

online() {
  pm2 jlist 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const apps = JSON.parse(s);
        const want = process.argv[1];
        const hit = apps.find((p) => p.name === want && (p.pm2_env || {}).status === "online");
        process.exit(hit ? 0 : 1);
      } catch {
        process.exit(1);
      }
    });
  ' "$1"
}

if online stayblz-api; then
  printf '%s\n' "stayblz-api"
  exit 0
fi

color=""
if [ -f .stayblz-active-color ]; then
  color=$(tr -d '[:space:]' < .stayblz-active-color)
fi
if [ "$color" != "blue" ] && [ "$color" != "green" ]; then
  if online stayblz-api-green && ! online stayblz-api-blue; then
    color=green
  else
    color=blue
  fi
fi
printf '%s\n' "stayblz-api-${color}"
