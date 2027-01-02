#!/usr/bin/env bash
# Blue/green deploy for the Stayblz API. Fork mode only. Never cluster.
# Starts the idle color, health-checks it, switches nginx, hands over the job
# lease, then drains and stops the old color.
set -euo pipefail
cd "$(dirname "$0")/.."

NEW_SHA=${NEW_SHA:?NEW_SHA is required}
PREV=${PREV:?PREV is required}
NEW_VER=$(printf '%s' "$NEW_SHA" | cut -c1-12)
PREV_VER=$(printf '%s' "$PREV" | cut -c1-12)
PREV_LOCK_HASH=${PREV_LOCK_HASH:-}
PUBLIC_HEALTH=${PUBLIC_HEALTH:-https://api.stayblz-app.com/api/health}
LOG=${LOG:-/tmp/stayblz-deploy.log}
MIN_AVAIL_MB=${STAYBLZ_DEPLOY_MIN_AVAIL_MB:-280}

log() { echo "== $*" | tee -a "$LOG"; }

json_health_ok() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const body = JSON.parse(s);
        if (body && body.ok === true && body.version === process.argv[1]) process.exit(0);
      } catch {}
      process.exit(1);
    });
  ' "$1"
}

health_jobs_held() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const body = JSON.parse(s);
        if (body && body.ok === true && (body.jobs === "held" || body.jobs === "off")) process.exit(0);
      } catch {}
      process.exit(1);
    });
  '
}

http_code() {
  curl -sS -o /dev/null -w "%{http_code}" --max-time 15 "$1" || echo "000"
}

non_5xx() {
  code=$(http_code "$1")
  case "$code" in
    5*|000) echo "== $1 -> $code" >> "$LOG"; return 1 ;;
    *) echo "== $1 -> $code" >> "$LOG"; return 0 ;;
  esac
}

pm2_online() {
  pm2 jlist 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const apps = JSON.parse(s);
        const hit = apps.find((p) => p.name === process.argv[1] && (p.pm2_env || {}).status === "online");
        process.exit(hit ? 0 : 1);
      } catch { process.exit(1); }
    });
  ' "$1"
}

pm2_pid() {
  pm2 jlist 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const apps = JSON.parse(s);
        const hit = apps.find((p) => p.name === process.argv[1]);
        process.stdout.write(hit && hit.pid ? String(hit.pid) : "");
      } catch {}
    });
  ' "$1"
}

assert_fork() {
  pm2 jlist | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      const apps = JSON.parse(s);
      for (const p of apps) {
        if (!/^stayblz-api/.test(p.name || "")) continue;
        const env = p.pm2_env || {};
        const monit = p.monit || {};
        console.log("PM2", p.name, "status", env.status, "restarts", env.restart_time, "mem", monit.memory, "mode", env.exec_mode, "instances", env.instances);
        if (env.status !== "online") continue;
        if (env.exec_mode !== "fork_mode" && env.exec_mode !== "fork") {
          console.log("PM2", p.name, "is not fork mode");
          process.exit(1);
        }
        const instances = env.instances == null || env.instances === "" ? 1 : Number(env.instances);
        if (instances !== 1) {
          console.log("PM2", p.name, "is not 1 instance");
          process.exit(1);
        }
      }
    });
  '
}

color_port() {
  case "$1" in
    green|stayblz-api-green) printf '%s\n' 4001 ;;
    *) printf '%s\n' 4000 ;;
  esac
}

other_color() {
  if [ "$1" = "green" ]; then printf '%s\n' blue; else printf '%s\n' green; fi
}

detect_active() {
  if pm2_online stayblz-api; then
    printf '%s\n' legacy
    return
  fi
  if [ -f .stayblz-active-color ]; then
    color=$(tr -d '[:space:]' < .stayblz-active-color)
    if [ "$color" = "blue" ] || [ "$color" = "green" ]; then
      printf '%s\n' "$color"
      return
    fi
  fi
  if pm2_online stayblz-api-green && ! pm2_online stayblz-api-blue; then
    printf '%s\n' green
  else
    printf '%s\n' blue
  fi
}

wait_health() {
  port=$1
  want=$2
  tries=${3:-30}
  for i in $(seq 1 "$tries"); do
    body=$(curl -fsS --max-time 8 "http://127.0.0.1:${port}/api/health" || true)
    if printf '%s' "$body" | json_health_ok "$want"; then
      log "health ${port} matched ${want} on attempt ${i}"
      return 0
    fi
    sleep 2
  done
  log "health ${port} never matched ${want}"
  return 1
}

wait_jobs_held() {
  port=$1
  for i in $(seq 1 30); do
    body=$(curl -fsS --max-time 8 "http://127.0.0.1:${port}/api/health" || true)
    if printf '%s' "$body" | health_jobs_held; then
      log "job lease held on port ${port} on attempt ${i}"
      return 0
    fi
    sleep 1
  done
  log "job lease was not held on port ${port}"
  return 1
}

gate_once() {
  want=$1
  port=$2
  local_body=$(curl -fsS --max-time 8 "http://127.0.0.1:${port}/api/health" || true)
  public_body=$(curl -fsS --max-time 12 "$PUBLIC_HEALTH" || true)
  printf '%s' "$local_body" | json_health_ok "$want" || return 1
  printf '%s' "$public_body" | json_health_ok "$want" || return 1
  non_5xx "http://127.0.0.1:${port}/api/status" || return 1
  non_5xx "http://127.0.0.1:${port}/api/public/racing/meetings" || return 1
  non_5xx "http://127.0.0.1:${port}/api/pay/processor" || return 1
  non_5xx https://api.stayblz-app.com/api/status || return 1
  non_5xx https://api.stayblz-app.com/api/public/racing/meetings || return 1
  non_5xx https://api.stayblz-app.com/api/pay/processor || return 1
  return 0
}

wait_for_gate() {
  want=$1
  port=$2
  for i in $(seq 1 30); do
    if gate_once "$want" "$port"; then
      log "health gate passed for ${want} on attempt ${i}"
      return 0
    fi
    sleep 3
  done
  log "health gate failed for ${want} after ~90s"
  return 1
}

restore_dist() {
  if [ -d dist-old ]; then
    rm -rf dist
    mv dist-old dist
    log "restored dist from dist-old"
  fi
}

stop_color() {
  name=$1
  pm2 stop "$name" >/dev/null 2>&1 || true
  pm2 delete "$name" >/dev/null 2>&1 || true
}

start_idle() {
  color=$1
  name="stayblz-api-${color}"
  port=$(color_port "$color")
  stop_color "$name"
  STAYBLZ_JOB_MODE=standby RENDER_GIT_COMMIT="$NEW_SHA" PORT="$port" \
    pm2 start ecosystem.config.cjs --only "$name" --update-env
}

handover_from() {
  old_name=$1
  new_port=$2
  pid=$(pm2_pid "$old_name")
  if [ -n "$pid" ]; then
    kill -USR2 "$pid" 2>/dev/null || true
  fi
  # Legacy stayblz-api has no lease. Stopping it releases in-process jobs.
  if [ "$old_name" = "stayblz-api" ]; then
    pm2 stop stayblz-api >/dev/null 2>&1 || true
  fi
  wait_jobs_held "$new_port"
}

drain_stop() {
  name=$1
  pm2 stop "$name" >/dev/null 2>&1 || true
  for _ in $(seq 1 25); do
    if ! pm2_online "$name"; then
      return 0
    fi
    sleep 1
  done
}

rollback_before_switch() {
  idle_name=$1
  log "rolling back before nginx switch; leaving traffic on the live color"
  stop_color "$idle_name"
  restore_dist
  git checkout --force "$PREV" >/dev/null 2>&1 || true
}

rollback_after_switch() {
  old_name=$1
  old_port=$2
  new_name=$3
  log "rolling back after nginx switch"
  bash scripts/write-stayblz-upstream.sh "$old_port" || true
  if [ "$old_name" = "stayblz-api" ]; then
    pm2 restart stayblz-api --update-env >/dev/null 2>&1 || pm2 start ecosystem.legacy.cjs --update-env
    printf '%s\n' "blue" > .stayblz-active-color
  else
    STAYBLZ_JOB_MODE=active pm2 restart "$old_name" --update-env >/dev/null 2>&1 \
      || STAYBLZ_JOB_MODE=active pm2 start ecosystem.config.cjs --only "$old_name" --update-env
    printf '%s\n' "${old_name#stayblz-api-}" > .stayblz-active-color
  fi
  stop_color "$new_name"
  restore_dist
  git checkout --force "$PREV" >/dev/null 2>&1 || true
}

# nginx must already send /api to stayblz_api. First deploy bootstraps that
# without stopping the live process.
if ! sudo -n true 2>/dev/null; then
  log "passwordless sudo is required to switch nginx"
  exit 1
fi
if ! sudo grep -R "proxy_pass http://stayblz_api" /etc/nginx/sites-enabled /etc/nginx/conf.d /etc/nginx/sites-available >/dev/null 2>&1; then
  log "nginx is still on the single-app proxy; running bootstrap"
  bash scripts/blue-green-bootstrap.sh
fi

avail_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
log "MemAvailable ${avail_mb} MB"
if [ "$avail_mb" -lt "$MIN_AVAIL_MB" ]; then
  log "not enough memory to start the idle color (need ${MIN_AVAIL_MB} MB available). Live traffic stays on the current process."
  restore_dist
  exit 1
fi

active=$(detect_active)
log "active color ${active}"

if [ "$active" = "legacy" ]; then
  old_name=stayblz-api
  old_color=blue
  old_port=4000
  idle_color=green
else
  old_color=$active
  old_name="stayblz-api-${old_color}"
  old_port=$(color_port "$old_color")
  idle_color=$(other_color "$old_color")
fi
idle_name="stayblz-api-${idle_color}"
idle_port=$(color_port "$idle_color")

export RENDER_GIT_COMMIT="$NEW_SHA"
log "starting idle ${idle_name} on ${idle_port}"
start_idle "$idle_color"

if ! wait_health "$idle_port" "$NEW_VER" 40; then
  rollback_before_switch "$idle_name"
  log "BAD DEPLOY: ${NEW_VER} never answered /api/health on the idle color"
  exit 1
fi

bash scripts/write-stayblz-upstream.sh "$idle_port"
printf '%s\n' "$idle_color" > .stayblz-active-color

if ! handover_from "$old_name" "$idle_port"; then
  rollback_after_switch "$old_name" "$old_port" "$idle_name"
  log "BAD DEPLOY: job lease did not move to ${idle_name}"
  exit 1
fi

# Stop the old color as soon as the new one holds the lease so two job
# runners cannot overlap. nginx is already on the new color.
drain_stop "$old_name"
if [ "$old_name" = "stayblz-api" ]; then
  pm2 delete stayblz-api >/dev/null 2>&1 || true
fi

if ! wait_for_gate "$NEW_VER" "$idle_port"; then
  rollback_after_switch "$old_name" "$old_port" "$idle_name"
  log "BAD DEPLOY: ${NEW_VER} failed the health gate"
  exit 1
fi

# Barn Watch dry-run against the new color. Never sends.
barn_watch_self_test() {
  token=""
  if [ -f .env ]; then
    token=$(grep -E '^BARN_WATCH_SELF_TEST_TOKEN=' .env | tail -n1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")
    if [ -z "$token" ]; then
      keys=$(grep -E '^BARN_WATCH_DEVICE_KEYS_JSON=' .env | tail -n1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")
      token=$(printf '%s' "$keys" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const parsed=JSON.parse(s||"{}");const first=parsed&&typeof parsed==="object"?Object.values(parsed).find(v=>typeof v==="string"&&v.trim()):"" ;process.stdout.write(first||"");}catch{process.stdout.write("");}})')
    fi
  fi
  if [ -z "$token" ]; then
    log "Barn Watch self-test skipped; no device key or self-test token is configured"
    return 0
  fi
  body=$(curl -sS --max-time 20 -X POST "http://127.0.0.1:${idle_port}/api/barn-watch/self-test" \
    -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '{}' || true)
  printf '%s' "$body" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const body = JSON.parse(s);
        if (body && body.ok === true && body.dryRun === true && body.sent === false) process.exit(0);
      } catch {}
      process.exit(1);
    });
  '
}

if ! barn_watch_self_test; then
  rollback_after_switch "$old_name" "$old_port" "$idle_name"
  log "BAD DEPLOY: ${NEW_VER} failed Barn Watch self-test"
  exit 1
fi
log "Barn Watch self-test passed"

# Keep the idle color stopped so only one API stays in memory.
stop_color "$old_name"
stop_color "stayblz-api-$(other_color "$idle_color")"
pm2 save
assert_fork
log "blue/green deploy finished on ${idle_name}"
