/**
 * Barn Watch dead-man switch and daily test alerts. Runs every 30s in the single
 * pm2 fork. Runtime state is in memory until the additive migration is applied.
 */
import { supabase } from "./supabase";
import { barnWatchOn, cameraForBarn, camerasForBarn } from "./barnWatch";
import { watchdogOn } from "./barnWatchMonitor";
import {
  HEARTBEAT_STALE_MS,
  cameraHeartbeat,
  deviceLastSeenMs,
  seenCameraHeartbeats,
  storeDeviceEvent,
} from "./barnWatchIngest";
import { handleBarnWatchAlert, notifyCameraBackOnline, acknowledgeStagedEvent } from "./barnWatchEscalation";
import { barnWatchEventById, barnWatchEventsForBarn, markBarnWatchEventAcked } from "./barnWatch";

export const WATCHDOG_TICK_MS = 30_000;

export type TestSchedule = {
  enabled: boolean;
  time: string;
  timezone: string;
};

export type TestRun = {
  barnId: string;
  eventId: string;
  startedAt: string;
  acked: boolean;
  ackedBy: string | null;
  ackedAt: string | null;
};

const schedules = new Map<string, TestSchedule>();
const lastTestDay = new Map<string, string>();
const testRuns = new Map<string, TestRun>();
const openOffline = new Map<string, string>();
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let supremeSeeded = false;

export function resetBarnWatchWatchdog() {
  schedules.clear();
  lastTestDay.clear();
  testRuns.clear();
  openOffline.clear();
  supremeSeeded = false;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  running = false;
}

export function defaultTestSchedule(): TestSchedule {
  return { enabled: false, time: "20:00", timezone: "America/Denver" };
}

export function getTestSchedule(barnId: string) {
  return schedules.get(barnId) ?? defaultTestSchedule();
}

export function parseTestSchedule(body: unknown, current = defaultTestSchedule()): TestSchedule | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const row = body as Record<string, unknown>;
  const enabled = row.enabled === undefined ? current.enabled : typeof row.enabled === "boolean" ? row.enabled : null;
  const time = row.time === undefined ? current.time : typeof row.time === "string" ? row.time.trim() : "";
  const timezone = row.timezone === undefined ? current.timezone : typeof row.timezone === "string" ? row.timezone.trim() : "";
  if (enabled === null || !/^\d{2}:\d{2}$/.test(time) || !timezone || timezone.length > 64) return null;
  const [hour, minute] = time.split(":").map(Number);
  if (hour > 23 || minute > 59) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
  } catch {
    return null;
  }
  return { enabled, time, timezone };
}

export function setTestSchedule(barnId: string, next: TestSchedule) {
  schedules.set(barnId, next);
  return next;
}

export function testRunFor(eventId: string) {
  return testRuns.get(eventId) ?? null;
}

export function markTestAcked(eventId: string, userId: string | null) {
  const run = testRuns.get(eventId);
  if (!run || run.acked) return run ?? null;
  run.acked = true;
  run.ackedBy = userId;
  run.ackedAt = new Date().toISOString();
  return run;
}

function offlineKey(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

function localParts(timezone: string, at: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const read = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    day: `${read("year")}-${read("month")}-${read("day")}`,
    time: `${read("hour")}:${read("minute")}`,
  };
}

async function seedSupremeQ() {
  if (supremeSeeded) return;
  supremeSeeded = true;
  try {
    const { data } = await supabase.from("member_stables").select("id,name").ilike("name", "%Supreme Q%");
    for (const row of data ?? []) {
      const id = String(row.id);
      if (!schedules.has(id)) schedules.set(id, defaultTestSchedule());
    }
  } catch {
    supremeSeeded = false;
  }
}

function cameraIsStale(barnId: string, cameraId: string, now: number) {
  const beat = cameraHeartbeat(barnId, cameraId);
  if (!beat) return false;
  if (!beat.videoOk) return true;
  if (now - beat.lastSeenMs >= HEARTBEAT_STALE_MS) return true;
  const deviceSeen = deviceLastSeenMs(barnId);
  if (deviceSeen && now - deviceSeen >= HEARTBEAT_STALE_MS) return true;
  return false;
}

function cameraIsHealthy(barnId: string, cameraId: string, now: number) {
  const beat = cameraHeartbeat(barnId, cameraId);
  if (!beat || !beat.videoOk) return false;
  if (now - beat.lastSeenMs >= HEARTBEAT_STALE_MS) return false;
  const deviceSeen = deviceLastSeenMs(barnId);
  if (deviceSeen && now - deviceSeen >= HEARTBEAT_STALE_MS) return false;
  return true;
}

async function openOfflineAlert(barnId: string, cameraId: string) {
  const key = offlineKey(barnId, cameraId);
  const existingId = openOffline.get(key);
  if (existingId) {
    const existing = barnWatchEventById(existingId);
    if (existing && !existing.resolvedAt && !existing.acknowledgedAt) return existing;
  }
  const camera = cameraForBarn(barnId, cameraId);
  const stored = storeDeviceEvent({
    barnId,
    cameraId,
    ts: new Date().toISOString(),
    type: "foal_watch_offline",
    severity: "critical",
    details: { reason: "dead_man" },
    snapshotJpeg: null,
    snapshotUrl: null,
    title: "Foal watch offline",
  });
  stored.event.title = "Foal watch offline";
  openOffline.set(key, stored.event.id);
  await handleBarnWatchAlert(stored.event, camera?.name ?? cameraId);
  return stored.event;
}

async function resolveOfflineAlert(barnId: string, cameraId: string) {
  const key = offlineKey(barnId, cameraId);
  const eventId = openOffline.get(key);
  if (!eventId) return null;
  const event = barnWatchEventById(eventId);
  openOffline.delete(key);
  if (!event) return null;
  event.resolvedAt = new Date().toISOString();
  markBarnWatchEventAcked(eventId, null);
  await acknowledgeStagedEvent(eventId, "app", null);
  const camera = cameraForBarn(barnId, cameraId);
  await notifyCameraBackOnline(barnId, cameraId, camera?.name ?? cameraId);
  return event;
}

export async function resolveOfflineForCamera(barnId: string, cameraId: string) {
  return resolveOfflineAlert(barnId, cameraId);
}

export function openOfflineEventId(barnId: string, cameraId: string) {
  return openOffline.get(offlineKey(barnId, cameraId)) ?? null;
}

async function barnIdsToScan() {
  const ids = new Set<string>();
  for (const beat of seenCameraHeartbeats()) ids.add(beat.barnId);
  for (const barnId of schedules.keys()) ids.add(barnId);
  return [...ids];
}

export async function fireTestAlert(barnId: string) {
  const cameras = camerasForBarn(barnId);
  const camera = cameras[0];
  const cameraId = camera?.id ?? "barn";
  const { data } = await supabase.from("member_stables").select("name").eq("id", barnId).maybeSingle();
  const barn = typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "the barn";
  const title = `TEST: Barn Watch daily check for ${barn}. Reply SEEN`;
  const stored = storeDeviceEvent({
    barnId,
    cameraId,
    ts: new Date().toISOString(),
    type: "test_alert",
    severity: "critical",
    details: { test: true },
    snapshotJpeg: null,
    snapshotUrl: null,
    test: true,
    title,
  });
  stored.event.test = true;
  stored.event.title = title;
  testRuns.set(stored.event.id, {
    barnId,
    eventId: stored.event.id,
    startedAt: stored.event.receivedAt,
    acked: false,
    ackedBy: null,
    ackedAt: null,
  });
  await handleBarnWatchAlert(stored.event, camera?.name ?? cameraId);
  return { event: stored.event, title, run: testRuns.get(stored.event.id)! };
}

export async function recordTestAlert(barnId: string) {
  const cameras = camerasForBarn(barnId);
  const camera = cameras[0];
  const cameraId = camera?.id ?? "barn";
  const { data } = await supabase.from("member_stables").select("name").eq("id", barnId).maybeSingle();
  const barn = typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "the barn";
  const title = `TEST: Barn Watch call check for ${barn}. Press 1 to acknowledge.`;
  const stored = storeDeviceEvent({
    barnId,
    cameraId,
    ts: new Date().toISOString(),
    type: "test_alert",
    severity: "critical",
    details: { test: true, channel: "call" },
    snapshotJpeg: null,
    snapshotUrl: null,
    test: true,
    title,
  });
  stored.event.test = true;
  stored.event.title = title;
  testRuns.set(stored.event.id, {
    barnId,
    eventId: stored.event.id,
    startedAt: stored.event.receivedAt,
    acked: false,
    ackedBy: null,
    ackedAt: null,
  });
  return { event: stored.event, title, run: testRuns.get(stored.event.id)!, cameraName: camera?.name ?? cameraId, barnName: barn };
}

export async function tickBarnWatchWatchdog(now = Date.now()) {
  if (!barnWatchOn()) return { offline: 0, resolved: 0, tests: 0 };
  await seedSupremeQ();
  let offline = 0;
  let resolved = 0;
  let tests = 0;
  const at = new Date(now);
  for (const barnId of await barnIdsToScan()) {
    for (const camera of camerasForBarn(barnId)) {
      if (!watchdogOn(barnId, camera.id)) continue;
      if (cameraIsStale(barnId, camera.id, now)) {
        const before = openOfflineEventId(barnId, camera.id);
        await openOfflineAlert(barnId, camera.id);
        if (!before) offline += 1;
      } else if (cameraIsHealthy(barnId, camera.id, now) && openOfflineEventId(barnId, camera.id)) {
        await resolveOfflineAlert(barnId, camera.id);
        resolved += 1;
      }
    }
    const schedule = getTestSchedule(barnId);
    if (!schedule.enabled) continue;
    const local = localParts(schedule.timezone, at);
    if (local.time !== schedule.time) continue;
    if (lastTestDay.get(barnId) === local.day) continue;
    lastTestDay.set(barnId, local.day);
    await fireTestAlert(barnId);
    tests += 1;
  }
  return { offline, resolved, tests };
}

export function startBarnWatchWatchdog() {
  if (timer) return true;
  if (process.env.NODE_ENV === "test") return false;
  if ((process.env.pm_id || process.env.NODE_APP_INSTANCE || "0") !== "0") return false;
  const run = () => {
    if (running) return;
    running = true;
    void tickBarnWatchWatchdog()
      .catch((error) => {
        if (process.env.NODE_ENV !== "test") {
          console.warn("[barn-watch] watchdog tick failed", error instanceof Error ? error.message : "");
        }
      })
      .finally(() => {
        running = false;
      });
  };
  timer = setInterval(run, WATCHDOG_TICK_MS);
  if (typeof timer.unref === "function") timer.unref();
  return true;
}

export function activeOfflineAlerts(barnId: string) {
  return barnWatchEventsForBarn(barnId).filter((event) => event.type === "foal_watch_offline" && !event.resolvedAt);
}
