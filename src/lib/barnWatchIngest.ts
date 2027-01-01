/**
 * Barn Watch device ingest: per-camera heartbeats, typed events, and snapshot caps.
 * Runtime state is in memory until the additive migration is applied. A restart loses it.
 */
import { randomUUID } from "node:crypto";
import {
  barnIdForDeviceKey,
  cameraForBarn,
  isBarnWatchCameraId,
  storeBarnWatchEvent,
  type BarnWatchEvent,
} from "./barnWatch";
import { heartbeat as pairedHeartbeat } from "./barnWatchDevices";
import { applySeverityOverride } from "./barnWatchMonitor";

export const HEARTBEAT_STALE_MS = 3 * 60 * 1000;
export const SNAPSHOT_MAX_BYTES = 512 * 1024;
export const DEVICE_EVENT_TYPES = ["restless", "up_down", "down_long", "no_video", "video_restored"] as const;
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
  extra: Record<string, unknown>;
};

export type IngestEvent = BarnWatchEvent & {
  severity: DeviceSeverity | "critical" | "warning" | "info" | "high";
  details: unknown;
  snapshot: string | null;
  clientEventId?: string | null;
  duplicate?: boolean;
};

const cameraBeats = new Map<string, CameraHeartbeat>();
const deviceBeats = new Map<string, { barnId: string; lastSeenMs: number }>();
const dedupe = new Map<string, IngestEvent>();
const snapshots = new Map<string, Buffer>();
const openNoVideo = new Map<string, string>();
const EVENT_CAP = 2000;
const CLIENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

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
  };
}

export function seenCameraHeartbeats() {
  return [...cameraBeats.values()];
}

export function deviceLastSeenMs(barnId: string) {
  return deviceBeats.get(barnId)?.lastSeenMs ?? 0;
}

export function snapshotForEvent(eventId: string) {
  return snapshots.get(eventId) ?? null;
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
    if (["type", "camera", "ts", "video_ok", "last_frame_age_s"].includes(key)) continue;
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

export function recordDeviceHeartbeat(sent: string, body: unknown) {
  const barnId = barnIdForDeviceKey(sent);
  if (!barnId) return { ok: false as const, status: 401, error: "This barn camera device is not authorized.", code: "barn_watch_device_unauthorized" };
  const paired = pairedHeartbeat(sent, barnId);
  const now = Date.now();
  deviceBeats.set(barnId, { barnId, lastSeenMs: now });
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body as object).length === 0) {
    return {
      ok: true as const,
      barnId,
      deviceId: paired?.id ?? null,
      camera: null as CameraHeartbeat | null,
    };
  }
  const row = body as Record<string, unknown>;
  if (row.type != null && row.type !== "heartbeat") {
    return { ok: false as const, status: 400, error: "Heartbeat type must be heartbeat.", code: "barn_watch_heartbeat_invalid" };
  }
  if (row.camera == null || row.camera === "") {
    return { ok: true as const, barnId, deviceId: paired?.id ?? null, camera: null as CameraHeartbeat | null };
  }
  if (!isBarnWatchCameraId(row.camera) || !cameraForBarn(barnId, row.camera)) {
    return { ok: false as const, status: 404, error: "That camera is not in this barn.", code: "barn_watch_camera_forbidden" };
  }
  const videoOk = row.video_ok !== false;
  const age = row.last_frame_age_s == null || row.last_frame_age_s === "" ? null : Number(row.last_frame_age_s);
  if (age != null && (!Number.isFinite(age) || age < 0 || age > 86_400)) {
    return { ok: false as const, status: 400, error: "last_frame_age_s is invalid.", code: "barn_watch_heartbeat_invalid" };
  }
  const ts = parseTs(row.ts);
  const beat: CameraHeartbeat = {
    barnId,
    cameraId: row.camera,
    lastSeen: ts,
    lastSeenMs: Date.parse(ts) || now,
    videoOk,
    lastFrameAgeS: age,
    fpsSampled: numOrNull(row.fps_sampled),
    cpu: numOrNull(row.cpu),
    mem: numOrNull(row.mem),
    producerOk: typeof row.producer_ok === "boolean" ? row.producer_ok : null,
    producerStatus: typeof row.producer_status === "string" ? row.producer_status.slice(0, 120) : null,
    pendingEvents: numOrNull(row.pending_events),
    uptimeS: numOrNull(row.uptime_s),
    extra: extraFields(row),
  };
  cameraBeats.set(cameraKey(barnId, row.camera), beat);
  return { ok: true as const, barnId, deviceId: paired?.id ?? null, camera: beat };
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
} } | { ok: false; status: number; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, status: 400, error: "Send a camera event." };
  const row = body as Record<string, unknown>;
  if (!isBarnWatchCameraId(row.camera)) return { ok: false, status: 400, error: "Camera is required." };
  if (typeof row.type !== "string" || !DEVICE_EVENT_TYPES.includes(row.type as DeviceEventType)) {
    return { ok: false, status: 400, error: "Event type is invalid." };
  }
  const severity = normalizeSeverity(row.severity);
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
      type: row.type as DeviceEventType,
      severity,
      details: row.details ?? null,
      snapshotJpeg: snap.jpeg,
      snapshotRef: snap.ref,
      clientEventId: clientEventId || null,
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
    confidence: 1,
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
    resolvedAt: null,
    title: input.title,
  };
  const { applyRestlessPolicy, rememberEventSnapshot } = require("./barnWatchFeedback") as typeof import("./barnWatchFeedback");
  applyRestlessPolicy(event);
  storeBarnWatchEvent(event);
  if (input.snapshotJpeg) {
    snapshots.set(event.id, input.snapshotJpeg);
    rememberEventSnapshot(event.id, input.snapshotJpeg, input.barnId, input.cameraId);
  }
  if (input.clientEventId) dedupe.set(clientKey(input.barnId, input.clientEventId), event);
  dedupe.set(fallbackKey(input.barnId, input.cameraId, input.ts, input.type), event);
  if (dedupe.size > EVENT_CAP) {
    const first = dedupe.keys().next().value;
    if (first) dedupe.delete(first);
  }
  return { event, duplicate: false };
}

export function startsEscalation(type: string, severity: string) {
  return type === "foal_watch_offline" || type === "test_alert" || severity === "critical";
}

export function isWarnOnly(severity: string, _type?: string) {
  return severity === "warning" || severity === "warn";
}
