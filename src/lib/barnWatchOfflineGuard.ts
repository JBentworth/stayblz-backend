/**
 * Watcher-reported offline events become critical alarms only when the backend's
 * own heartbeat and video view agrees for a confirmation window. Brief blips stay
 * in history and do not escalate.
 */
import { barnWatchEventById, barnWatchEventsForBarn, cameraForBarn, type BarnWatchEvent } from "./barnWatch";
import {
  HEARTBEAT_STALE_MS,
  cameraHeartbeat,
  cameraStatusUnhealthy,
  deviceLastSeenMs,
} from "./barnWatchIngest";
import { persistEventRecord } from "./barnWatchFeedback";
import { persistOutage } from "./barnWatchHeartbeatStore";
import { handleBarnWatchAlert } from "./barnWatchEscalation";

function barnWatchInStartupGrace(now = Date.now()) {
  const { barnWatchInStartupGrace: inGrace } = require("./barnWatchWatchdog") as typeof import("./barnWatchWatchdog");
  return inGrace(now);
}

export const DEFAULT_OFFLINE_CONFIRM_MS = 75_000;

const OFFLINE_TYPES = new Set(["foal_watch_offline", "no_video", "offline", "camera_offline"]);

export function offlineConfirmMs() {
  const raw = Number(process.env.BARN_WATCH_OFFLINE_CONFIRM_MS ?? DEFAULT_OFFLINE_CONFIRM_MS);
  if (!Number.isFinite(raw) || raw < 1_000 || raw > 10 * 60_000) return DEFAULT_OFFLINE_CONFIRM_MS;
  return raw;
}

export function isWatcherOfflineType(type: string) {
  return OFFLINE_TYPES.has(type.trim().toLowerCase());
}

function detailsOf(event: BarnWatchEvent) {
  return event.details && typeof event.details === "object" && !Array.isArray(event.details)
    ? { ...(event.details as Record<string, unknown>) }
    : {};
}

function isConfirming(event: BarnWatchEvent) {
  return detailsOf(event).confirming === true && !event.resolvedAt;
}

function isDeadMan(event: BarnWatchEvent) {
  const details = detailsOf(event);
  return details.reason === "dead_man" || details.source === "watchdog";
}

export function backendOfflineAgrees(barnId: string, cameraId: string, now = Date.now()) {
  const beat = cameraHeartbeat(barnId, cameraId);
  if (beat) {
    if (cameraStatusUnhealthy(beat.videoOk, beat.status, beat.producerOk)) return true;
    if (now - beat.lastSeenMs > HEARTBEAT_STALE_MS) return true;
    return false;
  }
  if (barnWatchInStartupGrace(now)) return false;
  const deviceSeen = deviceLastSeenMs(barnId);
  if (deviceSeen && now - deviceSeen <= HEARTBEAT_STALE_MS) return false;
  return true;
}

export function backendOfflineForMs(barnId: string, cameraId: string, now = Date.now()) {
  if (!backendOfflineAgrees(barnId, cameraId, now)) return 0;
  const beat = cameraHeartbeat(barnId, cameraId);
  if (beat) {
    if (cameraStatusUnhealthy(beat.videoOk, beat.status, beat.producerOk)) {
      return Math.max(0, now - (beat.unhealthySinceMs ?? beat.lastSeenMs));
    }
    if (now - beat.lastSeenMs > HEARTBEAT_STALE_MS) {
      return Math.max(0, now - beat.lastSeenMs - HEARTBEAT_STALE_MS);
    }
  }
  const deviceSeen = deviceLastSeenMs(barnId);
  if (deviceSeen) return Math.max(0, now - deviceSeen - HEARTBEAT_STALE_MS);
  return offlineConfirmMs();
}

function openWatcherOffline(barnId: string, cameraId: string) {
  return barnWatchEventsForBarn(barnId).find((event) => (
    event.cameraId === cameraId
    && isWatcherOfflineType(event.type)
    && !event.resolvedAt
    && !isDeadMan(event)
  )) ?? null;
}

async function markBlip(event: BarnWatchEvent, now: number, reason: string) {
  const details = detailsOf(event);
  details.transientBlip = true;
  details.confirming = false;
  details.blipReason = reason;
  event.details = details;
  event.severity = "info";
  event.resolvedAt = new Date(now).toISOString();
  event.title = `${cameraForBarn(event.barnId, event.cameraId)?.name ?? event.cameraId}: transient offline blip`;
  await persistEventRecord(event, null);
}

async function promote(event: BarnWatchEvent, now: number) {
  const details = detailsOf(event);
  details.confirming = false;
  details.confirmed = true;
  details.confirmedAt = new Date(now).toISOString();
  event.details = details;
  event.severity = "critical";
  event.title = event.title || `Barn Watch has stopped watching ${cameraForBarn(event.barnId, event.cameraId)?.name ?? event.cameraId}`;
  await persistEventRecord(event, null);
  await persistOutage({
    barnId: event.barnId,
    targetId: event.cameraId,
    reason: "watcher_offline",
    openedAt: event.at,
    lastAlertAt: new Date(now).toISOString(),
    lastAlertAtMs: now,
    eventId: event.id,
    resolvedAt: null,
  });
  const camera = cameraForBarn(event.barnId, event.cameraId);
  await handleBarnWatchAlert(event, camera?.name ?? event.cameraId);
}

export async function considerWatcherOfflineEvent(event: BarnWatchEvent, now = Date.now()) {
  if (!isWatcherOfflineType(event.type) || isDeadMan(event)) {
    return { escalate: true as const, blip: false as const, confirming: false as const, debounced: false as const };
  }
  const existing = openWatcherOffline(event.barnId, event.cameraId);
  if (existing && existing.id !== event.id) {
    const details = detailsOf(event);
    details.debounced = true;
    details.debouncedInto = existing.id;
    event.details = details;
    event.severity = "info";
    event.resolvedAt = new Date(now).toISOString();
    event.title = `${cameraForBarn(event.barnId, event.cameraId)?.name ?? event.cameraId}: repeated offline report`;
    await persistEventRecord(event, null);
    return { escalate: false as const, blip: false as const, confirming: isConfirming(existing), debounced: true as const };
  }
  if (!backendOfflineAgrees(event.barnId, event.cameraId, now)) {
    await markBlip(event, now, "backend_healthy");
    return { escalate: false as const, blip: true as const, confirming: false as const, debounced: false as const };
  }
  if (backendOfflineForMs(event.barnId, event.cameraId, now) >= offlineConfirmMs()) {
    await promote(event, now);
    return { escalate: true as const, blip: false as const, confirming: false as const, debounced: false as const };
  }
  const details = detailsOf(event);
  details.confirming = true;
  details.confirmStartedAt = new Date(now).toISOString();
  event.details = details;
  event.severity = "warning";
  await persistEventRecord(event, null);
  return { escalate: false as const, blip: false as const, confirming: true as const, debounced: false as const };
}

export async function tickWatcherOfflineConfirmations(barnId: string, now = Date.now()) {
  let confirmed = 0;
  let blips = 0;
  for (const event of barnWatchEventsForBarn(barnId)) {
    if (!isConfirming(event) || isDeadMan(event)) continue;
    if (!backendOfflineAgrees(barnId, event.cameraId, now)) {
      await markBlip(event, now, "recovered_before_confirm");
      blips += 1;
      continue;
    }
    const started = Date.parse(String(detailsOf(event).confirmStartedAt ?? event.receivedAt ?? event.at)) || now;
    const heldFor = Math.max(backendOfflineForMs(barnId, event.cameraId, now), now - started);
    if (heldFor >= offlineConfirmMs()) {
      await promote(event, now);
      confirmed += 1;
    }
  }
  return { confirmed, blips };
}

export function eventIsActiveAlarm(event: BarnWatchEvent) {
  if (event.acknowledgedAt || event.resolvedAt) return false;
  const details = detailsOf(event);
  if (details.confirming === true || details.transientBlip === true || details.debounced === true) return false;
  return true;
}

export function confirmingEventById(eventId: string) {
  const event = barnWatchEventById(eventId);
  return event && isConfirming(event) ? event : null;
}
