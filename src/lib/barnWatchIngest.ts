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

export const HEARTBEAT_STALE_MS = 3 * 60 * 1000;
export const SNAPSHOT_MAX_BYTES = 256 * 1024;
export const DEVICE_EVENT_TYPES = ["restless", "up_down", "down_long", "no_video", "video_restored"] as const;
export const DEVICE_SEVERITIES = ["info", "warn", "critical"] as const;

export type DeviceEventType = (typeof DEVICE_EVENT_TYPES)[number];
export type DeviceSeverity = (typeof DEVICE_SEVERITIES)[number];

export type CameraHeartbeat = {
  barnId: string;
  cameraId: string;
  lastSeen: string;
  lastSeenMs: number;
  videoOk: boolean;
  lastFrameAgeS: number | null;
  extra: Record<string, unknown>;
};

export type IngestEvent = BarnWatchEvent & {
  severity: DeviceSeverity | "critical" | "warn" | "info" | "high";
  details: unknown;
  snapshot: string | null;
  duplicate?: boolean;
};

const cameraBeats = new Map<string, CameraHeartbeat>();
const deviceBeats = new Map<string, { barnId: string; lastSeenMs: number }>();
const dedupe = new Map<string, IngestEvent>();
const snapshots = new Map<string, Buffer>();
const EVENT_CAP = 2000;

function cameraKey(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

function dedupeKey(barnId: string, cameraId: string, ts: string, type: string) {
  return `${barnId}:${cameraId}:${ts}:${type}`;
}

export function resetBarnWatchIngest() {
  cameraBeats.clear();
  deviceBeats.clear();
  dedupe.clear();
  snapshots.clear();
}

export function cameraHeartbeat(barnId: string, cameraId: string) {
  return cameraBeats.get(cameraKey(barnId, cameraId)) ?? null;
}

export function cameraHeartbeatsForBarn(barnId: string) {
  return [...cameraBeats.values()].filter((row) => row.barnId === barnId);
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

export function ingestEventByDedupe(barnId: string, cameraId: string, ts: string, type: string) {
  return dedupe.get(dedupeKey(barnId, cameraId, ts, type)) ?? null;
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

function extraFields(row: Record<string, unknown>) {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (["type", "camera", "ts", "video_ok", "last_frame_age_s"].includes(key)) continue;
    extra[key] = value;
  }
  return extra;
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
    extra: extraFields(row),
  };
  cameraBeats.set(cameraKey(barnId, row.camera), beat);
  return { ok: true as const, barnId, deviceId: paired?.id ?? null, camera: beat };
}

function decodeSnapshot(value: unknown): { ok: true; jpeg: Buffer | null; url: string | null } | { ok: false; error: string } {
  if (value == null || value === "") return { ok: true, jpeg: null, url: null };
  if (typeof value !== "string") return { ok: false, error: "Snapshot must be a JPEG or a URL." };
  if (value.length > SNAPSHOT_MAX_BYTES * 2) return { ok: false, error: "Snapshot is too large." };
  if (/^https:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.username || parsed.password || value.length > 2000) return { ok: false, error: "Snapshot URL is invalid." };
      return { ok: true, jpeg: null, url: parsed.toString() };
    } catch {
      return { ok: false, error: "Snapshot URL is invalid." };
    }
  }
  const raw = value.includes(",") ? value.slice(value.indexOf(",") + 1) : value;
  let jpeg: Buffer;
  try {
    jpeg = Buffer.from(raw, "base64");
  } catch {
    return { ok: false, error: "Snapshot is not valid base64." };
  }
  if (!jpeg.length || jpeg.length > SNAPSHOT_MAX_BYTES) return { ok: false, error: "Snapshot is too large." };
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return { ok: false, error: "Snapshot must be a JPEG." };
  return { ok: true, jpeg, url: null };
}

export function parseDeviceEvent(body: unknown): { ok: true; event: {
  ts: string;
  camera: string;
  type: DeviceEventType;
  severity: DeviceSeverity;
  details: unknown;
  snapshotJpeg: Buffer | null;
  snapshotUrl: string | null;
} } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Send a camera event." };
  const row = body as Record<string, unknown>;
  if (!isBarnWatchCameraId(row.camera)) return { ok: false, error: "Camera is required." };
  if (typeof row.type !== "string" || !DEVICE_EVENT_TYPES.includes(row.type as DeviceEventType)) {
    return { ok: false, error: "Event type is invalid." };
  }
  const severity = typeof row.severity === "string" ? row.severity : "";
  if (!DEVICE_SEVERITIES.includes(severity as DeviceSeverity)) return { ok: false, error: "Severity is invalid." };
  const snap = decodeSnapshot(row.snapshot);
  if (!snap.ok) return snap;
  return {
    ok: true,
    event: {
      ts: parseTs(row.ts),
      camera: row.camera,
      type: row.type as DeviceEventType,
      severity: severity as DeviceSeverity,
      details: row.details ?? null,
      snapshotJpeg: snap.jpeg,
      snapshotUrl: snap.url,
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
  test?: boolean;
  title?: string;
}) {
  const key = dedupeKey(input.barnId, input.cameraId, input.ts, input.type);
  const existing = dedupe.get(key);
  if (existing) return { event: existing, duplicate: true };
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
    severity: input.severity as IngestEvent["severity"],
    details: input.details ?? null,
    snapshot: input.snapshotJpeg ? `memory:${input.snapshotJpeg.length}` : input.snapshotUrl,
    test: Boolean(input.test),
    resolvedAt: null,
    title: input.title,
  };
  storeBarnWatchEvent(event);
  if (input.snapshotJpeg) snapshots.set(event.id, input.snapshotJpeg);
  dedupe.set(key, event);
  if (dedupe.size > EVENT_CAP) {
    const first = dedupe.keys().next().value;
    if (first) dedupe.delete(first);
  }
  return { event, duplicate: false };
}

export function startsEscalation(type: string, severity: string) {
  return type === "down_long" || type === "foal_watch_offline" || type === "test_alert" || severity === "critical";
}

export function isWarnOnly(severity: string, type: string) {
  return severity === "warn" && type !== "down_long" && type !== "foal_watch_offline";
}
