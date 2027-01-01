/**
 * Owner-facing Barn Watch health: last heartbeat age, per-camera state, last event.
 */
import { barnWatchEventsForBarn, camerasForBarn } from "./barnWatch";
import { barnWatchConfigHealth, cameraConfigIssue, parseBarnCamerasJson } from "./barnWatchConfig";
import { watchdogOn } from "./barnWatchMonitor";
import {
  CAMERA_UNHEALTHY_MS,
  HEARTBEAT_STALE_MS,
  cameraHeartbeat,
  cameraStatusUnhealthy,
  deviceLastSeenMs,
} from "./barnWatchIngest";
import { cameraWatchFor, lastEventForBarn, latestDeviceHeartbeatMs, outageFor } from "./barnWatchHeartbeatStore";

export function barnWatchHealth(barnId: string, now = Date.now()) {
  const deviceSeen = deviceLastSeenMs(barnId) || latestDeviceHeartbeatMs(barnId);
  const lastEvent = lastEventForBarn(barnId);
  const cameras = camerasForBarn(barnId).map((camera) => {
    const beat = cameraHeartbeat(barnId, camera.id);
    const stored = cameraWatchFor(barnId, camera.id);
    const lastSeenMs = beat?.lastSeenMs ?? stored?.lastSeenMs ?? 0;
    const videoOk = beat?.videoOk ?? stored?.videoOk ?? null;
    const status = beat?.status ?? stored?.status ?? null;
    const unhealthySinceMs = beat?.unhealthySinceMs ?? stored?.unhealthySinceMs ?? null;
    const stale = !lastSeenMs || now - lastSeenMs > HEARTBEAT_STALE_MS;
    const unhealthy = videoOk == null ? false : cameraStatusUnhealthy(Boolean(videoOk), status, beat?.producerOk ?? null);
    const configIssue = camera.misconfigured ? (cameraConfigIssue(barnId, camera.id)?.reason ?? "camera is misconfigured") : null;
    return {
      cameraId: camera.id,
      name: camera.name,
      misconfigured: Boolean(camera.misconfigured),
      configIssue,
      foaling: watchdogOn(barnId, camera.id) || /foaling/i.test(camera.id) || /foaling/i.test(camera.name) || Boolean(beat || stored),
      lastHeartbeatAt: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
      lastHeartbeatAgeMs: lastSeenMs ? Math.max(0, now - lastSeenMs) : null,
      videoOk,
      status,
      unhealthy: unhealthy || Boolean(camera.misconfigured),
      unhealthyForMs: unhealthy && unhealthySinceMs ? Math.max(0, now - unhealthySinceMs) : 0,
      stale: stale || Boolean(camera.misconfigured),
      lastEventAt: stored?.lastEventAt ?? null,
      lastEventType: stored?.lastEventType ?? null,
      outage: outageFor(barnId, camera.id) ?? outageFor(barnId, "barn"),
    };
  });
  const parsed = parseBarnCamerasJson();
  const recovered = barnWatchEventsForBarn(barnId)
    .filter((event) => event.type === "foal_watch_offline" && event.resolvedAt && now - Date.parse(event.resolvedAt) <= 5 * 60 * 1000)
    .map((event) => ({
      eventId: event.id,
      cameraId: event.cameraId,
      recoveredAt: event.resolvedAt,
      note: `recovered at ${event.resolvedAt}`,
    }));
  return {
    barnId,
    config: {
      ok: parsed.ok && barnWatchConfigHealth().deviceKeysParses,
      camerasJsonParses: barnWatchConfigHealth().camerasJsonParses,
      issues: parsed.issues.filter((issue) => !issue.barnId || issue.barnId === barnId).map((issue) => ({
        cameraId: issue.cameraId,
        reason: issue.reason,
      })),
    },
    recovered,
    monitoring: cameras.some((camera) => camera.foaling),
    lastHeartbeatAt: deviceSeen ? new Date(deviceSeen).toISOString() : null,
    lastHeartbeatAgeMs: deviceSeen ? Math.max(0, now - deviceSeen) : null,
    heartbeatStaleMs: HEARTBEAT_STALE_MS,
    cameraUnhealthyMs: CAMERA_UNHEALTHY_MS,
    lastEventDeliveredAt: lastEvent?.deliveredAt ?? null,
    lastEventType: lastEvent?.eventType ?? null,
    lastEventCameraId: lastEvent?.cameraId ?? null,
    cameras,
  };
}
