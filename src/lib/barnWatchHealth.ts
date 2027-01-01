/**
 * Owner-facing Barn Watch health: last heartbeat age, per-camera state, last event.
 */
import { camerasForBarn } from "./barnWatch";
import { watchdogOn } from "./barnWatchMonitor";
import {
  CAMERA_UNHEALTHY_MS,
  HEARTBEAT_STALE_MS,
  cameraHeartbeat,
  cameraStatusUnhealthy,
  deviceLastSeenMs,
} from "./barnWatchIngest";
import { cameraWatchFor, lastEventForBarn, latestDeviceHeartbeatMs, outageFor } from "./barnWatchHeartbeatStore";
import { workerBeatsForCamera } from "./barnWatchWorkers";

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
    return {
      cameraId: camera.id,
      name: camera.name,
      foaling: watchdogOn(barnId, camera.id) || /foaling/i.test(camera.id) || /foaling/i.test(camera.name) || Boolean(beat || stored),
      lastHeartbeatAt: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
      lastHeartbeatAgeMs: lastSeenMs ? Math.max(0, now - lastSeenMs) : null,
      videoOk,
      status,
      unhealthy,
      unhealthyForMs: unhealthy && unhealthySinceMs ? Math.max(0, now - unhealthySinceMs) : 0,
      stale,
      lastEventAt: stored?.lastEventAt ?? null,
      lastEventType: stored?.lastEventType ?? null,
      workers: workerBeatsForCamera(barnId, camera.id).map((row) => ({
        worker: row.workerId,
        lastHeartbeatAt: row.lastSeen,
        lastHeartbeatAgeMs: Math.max(0, now - row.lastSeenMs),
        videoOk: row.videoOk,
        status: row.status,
      })),
      outage: outageFor(barnId, camera.id) ?? outageFor(barnId, "barn"),
    };
  });
  return {
    barnId,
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
