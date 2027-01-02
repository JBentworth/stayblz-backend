/**
 * Barn Watch device ingest: per-camera heartbeats, typed events, and snapshot caps.
 * Runtime state is in memory until the additive migration is applied. A restart loses it.
 */
import { randomUUID } from "node:crypto";
import {
  barnIdForDeviceKey,
  cameraForBarn,
  isBarnWatchCameraId,
  barnWatchEventById,
  barnWatchEvents,
  storeBarnWatchEvent,
  type BarnWatchEvent,
} from "./barnWatch";
import { runAsBarnWatch } from "./dbGate";
import { heartbeat as pairedHeartbeat, hydrateBarnWatchDevices } from "./barnWatchDevices";
import { applySeverityOverride, detailsSayHorseNotVisible, HORSE_NOT_VISIBLE_TITLE, isFoalingAlertType, readEventConfidence } from "./barnWatchMonitor";
import {
  cameraWatchFor,
  cameraWatchRows,
  deviceHeartbeatRows,
  hydrateBarnWatchHeartbeatStore,
  persistCameraWatch,
  persistDeviceHeartbeat,
  persistLastEvent,
  latestDeviceHeartbeatMs,
} from "./barnWatchHeartbeatStore";

export const HEARTBEAT_STALE_MS = 5 * 60 * 1000;
export const CAMERA_UNHEALTHY_MS = 5 * 60 * 1000;
export const OUTAGE_REMINDER_MS = 30 * 60 * 1000;
export const SNAPSHOT_MAX_BYTES = 512 * 1024;
export const DEVICE_EVENT_TYPES = ["restless", "up_down", "down_long", "foaling", "foaling_suspected", "mare_down_prolonged", "horse_not_visible", "no_video", "video_restored", "foal_watch_offline"] as const;
export const DEVICE_EVENT_TYPE_ALIASES = ["foaling", "foaling_suspected", "mare_down_prolonged", "no_horse"] as const;
export const DEVICE_SEVERITIES = ["info", "warning", "critical"] as const;

export type DeviceEventType = (typeof DEVICE_EVENT_TYPES)[number];
export type DeviceSeverity = (typeof DEVICE_SEVERITIES)[number];

export type CameraHeartbeat = {
  barnId: string;
  cameraId: string;
  lastSeen: string;
  lastSeenMs: number;
  videoOk: boolean;
  lastFrameAgeS: number | null;
  fpsSampled: number | null;
  cpu: number | null;
  mem: number | null;
  producerOk: boolean | null;
  producerStatus: string | null;
  pendingEvents: number | null;
  uptimeS: number | null;
  status: string | null;
  unhealthySince: string | null;
  unhealthySinceMs: number | null;
  extra: Record<string, unknown>;
};

export type IngestEvent = BarnWatchEvent & {
  severity: DeviceSeverity | "critical" | "warning" | "info" | "high";
  details: unknown;
  snapshot: string | null;
  clientEventId?: string | null;
  duplicate?: boolean;
  suppressedReason?: BarnWatchEvent["suppressedReason"];
};

const cameraBeats = new Map<string, CameraHeartbeat>();
const deviceBeats = new Map<string, { barnId: string; lastSeenMs: number }>();
const dedupe = new Map<string, IngestEvent>();
const snapshots = new Map<string, Buffer>();
const openNoVideo = new Map<string, string>();
const EVENT_CAP = 2000;
const CLIENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_SNAPSHOT_STORE_MAX = 500;
const DEFAULT_SNAPSHOT_STORE_MAX_BYTES = 16 * 1024 * 1024;

export function barnWatchSnapshotStoreMax() {
  const raw = Number(process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_SNAPSHOT_STORE_MAX;
}

export function barnWatchSnapshotStoreMaxBytes() {
  const raw = Number(process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX_BYTES);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_SNAPSHOT_STORE_MAX_BYTES;
}

export function barnWatchSnapshotStoreBytes() {
  let bytes = 0;
  for (const jpeg of snapshots.values()) bytes += jpeg.length;
  return bytes;
}

export function barnWatchSnapshotStoreSize() {
  return snapshots.size;
}

/** Keep snapshots only for events still in the 500-event list, then cap count and bytes. */
export function pruneBarnWatchSnapshots() {
  const live = new Set(barnWatchEvents().map((event) => event.id));
  for (const eventId of [...snapshots.keys()]) {
    if (!live.has(eventId) || !barnWatchEventById(eventId)) snapshots.delete(eventId);
  }
  const maxCount = barnWatchSnapshotStoreMax();
  const maxBytes = barnWatchSnapshotStoreMaxBytes();
  while (snapshots.size > maxCount || (snapshots.size > 0 && barnWatchSnapshotStoreBytes() > maxBytes)) {
    const oldest = snapshots.keys().next().value;
    if (!oldest) break;
    snapshots.delete(oldest);
  }
}

function rememberEventSnapshot(eventId: string, jpeg: Buffer) {
  snapshots.set(eventId, jpeg);
  pruneBarnWatchSnapshots();
}

function cameraKey(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

function fallbackKey(barnId: string, cameraId: string, ts: string, type: string) {
  return `${barnId}:fallback:${cameraId}:${ts}:${type}`;
}

function clientKey(barnId: string, clientId: string) {
  return `${barnId}:id:${clientId}`;
}

export function resetBarnWatchIngest() {
  cameraBeats.clear();
  deviceBeats.clear();
  dedupe.clear();
  snapshots.clear();
  openNoVideo.clear();
  const { resetBarnWatchHeartbeatStore } = require("./barnWatchHeartbeatStore") as typeof import("./barnWatchHeartbeatStore");
  resetBarnWatchHeartbeatStore();
}

export function rememberHydratedDeviceEvent(event: IngestEvent) {
  if (event.clientEventId) dedupe.set(clientKey(event.barnId, event.clientEventId), event);
  dedupe.set(fallbackKey(event.barnId, event.cameraId, event.at, event.type), event);
  if (event.type === "no_video" && !event.resolvedAt && !event.acknowledgedAt) {
    openNoVideo.set(cameraKey(event.barnId, event.cameraId), event.id);
  }
}

/** Restore ingest dedupe keys from persisted alert events so a restart does not treat a retry as a new event. */
export async function hydrateBarnWatchDeviceDedupe() {
  const { loadRecentBarnWatchEvents } = require("./barnWatchEventStore") as typeof import("./barnWatchEventStore");
  try {
    for (const row of await loadRecentBarnWatchEvents()) {
      rememberHydratedDeviceEvent({
        ...row,
        severity: (row.severity as IngestEvent["severity"]) ?? "warning",
        details: row.details ?? null,
        snapshot: row.snapshotUrl,
        clientEventId: row.clientEventId ?? null,
      });
    }
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: string }).code ?? "") : "";
    console.error("[barn-watch] device event dedupe restore failed; accepting the event and deduping in memory", {
      code: code || "unknown",
      error: error instanceof Error ? error.message : "dedupe_restore_failed",
    });
  }
}

export async function hydrateBarnWatchIngest() {
  return runAsBarnWatch(() => hydrateBarnWatchIngestInner());
}

async function hydrateBarnWatchIngestInner() {
  await hydrateBarnWatchHeartbeatStore();
  for (const row of cameraWatchRows()) {
    cameraBeats.set(cameraKey(row.barnId, row.cameraId), {
      barnId: row.barnId,
      cameraId: row.cameraId,
      lastSeen: row.lastSeen,
      lastSeenMs: row.lastSeenMs,
      videoOk: row.videoOk,
      lastFrameAgeS: row.lastFrameAgeS,
      fpsSampled: null,
      cpu: null,
      mem: null,
      producerOk: null,
      producerStatus: null,
      pendingEvents: null,
      uptimeS: null,
      status: row.status,
      unhealthySince: row.unhealthySince,
      unhealthySinceMs: row.unhealthySinceMs,
      extra: row.extra,
    });
  }
  for (const row of deviceHeartbeatRows()) {
    const current = deviceBeats.get(row.barnId);
    if (!current || row.lastSeenMs > current.lastSeenMs) {
      deviceBeats.set(row.barnId, { barnId: row.barnId, lastSeenMs: row.lastSeenMs });
    }
  }
  pruneBarnWatchSnapshots();
}

export function cameraHeartbeat(barnId: string, cameraId: string) {
  return cameraBeats.get(cameraKey(barnId, cameraId)) ?? null;
}

export function cameraHeartbeatsForBarn(barnId: string) {
  return [...cameraBeats.values()].filter((row) => row.barnId === barnId);
}

export function publicCameraHeartbeat(beat: CameraHeartbeat) {
  return {
    cameraId: beat.cameraId,
    lastSeen: beat.lastSeen,
    videoOk: beat.videoOk,
    lastFrameAgeS: beat.lastFrameAgeS,
    fpsSampled: beat.fpsSampled,
    cpu: beat.cpu,
    mem: beat.mem,
    producerOk: beat.producerOk,
    producerStatus: beat.producerStatus,
    pendingEvents: beat.pendingEvents,
    uptimeS: beat.uptimeS,
    status: beat.status,
    unhealthySince: beat.unhealthySince,
  };
}

export function seenCameraHeartbeats() {
  return [...cameraBeats.values()];
}

export function deviceLastSeenMs(barnId: string) {
  return deviceBeats.get(barnId)?.lastSeenMs || latestDeviceHeartbeatMs(barnId) || 0;
}

export function snapshotForEvent(eventId: string) {
  pruneBarnWatchSnapshots();
  return snapshots.get(eventId) ?? null;
}

export function forgetBarnWatchIngestSnapshots() {
  snapshots.clear();
}

export function rememberNoVideo(barnId: string, cameraId: string, eventId: string) {
  openNoVideo.set(cameraKey(barnId, cameraId), eventId);
}

export function openNoVideoEventId(barnId: string, cameraId: string) {
  return openNoVideo.get(cameraKey(barnId, cameraId)) ?? null;
}

export function clearNoVideo(barnId: string, cameraId: string) {
  const id = openNoVideo.get(cameraKey(barnId, cameraId)) ?? null;
  openNoVideo.delete(cameraKey(barnId, cameraId));
  return id;
}

function parseTs(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim() && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function numOrNull(value: unknown) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function extraFields(row: Record<string, unknown>) {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (["type", "camera", "id", "ts", "video_ok", "last_frame_age_s", "status", "cameras"].includes(key)) continue;
    extra[key] = value;
  }
  return extra;
}

export function normalizeSeverity(value: unknown): DeviceSeverity | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  if (raw === "warn" || raw === "warning") return "warning";
  if (raw === "info" || raw === "critical") return raw;
  return null;
}

const UNHEALTHY_STATUS = new Set(["no_video", "unhealthy", "down", "offline", "error", "lost"]);

export function cameraStatusUnhealthy(videoOk: boolean, status: string | null, producerOk: boolean | null) {
  if (!videoOk) return true;
  if (producerOk === false) return true;
  if (status && UNHEALTHY_STATUS.has(status.trim().toLowerCase())) return true;
  return false;
}

function cameraIdFrom(row: Record<string, unknown>) {
  if (typeof row.camera === "string" && row.camera.trim()) return row.camera.trim();
  if (typeof row.id === "string" && row.id.trim()) return row.id.trim();
  if (typeof row.cameraId === "string" && row.cameraId.trim()) return row.cameraId.trim();
  return "";
}

function listedCameras(body: Record<string, unknown>): Record<string, unknown>[] {
  const raw = body.cameras;
  if (Array.isArray(raw)) return raw.filter((item) => item && typeof item === "object" && !Array.isArray(item)) as Record<string, unknown>[];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return Object.entries(raw as Record<string, unknown>).map(([id, value]) => {
      if (value && typeof value === "object" && !Array.isArray(value)) return { id, ...(value as Record<string, unknown>) };
      return { id, video_ok: value !== false && value !== "no_video" && value !== "unhealthy" };
    });
  }
  return [];
}

function buildCameraBeat(barnId: string, cameraId: string, row: Record<string, unknown>, now: number) {
  const status = typeof row.status === "string" ? row.status.trim().slice(0, 40) : null;
  const producerOk = typeof row.producer_ok === "boolean" ? row.producer_ok : null;
  const videoOk = row.video_ok !== false && !cameraStatusUnhealthy(true, status, producerOk);
  const age = row.last_frame_age_s == null || row.last_frame_age_s === "" ? null : Number(row.last_frame_age_s);
  if (age != null && (!Number.isFinite(age) || age < 0 || age > 86_400)) {
    return { ok: false as const, status: 400, error: "last_frame_age_s is invalid.", code: "barn_watch_heartbeat_invalid" };
  }
  const ts = parseTs(row.ts);
  const lastSeenMs = Date.parse(ts) || now;
  const previous = cameraBeats.get(cameraKey(barnId, cameraId)) ?? cameraWatchFor(barnId, cameraId);
  const unhealthy = cameraStatusUnhealthy(videoOk, status, producerOk);
  const unhealthySinceMs = unhealthy
    ? (previous?.unhealthySinceMs ?? lastSeenMs)
    : null;
  const beat: CameraHeartbeat = {
    barnId,
    cameraId,
    lastSeen: ts,
    lastSeenMs,
    videoOk,
    lastFrameAgeS: age,
    fpsSampled: numOrNull(row.fps_sampled),
    cpu: numOrNull(row.cpu),
    mem: numOrNull(row.mem),
    producerOk,
    producerStatus: typeof row.producer_status === "string" ? row.producer_status.slice(0, 120) : null,
    pendingEvents: numOrNull(row.pending_events),
    uptimeS: numOrNull(row.uptime_s),
    status,
    unhealthySince: unhealthySinceMs ? new Date(unhealthySinceMs).toISOString() : null,
    unhealthySinceMs,
    extra: extraFields(row),
  };
  return { ok: true as const, beat };
}

async function saveCameraBeat(beat: CameraHeartbeat) {
  cameraBeats.set(cameraKey(beat.barnId, beat.cameraId), beat);
  const previous = cameraWatchFor(beat.barnId, beat.cameraId);
  await persistCameraWatch({
    barnId: beat.barnId,
    cameraId: beat.cameraId,
    lastSeen: beat.lastSeen,
    lastSeenMs: beat.lastSeenMs,
    videoOk: beat.videoOk,
    status: beat.status,
    unhealthySince: beat.unhealthySince,
    unhealthySinceMs: beat.unhealthySinceMs,
    lastFrameAgeS: beat.lastFrameAgeS,
    lastEventAt: previous?.lastEventAt ?? null,
    lastEventType: previous?.lastEventType ?? null,
    extra: beat.extra,
  });
}

export async function recordDeviceHeartbeat(sent: string, body: unknown) {
  return runAsBarnWatch(() => recordDeviceHeartbeatInner(sent, body));
}

async function recordDeviceHeartbeatInner(sent: string, body: unknown) {
  await hydrateBarnWatchDevices();
  const barnId = barnIdForDeviceKey(sent);
  if (!barnId) return { ok: false as const, status: 401, error: "This barn camera device is not authorized.", code: "barn_watch_device_unauthorized" };
  const paired = await pairedHeartbeat(sent, barnId);
  const now = Date.now();
  const deviceId = paired?.id ?? "env";
  deviceBeats.set(barnId, { barnId, lastSeenMs: now });
  await persistDeviceHeartbeat({
    barnId,
    deviceId,
    lastSeen: new Date(now).toISOString(),
    lastSeenMs: now,
    extra: body && typeof body === "object" && !Array.isArray(body) ? extraFields(body as Record<string, unknown>) : {},
  });
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body as object).length === 0) {
    return {
      ok: true as const,
      barnId,
      deviceId: paired?.id ?? null,
      camera: null as CameraHeartbeat | null,
      cameras: [] as CameraHeartbeat[],
    };
  }
  const row = body as Record<string, unknown>;
  if (row.type != null && row.type !== "heartbeat") {
    return { ok: false as const, status: 400, error: "Heartbeat type must be heartbeat.", code: "barn_watch_heartbeat_invalid" };
  }
  const multi = listedCameras(row);
  if (multi.length) {
    const cameras: CameraHeartbeat[] = [];
    for (const item of multi) {
      const cameraId = cameraIdFrom(item);
      if (!isBarnWatchCameraId(cameraId) || !cameraForBarn(barnId, cameraId)) {
        return { ok: false as const, status: 404, error: "That camera is not in this barn.", code: "barn_watch_camera_forbidden" };
      }
      const built = buildCameraBeat(barnId, cameraId, { ...item, ts: item.ts ?? row.ts }, now);
      if (!built.ok) return built;
      await saveCameraBeat(built.beat);
      cameras.push(built.beat);
    }
    return { ok: true as const, barnId, deviceId: paired?.id ?? null, camera: cameras[0] ?? null, cameras };
  }
  if (row.camera == null || row.camera === "") {
    return { ok: true as const, barnId, deviceId: paired?.id ?? null, camera: null as CameraHeartbeat | null, cameras: [] as CameraHeartbeat[] };
  }
  if (!isBarnWatchCameraId(row.camera) || !cameraForBarn(barnId, row.camera)) {
    return { ok: false as const, status: 404, error: "That camera is not in this barn.", code: "barn_watch_camera_forbidden" };
  }
  const built = buildCameraBeat(barnId, row.camera, row, now);
  if (!built.ok) return built;
  await saveCameraBeat(built.beat);
  return { ok: true as const, barnId, deviceId: paired?.id ?? null, camera: built.beat, cameras: [built.beat] };
}

export async function noteBarnWatchEventDelivered(barnId: string, cameraId: string, type: string, at = new Date().toISOString()) {
  return runAsBarnWatch(() => noteBarnWatchEventDeliveredInner(barnId, cameraId, type, at));
}

async function noteBarnWatchEventDeliveredInner(barnId: string, cameraId: string, type: string, at = new Date().toISOString()) {
  const previous = cameraWatchFor(barnId, cameraId);
  if (previous) {
    await persistCameraWatch({ ...previous, lastEventAt: at, lastEventType: type });
  }
  await persistLastEvent({
    barnId,
    cameraId,
    eventType: type,
    deliveredAt: at,
    deliveredAtMs: Date.parse(at) || Date.now(),
  });
}

function decodeSnapshot(value: unknown): { ok: true; jpeg: Buffer | null; ref: string | null } | { ok: false; status: number; error: string } {
  if (value == null || value === "") return { ok: true, jpeg: null, ref: null };
  if (typeof value !== "string") return { ok: false, status: 400, error: "Snapshot must be a JPEG or a path." };
  const dataUrl = /^data:image\/jpe?g;base64,/i.test(value);
  const rawCandidate = dataUrl || (/^[A-Za-z0-9+/]+=*$/.test(value.slice(0, 80)) && value.length >= 16 && !/^https?:\/\//i.test(value));
  if (rawCandidate) {
    if (value.length > SNAPSHOT_MAX_BYTES * 2 + 128) return { ok: false, status: 413, error: "Snapshot is too large." };
    const raw = dataUrl ? value.slice(value.indexOf(",") + 1) : value;
    const jpeg = Buffer.from(raw, "base64");
    if (jpeg.length > SNAPSHOT_MAX_BYTES) return { ok: false, status: 413, error: "Snapshot is too large." };
    if (jpeg.length >= 2 && jpeg[0] === 0xff && jpeg[1] === 0xd8) return { ok: true, jpeg, ref: null };
    if (dataUrl) return { ok: false, status: 400, error: "Snapshot must be a JPEG." };
  }
  if (value.length > 2000) return { ok: false, status: 400, error: "Snapshot reference is too long." };
  return { ok: true, jpeg: null, ref: value };
}

export function parseDeviceEvent(body: unknown, idempotencyKey?: string): { ok: true; event: {
  ts: string;
  camera: string;
  type: DeviceEventType;
  severity: DeviceSeverity;
  details: unknown;
  snapshotJpeg: Buffer | null;
  snapshotRef: string | null;
  clientEventId: string | null;
  confidence: number | null;
} } | { ok: false; status: number; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, status: 400, error: "Send a camera event." };
  const row = body as Record<string, unknown>;
  if (!isBarnWatchCameraId(row.camera)) return { ok: false, status: 400, error: "Camera is required." };
  const rawType = typeof row.type === "string" ? row.type : "";
  let mappedType = rawType === "no_horse" ? "horse_not_visible" : rawType;
  if (!DEVICE_EVENT_TYPES.includes(mappedType as DeviceEventType)) {
    return { ok: false, status: 400, error: "Event type is invalid." };
  }
  const requestedSeverity = normalizeSeverity(row.severity);
  const criticalEvent = requestedSeverity === "critical" || isFoalingAlertType(mappedType);
  if (!criticalEvent && (mappedType === "down_long" || mappedType === "up_down") && detailsSayHorseNotVisible(row.details)) {
    mappedType = "horse_not_visible";
  }
  const severity = mappedType === "horse_not_visible"
    ? "info"
    : isFoalingAlertType(mappedType)
      ? "critical"
      : requestedSeverity;
  if (!severity) return { ok: false, status: 400, error: "Severity is invalid." };
  const bodyId = typeof row.id === "string" ? row.id.trim() : "";
  const headerId = (idempotencyKey ?? "").trim();
  if (bodyId && headerId && bodyId !== headerId) {
    return { ok: false, status: 400, error: "Event id must match Idempotency-Key." };
  }
  const clientEventId = bodyId || headerId || "";
  if (clientEventId && !CLIENT_ID.test(clientEventId)) {
    return { ok: false, status: 400, error: "Event id is invalid." };
  }
  const snap = decodeSnapshot(row.snapshot);
  if (!snap.ok) return snap;
  return {
    ok: true,
    event: {
      ts: parseTs(row.ts),
      camera: row.camera,
      type: mappedType as DeviceEventType,
      severity,
      details: row.details ?? null,
      snapshotJpeg: snap.jpeg,
      snapshotRef: snap.ref,
      clientEventId: clientEventId || null,
      confidence: readEventConfidence(row),
    },
  };
}

export function parseDeviceEventBatch(body: unknown) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object" && Array.isArray((body as { events?: unknown }).events)) {
    return (body as { events: unknown[] }).events;
  }
  return [body];
}

export function storeDeviceEvent(input: {
  barnId: string;
  cameraId: string;
  ts: string;
  type: string;
  severity: string;
  details: unknown;
  snapshotJpeg: Buffer | null;
  snapshotUrl: string | null;
  clientEventId?: string | null;
  test?: boolean;
  title?: string;
  watchModeSuppressed?: boolean;
  confidence?: number | null;
  suppressedReason?: BarnWatchEvent["suppressedReason"];
}) {
  if (input.clientEventId) {
    const existing = dedupe.get(clientKey(input.barnId, input.clientEventId));
    if (existing) return { event: existing, duplicate: true };
  } else {
    const existing = dedupe.get(fallbackKey(input.barnId, input.cameraId, input.ts, input.type));
    if (existing) return { event: existing, duplicate: true };
  }
  const severity = applySeverityOverride(input.barnId, input.cameraId, input.type, input.severity);
  const event: IngestEvent = {
    id: randomUUID(),
    barnId: input.barnId,
    cameraId: input.cameraId,
    type: input.type,
    confidence: input.confidence === undefined ? null : input.confidence,
    snapshotUrl: input.snapshotUrl,
    at: input.ts,
    receivedAt: new Date().toISOString(),
    acknowledgedBy: null,
    acknowledgedAt: null,
    severity: severity as IngestEvent["severity"],
    details: input.details ?? null,
    snapshot: input.snapshotJpeg ? `memory:${input.snapshotJpeg.length}` : input.snapshotUrl,
    clientEventId: input.clientEventId ?? null,
    test: Boolean(input.test),
    resolvedAt: input.watchModeSuppressed ? new Date().toISOString() : null,
    title: input.type === "horse_not_visible" ? (input.title || HORSE_NOT_VISIBLE_TITLE) : input.title,
    suppressedReason: input.watchModeSuppressed ? "watch_mode" : (input.suppressedReason ?? null),
  };
  if (input.watchModeSuppressed) {
    event.acknowledgedAt = event.resolvedAt ?? new Date().toISOString();
  }
  storeBarnWatchEvent(event);
  if (input.snapshotJpeg) rememberEventSnapshot(event.id, input.snapshotJpeg);
  else pruneBarnWatchSnapshots();
  if (input.clientEventId) dedupe.set(clientKey(input.barnId, input.clientEventId), event);
  dedupe.set(fallbackKey(input.barnId, input.cameraId, input.ts, input.type), event);
  if (dedupe.size > EVENT_CAP) {
    const first = dedupe.keys().next().value;
    if (first) dedupe.delete(first);
  }
  void noteBarnWatchEventDelivered(input.barnId, input.cameraId, input.type, event.receivedAt);
  return { event, duplicate: false };
}

export function startsEscalation(type: string, severity: string) {
  if (type === "horse_not_visible" || type === "no_horse") return false;
  return type === "foal_watch_offline" || type === "test_alert" || type === "foaling" || type === "foaling_suspected" || type === "mare_down_prolonged" || severity === "critical";
}

export function horseNotVisiblePushDue(barnId: string, cameraId: string, eventId: string, at: string) {
  const atMs = Date.parse(at) || Date.now();
  return !barnWatchEvents().some((event) => {
    if (event.id === eventId || event.barnId !== barnId || event.cameraId !== cameraId) return false;
    if (event.type !== "horse_not_visible" || event.suppressedReason) return false;
    const other = Date.parse(event.at) || 0;
    return other > 0 && other <= atMs && atMs - other < 30 * 60 * 1000;
  });
}

export function isWarnOnly(severity: string, _type?: string) {
  return severity === "warning" || severity === "warn";
}
