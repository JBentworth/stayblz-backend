/**
 * Clear stale Barn Watch banners through the normal event store.
 * Offline alerts recover when the camera is currently healthy. Motion alerts
 * are never treated as recovered; only old non-critical duplicates collapse.
 */
import { randomUUID } from "node:crypto";
import {
  barnWatchEventsForBarn,
  camerasForBarn,
  markBarnWatchEventAcked,
  resolveBarnWatchEvent,
  type BarnWatchEvent,
} from "./barnWatch";
import {
  HEARTBEAT_STALE_MS,
  cameraHeartbeat,
  cameraStatusUnhealthy,
} from "./barnWatchIngest";
import { persistEventRecord, hydrateBarnWatchFeedback } from "./barnWatchFeedback";
import { hydrateBarnWatchEventLog } from "./barnWatch";
import { persistOutage, outageFor } from "./barnWatchHeartbeatStore";
import { acknowledgeStagedEvent, notifyCameraBackOnline } from "./barnWatchEscalation";

const RECOVERY_STABLE_MS = 60_000;

export const FRAME_ADVANCING_MAX_S = 30;
export const DEFAULT_STALE_DUPLICATE_MS = 30 * 60 * 1000;
const MOTION_TYPES = new Set(["restless", "up_down", "down_long"]);

export function staleDuplicateMs() {
  const raw = Number(process.env.BARN_WATCH_STALE_DUPLICATE_MS ?? DEFAULT_STALE_DUPLICATE_MS);
  if (!Number.isFinite(raw) || raw < 60_000 || raw > 24 * 60 * 60 * 1000) return DEFAULT_STALE_DUPLICATE_MS;
  return raw;
}

function detailsOf(event: BarnWatchEvent) {
  return event.details && typeof event.details === "object" && !Array.isArray(event.details)
    ? { ...(event.details as Record<string, unknown>) }
    : {};
}

function eventTimeMs(event: BarnWatchEvent) {
  return Date.parse(event.at || event.receivedAt) || 0;
}

function isOpen(event: BarnWatchEvent) {
  return !event.resolvedAt && !event.acknowledgedAt;
}

function isCritical(event: BarnWatchEvent) {
  const severity = String(event.severity ?? "").trim().toLowerCase();
  return severity === "critical" || severity === "high";
}

export function cameraWatchHealthOk(barnId: string, cameraId: string, now = Date.now()) {
  const beat = cameraHeartbeat(barnId, cameraId);
  if (!beat) return false;
  if (now - beat.lastSeenMs > HEARTBEAT_STALE_MS) return false;
  if (!beat.videoOk || cameraStatusUnhealthy(beat.videoOk, beat.status, beat.producerOk)) return false;
  if (beat.lastFrameAgeS != null && beat.lastFrameAgeS > FRAME_ADVANCING_MAX_S) return false;
  return true;
}

async function persistResolved(event: BarnWatchEvent) {
  resolveBarnWatchEvent(event.id);
  markBarnWatchEventAcked(event.id, null);
  await persistEventRecord(event, null);
  await acknowledgeStagedEvent(event.id, "app", null);
}

async function recoverOffline(event: BarnWatchEvent, now: number) {
  if (event.resolvedAt) return false;
  const recoveredAt = new Date(now).toISOString();
  const details = detailsOf(event);
  details.recoveredAt = recoveredAt;
  details.recoveryNote = `recovered at ${recoveredAt}`;
  event.details = details;
  event.resolvedAt = recoveredAt;
  event.title = `${event.title || "Barn Watch offline"} — recovered at ${recoveredAt}`;
  await persistResolved(event);
  return true;
}

async function collapseDuplicate(event: BarnWatchEvent, now: number, keptId: string, reason: string) {
  if (event.resolvedAt) return false;
  const at = new Date(now).toISOString();
  const details = detailsOf(event);
  details.collapsed = true;
  details.collapsedInto = keptId;
  details.collapseReason = reason;
  details.collapsedAt = at;
  event.details = details;
  event.resolvedAt = at;
  event.title = `${event.title || event.type} — stale duplicate collapsed at ${at}`;
  await persistResolved(event);
  return true;
}

export async function sweepBarnWatchStaleAlerts(barnId: string, now = Date.now()) {
  await hydrateBarnWatchEventLog();
  await hydrateBarnWatchFeedback(barnId);
  let recovered = 0;
  let collapsed = 0;
  const cameras = new Set<string>([
    ...camerasForBarn(barnId).map((camera) => camera.id),
    ...barnWatchEventsForBarn(barnId).map((event) => event.cameraId),
  ]);

  for (const cameraId of cameras) {
    const openOffline = barnWatchEventsForBarn(barnId)
      .filter((event) => event.cameraId === cameraId && event.type === "foal_watch_offline" && isOpen(event))
      .sort((a, b) => eventTimeMs(b) - eventTimeMs(a));
    if (!openOffline.length) continue;
    if (cameraWatchHealthOk(barnId, cameraId, now)) {
      let notifiedId: string | null = null;
      for (const event of openOffline) {
        if (now - eventTimeMs(event) < RECOVERY_STABLE_MS) continue;
        if (await recoverOffline(event, now)) {
          recovered += 1;
          notifiedId = notifiedId ?? event.id;
        }
      }
      const outage = outageFor(barnId, cameraId);
      if (outage) await persistOutage({ ...outage, resolvedAt: new Date(now).toISOString() });
      if (notifiedId) {
        const camera = camerasForBarn(barnId).find((row) => row.id === cameraId);
        await notifyCameraBackOnline(barnId, cameraId, camera?.name ?? cameraId, notifiedId);
      }
      continue;
    }
    const kept = openOffline[0];
    for (const event of openOffline.slice(1)) {
      if (await collapseDuplicate(event, now, kept.id, "duplicate_offline")) collapsed += 1;
    }
  }

  const openMotion = barnWatchEventsForBarn(barnId).filter((event) => MOTION_TYPES.has(event.type) && isOpen(event));
  const groups = new Map<string, BarnWatchEvent[]>();
  for (const event of openMotion) {
    if (isCritical(event)) continue;
    const key = `${event.cameraId}:${event.type}`;
    const list = groups.get(key) ?? [];
    list.push(event);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => eventTimeMs(b) - eventTimeMs(a));
    const kept = list[0];
    for (const event of list.slice(1)) {
      if (now - eventTimeMs(event) < staleDuplicateMs()) continue;
      if (await collapseDuplicate(event, now, kept.id, "stale_noncritical_duplicate")) collapsed += 1;
    }
  }

  return { recovered, collapsed, sweepId: randomUUID() };
}
