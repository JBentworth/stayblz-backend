/**
 * Logs one throttled warning when the Node thread stalls. The boot warm-up job
 * name is included so a later server-logs run can point at the blocking work.
 */
import { monitorEventLoopDelay } from "node:perf_hooks";
import { activeWarmJob } from "./bootQueue";
import { liveHttpCount } from "./dbGate";

const LAG_WARN_MS = 500;
const CHECK_MS = 250;
const THROTTLE_MS = 10_000;

let started = false;
let lastWarnAt = 0;
let lastWarning = "";
let timer: ReturnType<typeof setInterval> | null = null;
let loop: ReturnType<typeof monitorEventLoopDelay> | null = null;

export function startEventLoopLagMonitor() {
  if (started || process.env.NODE_ENV === "test") return false;
  started = true;
  loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  timer = setInterval(() => {
    if (!loop) return;
    const lagMs = Math.round(loop.max / 1e6);
    loop.reset();
    if (lagMs < LAG_WARN_MS) return;
    const now = Date.now();
    if (now - lastWarnAt < THROTTLE_MS) return;
    lastWarnAt = now;
    const job = activeWarmJob();
    lastWarning = `[boot] event-loop lag ${lagMs}ms live=${liveHttpCount()}${job ? ` job=${job}` : ""}`;
    console.warn(lastWarning);
  }, CHECK_MS);
  return true;
}

/** Tests. */
export function resetEventLoopLagMonitor() {
  if (timer) clearInterval(timer);
  timer = null;
  if (loop) loop.disable();
  loop = null;
  started = false;
  lastWarnAt = 0;
  lastWarning = "";
}

/** Tests: last lag warning line, if any. */
export function lastEventLoopLagWarning() {
  return lastWarning;
}

/** Tests: force the production check even when NODE_ENV=test. */
export function startEventLoopLagMonitorForTest() {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    return startEventLoopLagMonitor();
  } finally {
    process.env.NODE_ENV = previous;
  }
}
