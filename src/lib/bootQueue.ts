/**
 * One background warm-up at a time. Overlapping catalog, FormFav, Claim Game, and
 * racing jobs froze the 903 MB API process after boot. Jobs wait for the one
 * before them, yield, then pause briefly so HTTP can run.
 *
 * Lightweight start jobs run before the Claim Game board rebuild so a 4-minute
 * Claim Game pass cannot starve catalog, racing, and Challenge warm-ups.
 */
import { runAsBackground, waitWhileRequestsRun } from "./dbGate";
import { yieldLoop } from "./yieldLoop";

const DEFAULT_PAUSE_MS = 350;

type Job = { name: string; work: () => Promise<void> | void; priority: number };

const pending: Job[] = [];
const queued = new Set<string>();
let pumping = false;
let pumpScheduled = false;
let pauseMs = DEFAULT_PAUSE_MS;
let activeJob: string | null = null;

const HEAVY_JOBS = new Set(["claim-board", "claim-pedigree"]);

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function queueOn() {
  return process.env.NODE_ENV !== "test" || process.env.BOOT_QUEUE === "on";
}

function jobPriority(name: string) {
  if (HEAVY_JOBS.has(name)) return 20;
  if (name.endsWith("-start") || name === "formfav-index-start") return 1;
  return 5;
}

function takeNext(): Job | undefined {
  if (!pending.length) return undefined;
  let best = 0;
  for (let index = 1; index < pending.length; index += 1) {
    if (pending[index].priority < pending[best].priority) best = index;
  }
  return pending.splice(best, 1)[0];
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
  pumpScheduled = false;
  pauseMs = DEFAULT_PAUSE_MS;
  activeJob = null;
}

export function bootQueueBusy() {
  return pumping || pending.length > 0;
}

/** Name of the warm-up job currently running, if any. */
export function activeWarmJob() {
  return activeJob;
}

/** Tests: name the job the lag monitor should report. */
export function setActiveWarmJobForTest(name: string | null) {
  activeJob = name;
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
  pending.push({ name, work, priority: jobPriority(name) });
  schedulePump();
}

function schedulePump() {
  if (pumpScheduled || pumping) return;
  pumpScheduled = true;
  setImmediate(() => {
    pumpScheduled = false;
    void pump();
  });
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (pending.length) {
      const job = takeNext();
      if (!job) break;
      activeJob = job.name;
      try {
        await waitWhileRequestsRun();
        await runAsBackground(async () => {
          await yieldLoop();
          await job.work();
          await yieldLoop();
        });
      } catch (error) {
        console.error("Background start failed:", error instanceof Error ? error.message : "unknown");
      } finally {
        queued.delete(job.name);
        activeJob = null;
      }
      if (pending.length && pauseMs > 0) await sleep(pauseMs);
    }
  } finally {
    pumping = false;
    activeJob = null;
    if (pending.length) void pump();
  }
}
