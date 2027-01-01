/**
 * Barn Watch dead-man switch and daily test alerts. Runs every 30s in the single
 * pm2 fork. Heartbeat, outage, and reminder state is persisted so a restart
 * does not forget a watcher that has already gone silent.
 */
import { supabase } from "./supabase";
import { barnWatchOn, cameraForBarn, camerasForBarn } from "./barnWatch";
import { hydrateBarnWatchMonitor, watchdogOn } from "./barnWatchMonitor";
import { hydrateBarnWatchEscalations } from "./barnWatchEscalation";
import { loadTestSchedules, persistTestSchedule } from "./barnWatchSettingsStore";
import {
  CAMERA_UNHEALTHY_MS,
  HEARTBEAT_STALE_MS,
  OUTAGE_REMINDER_MS,
  cameraHeartbeat,
  cameraStatusUnhealthy,
  deviceLastSeenMs,
  hydrateBarnWatchIngest,
  seenCameraHeartbeats,
  storeDeviceEvent,
} from "./barnWatchIngest";
import { handleBarnWatchAlert, notifyCameraBackOnline, acknowledgeStagedEvent } from "./barnWatchEscalation";
import { barnWatchEventById, barnWatchEventsForBarn, hydrateBarnWatchEventLog, markBarnWatchEventAcked, resolveBarnWatchEvent } from "./barnWatch";
import { persistEventRecord, hydrateBarnWatchFeedback } from "./barnWatchFeedback";
import { configuredBarnIdsFromCameras, parseBarnCamerasJson } from "./barnWatchConfig";
import { rememberHydratedDeviceEvent } from "./barnWatchIngest";
import { loadBarnWatchEvents } from "./barnWatchEventStore";
import {
  armedAtMs,
  hydrateBarnWatchHeartbeatStore,
  outageFor,
  persistOutage,
  rememberArmed,
} from "./barnWatchHeartbeatStore";

export const WATCHDOG_TICK_MS = 30_000;
export const STARTUP_GRACE_MS = 5 * 60 * 1000;
export const RECOVERY_STABLE_MS = 60_000;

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
const healthySince = new Map<string, number>();
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let supremeSeeded = false;
let hydrated = false;
let processStartedAt = Date.now();

export function resetBarnWatchWatchdog() {
  schedules.clear();
  lastTestDay.clear();
  testRuns.clear();
  openOffline.clear();
  healthySince.clear();
  supremeSeeded = false;
  hydrated = false;
  processStartedAt = Date.now();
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

export async function saveTestSchedule(barnId: string, next: TestSchedule, actorUserId: string | null = null) {
  schedules.set(barnId, next);
  await persistTestSchedule(barnId, { ...next, lastRunDay: lastTestDay.get(barnId) ?? null });
  const { writeSettingsAudit } = await import("./barnWatchSettingsStore.js");
  await writeSettingsAudit({
    barnId,
    cameraId: null,
    actorUserId,
    source: "test_schedule",
    oldValue: null,
    newValue: next,
  });
  return next;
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

function cameraUnhealthy(barnId: string, cameraId: string) {
  const beat = cameraHeartbeat(barnId, cameraId);
  if (!beat) return false;
  return cameraStatusUnhealthy(beat.videoOk, beat.status, beat.producerOk);
}

function cameraHeartbeatStale(barnId: string, cameraId: string, now: number) {
  const beat = cameraHeartbeat(barnId, cameraId);
  if (beat && now - beat.lastSeenMs > HEARTBEAT_STALE_MS) return true;
  const deviceSeen = deviceLastSeenMs(barnId);
  if (deviceSeen && now - deviceSeen > HEARTBEAT_STALE_MS) return true;
  if (!beat && !deviceSeen) {
    const armed = armedAtMs(barnId);
    return Boolean(armed && now - armed > HEARTBEAT_STALE_MS);
  }
  return false;
}

function cameraUnhealthyTooLong(barnId: string, cameraId: string, now: number) {
  const beat = cameraHeartbeat(barnId, cameraId);
  if (!beat || !cameraUnhealthy(barnId, cameraId)) return false;
  const since = beat.unhealthySinceMs ?? beat.lastSeenMs;
  return now - since > CAMERA_UNHEALTHY_MS;
}

function cameraIsStale(barnId: string, cameraId: string, now: number) {
  return cameraHeartbeatStale(barnId, cameraId, now) || cameraUnhealthyTooLong(barnId, cameraId, now);
}

function cameraIsHealthy(barnId: string, cameraId: string, now: number) {
  const beat = cameraHeartbeat(barnId, cameraId);
  if (!beat || cameraUnhealthy(barnId, cameraId)) return false;
  if (now - beat.lastSeenMs > HEARTBEAT_STALE_MS) return false;
  const deviceSeen = deviceLastSeenMs(barnId);
  if (deviceSeen && now - deviceSeen > HEARTBEAT_STALE_MS) return false;
  return true;
}

function foalingCamera(camera: { id: string; name: string }) {
  return /foaling/i.test(camera.id) || /foaling/i.test(camera.name);
}

function cameraWatched(barnId: string, camera: { id: string; name: string }) {
  if (watchdogOn(barnId, camera.id)) return true;
  // Monitoring defaults to watch and lives in memory, so a restart turns the
  // #588 dead-man off. Configured foaling cameras stay watched while Barn Watch is on.
  if (foalingCamera(camera)) return true;
  // The droplet can keep watching a camera the app still shows as watch mode.
  return Boolean(cameraHeartbeat(barnId, camera.id));
}

function inStartupGrace(now: number) {
  return now - processStartedAt < STARTUP_GRACE_MS;
}

export function barnWatchInStartupGrace(now = Date.now()) {
  return inStartupGrace(now);
}

export function setBarnWatchProcessStartedAt(at: number) {
  processStartedAt = at;
}

export function expireBarnWatchStartupGrace(now = Date.now()) {
  processStartedAt = now - STARTUP_GRACE_MS - 1;
}

function noteHealthy(barnId: string, cameraId: string, now: number, healthy: boolean) {
  const key = offlineKey(barnId, cameraId);
  if (!healthy) {
    healthySince.delete(key);
    return 0;
  }
  const since = healthySince.get(key) ?? now;
  healthySince.set(key, since);
  return now - since;
}

function outageTitle(barnId: string, cameraId: string) {
  if (cameraId === "barn") return "Barn Watch has stopped watching the barn";
  const camera = cameraForBarn(barnId, cameraId);
  return `Barn Watch has stopped watching ${camera?.name ?? cameraId}`;
}

async function openOfflineAlert(barnId: string, cameraId: string, reason: string, now: number) {
  const key = offlineKey(barnId, cameraId);
  const existing = outageFor(barnId, cameraId);
  const existingId = existing?.eventId ?? openOffline.get(key);
  if (existingId) {
    const event = barnWatchEventById(existingId);
    if (existing && now - existing.lastAlertAtMs < OUTAGE_REMINDER_MS) {
      if (event && !event.resolvedAt) return event;
    } else if (existing && now - existing.lastAlertAtMs >= OUTAGE_REMINDER_MS) {
      const camera = cameraForBarn(barnId, cameraId);
      const reminder = storeDeviceEvent({
        barnId,
        cameraId: cameraId === "barn" ? (camerasForBarn(barnId)[0]?.id ?? "barn") : cameraId,
        ts: new Date(now).toISOString(),
        type: "foal_watch_offline",
        severity: "critical",
        details: { reason, reminder: true },
        snapshotJpeg: null,
        snapshotUrl: null,
        title: outageTitle(barnId, cameraId),
      });
      reminder.event.title = outageTitle(barnId, cameraId);
      await persistEventRecord(reminder.event, null);
      await persistOutage({
        ...existing,
        lastAlertAt: new Date(now).toISOString(),
        lastAlertAtMs: now,
        eventId: reminder.event.id,
      });
      openOffline.set(key, reminder.event.id);
      await handleBarnWatchAlert(reminder.event, camera?.name ?? cameraId);
      return reminder.event;
    } else if (event && !event.resolvedAt && !event.acknowledgedAt) {
      return event;
    }
  }
  const camera = cameraForBarn(barnId, cameraId === "barn" ? (camerasForBarn(barnId)[0]?.id ?? cameraId) : cameraId);
  const stored = storeDeviceEvent({
    barnId,
    cameraId: camera?.id ?? cameraId,
    ts: new Date(now).toISOString(),
    type: "foal_watch_offline",
    severity: "critical",
    details: { reason: "dead_man", cause: reason },
    snapshotJpeg: null,
    snapshotUrl: null,
    title: outageTitle(barnId, cameraId),
  });
  stored.event.title = outageTitle(barnId, cameraId);
  openOffline.set(key, stored.event.id);
  await persistOutage({
    barnId,
    targetId: cameraId,
    reason,
    openedAt: new Date(now).toISOString(),
    lastAlertAt: new Date(now).toISOString(),
    lastAlertAtMs: now,
    eventId: stored.event.id,
    resolvedAt: null,
  });
  await persistEventRecord(stored.event, null);
  await handleBarnWatchAlert(stored.event, cameraId === "barn" ? "the barn" : (camera?.name ?? cameraId));
  return stored.event;
}

async function resolveOfflineAlert(barnId: string, cameraId: string, now = Date.now()) {
  const key = offlineKey(barnId, cameraId);
  const stored = outageFor(barnId, cameraId);
  const eventId = stored?.eventId ?? openOffline.get(key);
  const recoveredAt = new Date(now).toISOString();
  const openEvents = barnWatchEventsForBarn(barnId).filter((event) => (
    event.type === "foal_watch_offline"
    && !event.resolvedAt
    && (cameraId === "barn" || event.cameraId === cameraId || event.id === eventId)
  ));
  if (!eventId && !stored && !openEvents.length) return null;
  const event = (eventId ? barnWatchEventById(eventId) : null) ?? openEvents[0] ?? null;
  openOffline.delete(key);
  healthySince.delete(key);
  if (stored) {
    await persistOutage({ ...stored, resolvedAt: recoveredAt });
  }
  const targets = event ? [event, ...openEvents.filter((row) => row.id !== event.id)] : openEvents;
  for (const row of targets) {
    resolveBarnWatchEvent(row.id);
    row.resolvedAt = recoveredAt;
    const details = row.details && typeof row.details === "object" && !Array.isArray(row.details)
      ? { ...(row.details as Record<string, unknown>) }
      : {};
    details.recoveredAt = recoveredAt;
    details.recoveryNote = `recovered at ${recoveredAt}`;
    row.details = details;
    row.title = `${row.title || "Barn Watch offline"} — recovered at ${recoveredAt}`;
    markBarnWatchEventAcked(row.id, null);
    await persistEventRecord(row, null);
    await acknowledgeStagedEvent(row.id, "app", null);
  }
  const camera = cameraForBarn(barnId, cameraId === "barn" ? (camerasForBarn(barnId)[0]?.id ?? cameraId) : cameraId);
  await notifyCameraBackOnline(
    barnId,
    camera?.id ?? cameraId,
    cameraId === "barn" ? "the barn" : (camera?.name ?? cameraId),
    event?.id ?? eventId,
  );
  return event;
}

export async function resolveOfflineForCamera(barnId: string, cameraId: string) {
  const camera = await resolveOfflineAlert(barnId, cameraId);
  if (outageFor(barnId, "barn") && cameraIsHealthy(barnId, cameraId, Date.now())) {
    await resolveOfflineAlert(barnId, "barn");
  }
  return camera;
}

export function openOfflineEventId(barnId: string, cameraId: string) {
  return outageFor(barnId, cameraId)?.eventId ?? openOffline.get(offlineKey(barnId, cameraId)) ?? null;
}

function configuredBarnIds() {
  parseBarnCamerasJson();
  return new Set(configuredBarnIdsFromCameras());
}

async function barnIdsToScan() {
  const ids = configuredBarnIds();
  for (const beat of seenCameraHeartbeats()) ids.add(beat.barnId);
  for (const barnId of schedules.keys()) ids.add(barnId);
  return [...ids];
}

async function ensureHydrated() {
  if (hydrated) return;
  try {
    await hydrateBarnWatchHeartbeatStore();
    await hydrateBarnWatchIngest();
    await hydrateBarnWatchEventLog();
    for (const row of await loadBarnWatchEvents()) {
      rememberHydratedDeviceEvent({
        ...row,
        severity: (row.severity as "info" | "warning" | "critical") ?? "warning",
        details: row.details ?? null,
        snapshot: row.snapshotUrl,
        clientEventId: row.clientEventId ?? null,
      });
    }
    await hydrateBarnWatchMonitor();
    await hydrateBarnWatchEscalations();
    for (const row of await loadTestSchedules()) {
      schedules.set(row.barnId, { enabled: row.enabled, time: row.time, timezone: row.timezone });
      if (row.lastRunDay) lastTestDay.set(row.barnId, row.lastRunDay);
    }
    hydrated = true;
    const { sweepBarnWatchStaleAlerts } = require("./barnWatchStaleAlerts") as typeof import("./barnWatchStaleAlerts");
    for (const barnId of await barnIdsToScan()) {
      await sweepBarnWatchStaleAlerts(barnId);
    }
  } catch (error) {
    console.error("[barn-watch] persisted watchdog load failed; in-memory state was left unchanged", error instanceof Error ? error.message : error);
  }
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
  await persistEventRecord(stored.event, null);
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
  await persistEventRecord(stored.event, null);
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
  await ensureHydrated();
  await seedSupremeQ();
  let offline = 0;
  let resolved = 0;
  let tests = 0;
  const at = new Date(now);
  for (const barnId of await barnIdsToScan()) {
    await hydrateBarnWatchFeedback(barnId);
    const { tickWatcherOfflineConfirmations } = require("./barnWatchOfflineGuard") as typeof import("./barnWatchOfflineGuard");
    await tickWatcherOfflineConfirmations(barnId, now);
    const { sweepBarnWatchStaleAlerts } = require("./barnWatchStaleAlerts") as typeof import("./barnWatchStaleAlerts");
    await sweepBarnWatchStaleAlerts(barnId, now);
    const watched = camerasForBarn(barnId).filter((camera) => cameraWatched(barnId, camera));
    if (watched.length) await rememberArmed(barnId, armedAtMs(barnId) || now);
    const deviceSeen = deviceLastSeenMs(barnId);
    const grace = inStartupGrace(now);
    const barnStale = !grace && watched.length > 0 && (
      (deviceSeen > 0 && now - deviceSeen > HEARTBEAT_STALE_MS)
      || (deviceSeen === 0 && armedAtMs(barnId) > 0 && now - armedAtMs(barnId) > HEARTBEAT_STALE_MS)
    );
    const barnHealthy = Boolean(deviceSeen && now - deviceSeen <= HEARTBEAT_STALE_MS);
    const barnHealthyFor = noteHealthy(barnId, "barn", now, barnHealthy);
    if (barnStale) {
      const before = openOfflineEventId(barnId, "barn");
      const opened = await openOfflineAlert(barnId, "barn", "heartbeat_stale", now);
      if (!before && opened) offline += 1;
    } else if (barnHealthyFor >= RECOVERY_STABLE_MS && openOfflineEventId(barnId, "barn")) {
      await resolveOfflineAlert(barnId, "barn", now);
      resolved += 1;
    }
    for (const camera of watched) {
      if (barnStale) continue;
      const healthy = cameraIsHealthy(barnId, camera.id, now);
      const healthyFor = noteHealthy(barnId, camera.id, now, healthy);
      const openEvent = barnWatchEventsForBarn(barnId).some((event) => event.type === "foal_watch_offline" && event.cameraId === camera.id && !event.resolvedAt);
      if (!grace && cameraIsStale(barnId, camera.id, now)) {
        const before = openOfflineEventId(barnId, camera.id);
        const reason = cameraUnhealthyTooLong(barnId, camera.id, now) ? "no_video" : "heartbeat_stale";
        await openOfflineAlert(barnId, camera.id, reason, now);
        if (!before) offline += 1;
      } else if (healthyFor >= RECOVERY_STABLE_MS && (openOfflineEventId(barnId, camera.id) || openEvent)) {
        await resolveOfflineAlert(barnId, camera.id, now);
        resolved += 1;
      }
    }
    const schedule = getTestSchedule(barnId);
    if (!schedule.enabled) continue;
    const local = localParts(schedule.timezone, at);
    if (local.time !== schedule.time) continue;
    if (lastTestDay.get(barnId) === local.day) continue;
    lastTestDay.set(barnId, local.day);
    void persistTestSchedule(barnId, { ...schedule, lastRunDay: local.day });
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
  void ensureHydrated();
  return true;
}

export function activeOfflineAlerts(barnId: string) {
  return barnWatchEventsForBarn(barnId).filter((event) => event.type === "foal_watch_offline" && !event.resolvedAt);
}

export { HEARTBEAT_STALE_MS, CAMERA_UNHEALTHY_MS, OUTAGE_REMINDER_MS };
