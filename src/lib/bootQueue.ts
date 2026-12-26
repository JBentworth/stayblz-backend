/**
 * One background warm-up at a time. Overlapping catalog, FormFav, Claim Game, and
 * racing jobs froze the 903 MB API process after boot. Jobs wait for the one
 * before them, yield, then pause briefly so HTTP can run.
 */
import { runAsBackground } from "./dbGate";
import { yieldLoop } from "./yieldLoop";

const DEFAULT_PAUSE_MS = 350;

type Job = { name: string; work: () => Promise<void> | void };

const pending: Job[] = [];
const queued = new Set<string>();
let pumping = false;
let pauseMs = DEFAULT_PAUSE_MS;

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function queueOn() {
  return process.env.NODE_ENV !== "test" || process.env.BOOT_QUEUE === "on";
}

/** Tests: shorten the gap between jobs. */
export function setBootQueuePauseMs(ms: number) {
  pauseMs = Math.max(0, Math.floor(ms));
}

/** Tests: drop anything still waiting. */
export function resetBootQueue() {
  pending.length = 0;
  queued.clear();
  pumping = false;
  pauseMs = DEFAULT_PAUSE_MS;
}

export function bootQueueBusy() {
  return pumping || pending.length > 0;
}

export function enqueueWarmJob(name: string, work: () => Promise<void> | void) {
  if (!queueOn()) {
    void Promise.resolve()
      .then(work)
      .catch((error) => {
        console.error("Background start failed:", error instanceof Error ? error.message : "unknown");
      });
    return;
  }
  if (queued.has(name)) return;
  queued.add(name);
  pending.push({ name, work });
  void pump();
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (pending.length) {
      const job = pending.shift();
      if (!job) break;
      try {
        await runAsBackground(async () => {
          await yieldLoop();
          await job.work();
          await yieldLoop();
        });
      } catch (error) {
        console.error("Background start failed:", error instanceof Error ? error.message : "unknown");
      } finally {
        queued.delete(job.name);
      }
      if (pending.length && pauseMs > 0) await sleep(pauseMs);
    }
  } finally {
    pumping = false;
    if (pending.length) void pump();
  }
}
