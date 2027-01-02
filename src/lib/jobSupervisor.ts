/**
 * Starts Stayblz background jobs only while this process holds the job lease.
 * Standby colors answer HTTP and wait. Tests leave the lease off.
 */
import {
  heartbeatJobLease,
  jobLeaseEnabled,
  jobLeaseTtlMs,
  releaseJobLease,
  tryAcquireJobLease,
  type JobLeaseRecord,
} from "./jobLease";

export type JobStart = () => Promise<void> | void;

let held: JobLeaseRecord | null = null;
let starting: Promise<void> | null = null;
let started = false;
let handedOver = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let beatTimer: ReturnType<typeof setInterval> | null = null;
let startJobs: JobStart | null = null;

export function holdsJobLease() {
  if (!jobLeaseEnabled()) return true;
  return Boolean(held);
}

export function jobLeaseState(): "off" | "held" | "standby" | "handed-over" {
  if (!jobLeaseEnabled()) return "off";
  if (held) return "held";
  if (handedOver) return "handed-over";
  return "standby";
}

function jobMode() {
  return (process.env.STAYBLZ_JOB_MODE ?? "").trim().toLowerCase();
}

function clearTimers() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (beatTimer) {
    clearInterval(beatTimer);
    beatTimer = null;
  }
}

async function runStart() {
  if (started || !startJobs) return;
  if (starting) {
    await starting;
    return;
  }
  starting = Promise.resolve()
    .then(() => startJobs?.())
    .then(() => {
      started = true;
    })
    .finally(() => {
      starting = null;
    });
  await starting;
}

async function flushStandbyAlerts() {
  try {
    const { flushStandbyBarnWatchDeliveries } = await import("./barnWatchEscalation.js");
    await flushStandbyBarnWatchDeliveries();
  } catch (error) {
    console.error("Standby Barn Watch flush failed:", error instanceof Error ? error.message : "unknown");
  }
}

async function takeLeaseAndStart() {
  if (handedOver || held) return Boolean(held);
  const record = tryAcquireJobLease();
  if (!record) return false;
  held = record;
  if (beatTimer) clearInterval(beatTimer);
  const every = Math.max(200, Math.floor(jobLeaseTtlMs() / 3));
  beatTimer = setInterval(() => {
    if (!held) return;
    if (!heartbeatJobLease(held.token)) {
      console.error("Stayblz job lease lost; stopping this process so two job runners cannot overlap.");
      process.exit(1);
    }
  }, every);
  if (typeof beatTimer.unref === "function") beatTimer.unref();
  console.log(`Stayblz job lease held by ${record.holder} (${record.color})`);
  await runStart();
  await flushStandbyAlerts();
  return true;
}

export async function startJobSupervisor(start: JobStart) {
  startJobs = start;
  if (!jobLeaseEnabled()) {
    await runStart();
    return;
  }
  if (jobMode() !== "standby") {
    await takeLeaseAndStart();
  }
  if (held) return;
  const every = Math.max(150, Math.floor(jobLeaseTtlMs() / 5));
  pollTimer = setInterval(() => {
    void takeLeaseAndStart().catch((error) => {
      console.error("Job lease acquire failed:", error instanceof Error ? error.message : "unknown");
    });
  }, every);
  if (typeof pollTimer.unref === "function") pollTimer.unref();
}

export function releaseHeldJobLease() {
  if (!held) return false;
  const token = held.token;
  held = null;
  handedOver = true;
  if (beatTimer) {
    clearInterval(beatTimer);
    beatTimer = null;
  }
  return releaseJobLease(token);
}

export function handOverJobLease() {
  return releaseHeldJobLease();
}

export function stopJobSupervisor() {
  clearTimers();
  releaseHeldJobLease();
}

export function resetJobSupervisorForTests() {
  clearTimers();
  held = null;
  starting = null;
  started = false;
  handedOver = false;
  startJobs = null;
}
