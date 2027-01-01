/**
 * Per-camera Barn Watch monitoring, schedule/zone gating, and training feedback.
 * Memory is the live cache. Saved rows load from Postgres on startup and on read.
 */
import { randomUUID } from "node:crypto";
import { barnWatchAudience, camerasForBarn } from "./barnWatch";
import {
  forgetBarnWatchSettingsMemory,
  loadMonitoringRows,
  insertMonitoringDefault,
  persistMonitoringRow,
  resetBarnWatchSettingsStore,
  writeSettingsAudit,
} from "./barnWatchSettingsStore";

export const MONITOR_MODES = ["watch", "foaling", "security", "vet_alert"] as const;
export type MonitorMode = (typeof MONITOR_MODES)[number];
export type Sensitivity = "low" | "med" | "high";
export type FeedbackLabel = "real" | "false_alarm" | "missed";

export const MODE_EVENT_TYPES: Record<MonitorMode, string[]> = {
  watch: [],
  foaling: ["foaling", "foaling_suspected", "mare_down_prolonged", "restless"],
  security: ["person", "vehicle", "gate_open", "horse_loose"],
  vet_alert: ["horse_down", "cast", "rolling_thrashing", "no_motion", "iv_tamper"],
};

const SENSITIVITY_THRESHOLD: Record<Sensitivity, number> = { low: 0.8, med: 0.65, high: 0.5 };
const THRESHOLD_STEP = 0.05;
const THRESHOLD_MIN = 0.3;
const THRESHOLD_MAX = 0.95;
export const CLIP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const CLIP_MAX_BYTES = 8 * 1024 * 1024;

export type MonitorZone = { include: boolean; points: { x: number; y: number }[] };
export type MonitorWindow = { weekday: number; start: string; end: string };
export type CameraMonitoring = {
  mode: MonitorMode;
  sensitivity: Sensitivity;
  threshold: number;
  timezone: string;
  schedule: "always" | { windows: MonitorWindow[] };
  zones: MonitorZone[];
  recipients: string[] | null;
  watchdogEnabled: boolean;
  severityOverrides: Record<string, "info" | "warning" | "critical">;
};

const SEVERITY_RANK = { info: 0, warning: 1, warn: 1, critical: 2 } as const;
const FOALINGSTALL1_CAPS = { up_down: "warning" } as const;

export type TrainingClip = {
  id: string;
  barnId: string;
  cameraId: string;
  eventId: string | null;
  contentType: string;
  body: Buffer;
  label: FeedbackLabel | null;
  note: string | null;
  createdAt: string;
};

const monitoring = new Map<string, CameraMonitoring>();
const lastKnown = new Map<string, CameraMonitoring>();
const clips = new Map<string, TrainingClip>();
let hydrated = false;
let hydrateWait: Promise<void> | null = null;
let hydrateRetryAt = 0;
let hydrateBackoffMs = process.env.NODE_ENV === "test" ? 40 : 1000;
let hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null;
const HYDRATE_BACKOFF_MAX_MS = process.env.NODE_ENV === "test" ? 200 : 30_000;

export const WATCH_MODE_SUPPRESSED_TYPES = new Set([
  "restless",
  "up_down",
  "down_long",
  "no_video",
  "foal_watch_offline",
  "offline",
  "camera_offline",
]);

function key(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

export function resetBarnWatchMonitor() {
  monitoring.clear();
  lastKnown.clear();
  clips.clear();
  hydrated = false;
  hydrateWait = null;
  hydrateRetryAt = 0;
  hydrateBackoffMs = process.env.NODE_ENV === "test" ? 40 : 1000;
  if (hydrateRetryTimer) {
    clearTimeout(hydrateRetryTimer);
    hydrateRetryTimer = null;
  }
  resetBarnWatchSettingsStore();
}

export function forgetBarnWatchMonitorMemory() {
  monitoring.clear();
  lastKnown.clear();
  clips.clear();
  hydrated = false;
  hydrateWait = null;
  hydrateRetryAt = 0;
  hydrateBackoffMs = process.env.NODE_ENV === "test" ? 40 : 1000;
  if (hydrateRetryTimer) {
    clearTimeout(hydrateRetryTimer);
    hydrateRetryTimer = null;
  }
  forgetBarnWatchSettingsMemory();
}

function rememberKnown(barnId: string, cameraId: string, next: CameraMonitoring) {
  lastKnown.set(key(barnId, cameraId), next);
}

function knownMonitoring(barnId: string, cameraId: string) {
  return monitoring.get(key(barnId, cameraId)) ?? lastKnown.get(key(barnId, cameraId)) ?? null;
}

export function defaultMonitoring(cameraId?: string, _cameraName?: string, mode?: MonitorMode): CameraMonitoring {
  const resolved = mode ?? "watch";
  // Missing rows always seed watch. Camera id, name, and env mode are not used.
  return {
    mode: resolved,
    sensitivity: "med",
    threshold: SENSITIVITY_THRESHOLD.med,
    timezone: "America/Denver",
    schedule: "always",
    zones: [],
    recipients: null,
    watchdogEnabled: resolved === "foaling",
    severityOverrides: cameraId === "foalingstall1" ? { ...FOALINGSTALL1_CAPS } : {},
  };
}

function defaultMonitoringForCamera(_barnId: string, cameraId: string): CameraMonitoring {
  return defaultMonitoring(cameraId);
}

export function watchdogOn(barnId: string, cameraId: string) {
  const stored = knownMonitoring(barnId, cameraId);
  if (!hydrated) {
    if (stored) return stored.mode === "foaling";
    console.error("[barn-watch] camera mode unknown after monitoring read failure; foal-watch stays off unless last known mode was foaling", barnId, cameraId);
    return false;
  }
  return getMonitoring(barnId, cameraId).mode === "foaling";
}

export function cameraAutomaticAlertsAllowed(barnId: string, cameraId: string) {
  const stored = knownMonitoring(barnId, cameraId);
  if (!hydrated) {
    if (stored) return stored.mode === "foaling";
    console.error("[barn-watch] camera mode unknown after monitoring read failure; automatic alerts stay off unless last known mode was foaling", barnId, cameraId);
    return false;
  }
  return getMonitoring(barnId, cameraId).mode !== "watch";
}

export function watchModeSuppressesCameraEvent(barnId: string, cameraId: string, type: string) {
  if (!WATCH_MODE_SUPPRESSED_TYPES.has(type)) return false;
  return !cameraAutomaticAlertsAllowed(barnId, cameraId);
}

export function isBarnWideWatchEvent(event: { cameraId?: string; title?: string; details?: unknown; test?: boolean }) {
  if (event.test) return true;
  if (event.cameraId === "barn") return true;
  if (typeof event.title === "string" && /watching the barn/i.test(event.title)) return true;
  if (event.details && typeof event.details === "object" && !Array.isArray(event.details)) {
    return (event.details as { scope?: unknown }).scope === "barn";
  }
  return false;
}

function withoutStall1DownLongCap(
  cameraId: string,
  overrides: Record<string, "info" | "warning" | "critical"> | undefined,
) {
  const next = { ...(overrides ?? {}) };
  if (cameraId === "foalingstall1") delete next.down_long;
  return next;
}

export function getMonitoring(barnId: string, cameraId: string): CameraMonitoring {
  const stored = knownMonitoring(barnId, cameraId);
  if (stored) {
    const severityOverrides = withoutStall1DownLongCap(cameraId, stored.severityOverrides);
    if (cameraId === "foalingstall1" && !Object.keys(severityOverrides).length) {
      return { ...stored, severityOverrides: { ...FOALINGSTALL1_CAPS } };
    }
    return { ...stored, severityOverrides };
  }
  return defaultMonitoringForCamera(barnId, cameraId);
}

export function applySeverityOverride(barnId: string, cameraId: string, type: string, severity: string) {
  const normalized = severity === "warn" ? "warning" : severity;
  const cap = getMonitoring(barnId, cameraId).severityOverrides?.[type];
  if (!cap) return normalized;
  const currentRank = SEVERITY_RANK[normalized as keyof typeof SEVERITY_RANK] ?? 0;
  const capRank = SEVERITY_RANK[cap];
  return currentRank > capRank ? cap : normalized;
}

function asPoint(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const row = value as { x?: unknown; y?: unknown };
  const x = Number(row.x);
  const y = Number(row.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}

export function parseMonitoring(body: unknown, current = defaultMonitoring()): CameraMonitoring | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const row = body as Record<string, unknown>;
  const mode = row.mode === undefined ? current.mode : MONITOR_MODES.includes(row.mode as MonitorMode) ? (row.mode as MonitorMode) : null;
  const sensitivity = row.sensitivity === undefined ? current.sensitivity : ["low", "med", "high"].includes(String(row.sensitivity)) ? (row.sensitivity as Sensitivity) : null;
  if (!mode || !sensitivity) return null;
  let schedule = current.schedule;
  if (row.schedule !== undefined) {
    if (row.schedule === "always") schedule = "always";
    else if (row.schedule && typeof row.schedule === "object" && Array.isArray((row.schedule as { windows?: unknown }).windows)) {
      const windows: MonitorWindow[] = [];
      for (const item of (row.schedule as { windows: unknown[] }).windows) {
        if (!item || typeof item !== "object") return null;
        const window = item as Record<string, unknown>;
        const weekday = Number(window.weekday);
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return null;
        if (typeof window.start !== "string" || typeof window.end !== "string") return null;
        if (!/^\d{2}:\d{2}$/.test(window.start) || !/^\d{2}:\d{2}$/.test(window.end)) return null;
        windows.push({ weekday, start: window.start, end: window.end });
      }
      schedule = { windows };
    } else return null;
  }
  let zones = current.zones;
  if (row.zones !== undefined) {
    if (!Array.isArray(row.zones)) return null;
    zones = [];
    for (const item of row.zones) {
      if (!item || typeof item !== "object") return null;
      const zone = item as { include?: unknown; points?: unknown };
      if (!Array.isArray(zone.points) || zone.points.length < 3) return null;
      const points = zone.points.map(asPoint);
      if (points.some((point) => !point)) return null;
      zones.push({ include: zone.include !== false, points: points as { x: number; y: number }[] });
    }
  }
  let recipients = current.recipients;
  if (row.recipients !== undefined) {
    if (row.recipients === null) recipients = null;
    else if (Array.isArray(row.recipients) && row.recipients.every((id) => typeof id === "string")) recipients = row.recipients as string[];
    else return null;
  }
  const timezone = typeof row.timezone === "string" && row.timezone.trim() ? row.timezone.trim().slice(0, 64) : current.timezone;
  let threshold = row.sensitivity !== undefined && row.threshold === undefined ? SENSITIVITY_THRESHOLD[sensitivity] : current.threshold;
  if (row.threshold !== undefined) {
    const nextThreshold = Number(row.threshold);
    if (!Number.isFinite(nextThreshold) || nextThreshold < THRESHOLD_MIN || nextThreshold > THRESHOLD_MAX) return null;
    threshold = nextThreshold;
  }
  let watchdogEnabled = current.watchdogEnabled || mode === "foaling";
  if (row.watchdogEnabled !== undefined) {
    if (typeof row.watchdogEnabled !== "boolean") return null;
    watchdogEnabled = row.watchdogEnabled;
  } else if (row.mode !== undefined) {
    watchdogEnabled = mode === "foaling";
  }
  if (mode === "watch") watchdogEnabled = false;
  if (mode === "foaling" && row.watchdogEnabled === undefined) watchdogEnabled = true;
  let severityOverrides = { ...(current.severityOverrides ?? {}) };
  if (row.severityOverrides !== undefined) {
    if (!row.severityOverrides || typeof row.severityOverrides !== "object" || Array.isArray(row.severityOverrides)) return null;
    severityOverrides = {};
    for (const [type, value] of Object.entries(row.severityOverrides as Record<string, unknown>)) {
      const normalized = value === "warn" ? "warning" : value;
      if (normalized !== "info" && normalized !== "warning" && normalized !== "critical") return null;
      severityOverrides[type] = normalized;
    }
  }
  return { mode, sensitivity, threshold, timezone, schedule, zones, recipients, watchdogEnabled, severityOverrides };
}

function monitoringForSave(cameraId: string, next: CameraMonitoring): CameraMonitoring {
  return { ...next, severityOverrides: withoutStall1DownLongCap(cameraId, next.severityOverrides) };
}

export function setMonitoring(barnId: string, cameraId: string, next: CameraMonitoring) {
  monitoring.set(key(barnId, cameraId), next);
  rememberKnown(barnId, cameraId, next);
  return next;
}

function monitoringFromRow(row: Record<string, unknown>, cameraId: string): CameraMonitoring | null {
  const schedule = row.schedule === "always" || row.schedule == null ? "always" : row.schedule;
  const parsed = parseMonitoring({
    mode: row.mode,
    sensitivity: row.sensitivity,
    threshold: row.threshold == null ? undefined : Number(row.threshold),
    timezone: row.timezone,
    schedule,
    zones: Array.isArray(row.zones) ? row.zones : [],
    recipients: row.recipients === undefined ? null : row.recipients,
    watchdogEnabled: typeof row.watchdog_enabled === "boolean" ? row.watchdog_enabled : undefined,
    severityOverrides: row.severity_overrides && typeof row.severity_overrides === "object" ? row.severity_overrides : undefined,
  }, defaultMonitoring(cameraId));
  return parsed;
}

function configuredBarnIds() {
  const ids = new Set<string>();
  try {
    const parsed = JSON.parse(process.env.BARN_CAMERAS_JSON || "{}") as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const barnId of Object.keys(parsed)) ids.add(barnId);
    }
  } catch {
    // Ignore a bad camera list. Saved rows still load.
  }
  const { addedCamerasForBarn } = require("./barnWatchDevices") as typeof import("./barnWatchDevices");
  for (const barnId of ids) {
    for (const camera of addedCamerasForBarn(barnId)) ids.add(camera.barnId);
  }
  return [...ids];
}

async function persistMissingCameraDefaults() {
  for (const barnId of configuredBarnIds()) {
    for (const camera of camerasForBarn(barnId)) {
      if (monitoring.has(key(barnId, camera.id))) continue;
      const next = monitoringForSave(camera.id, {
        ...defaultMonitoring(camera.id),
        mode: "watch",
        watchdogEnabled: false,
      });
      const saved = await insertMonitoringDefault(barnId, camera.id, next);
      if (saved.row && !saved.inserted) {
        const parsed = monitoringFromRow(saved.row, camera.id);
        if (parsed) {
          const saved = monitoringForSave(camera.id, parsed);
          monitoring.set(key(barnId, camera.id), saved);
          rememberKnown(barnId, camera.id, saved);
        }
        continue;
      }
      monitoring.set(key(barnId, camera.id), next);
      rememberKnown(barnId, camera.id, next);
      if (!saved.inserted) continue;
      await writeSettingsAudit({
        barnId,
        cameraId: camera.id,
        actorUserId: null,
        source: "default",
        oldValue: null,
        newValue: next,
      });
    }
  }
}

export function barnWatchMonitorLoaded() {
  return hydrated;
}

export function markBarnWatchMonitorUnhydratedForTest() {
  if (process.env.NODE_ENV !== "test") return;
  monitoring.clear();
  hydrated = false;
  hydrateWait = null;
}

function restoreLastKnownModes() {
  for (const [storedKey, value] of lastKnown) {
    if (!monitoring.has(storedKey)) monitoring.set(storedKey, value);
  }
}

function scheduleHydrateRetry() {
  if (hydrateRetryTimer || hydrated) return;
  const wait = Math.max(0, hydrateRetryAt - Date.now());
  hydrateRetryTimer = setTimeout(() => {
    hydrateRetryTimer = null;
    void hydrateBarnWatchMonitor();
  }, wait);
  if (typeof hydrateRetryTimer.unref === "function") hydrateRetryTimer.unref();
}

export async function hydrateBarnWatchMonitor() {
  if (hydrated) return;
  if (hydrateWait) {
    await hydrateWait;
    return;
  }
  if (Date.now() < hydrateRetryAt) {
    restoreLastKnownModes();
    scheduleHydrateRetry();
    return;
  }
  hydrateWait = (async () => {
    try {
      const rows = await loadMonitoringRows();
      for (const row of rows) {
        const barnId = String(row.stable_id ?? "");
        const cameraId = String(row.camera_id ?? "");
        if (!barnId || !cameraId) continue;
        const parsed = monitoringFromRow(row, cameraId);
        if (parsed) {
          const saved = monitoringForSave(cameraId, parsed);
          monitoring.set(key(barnId, cameraId), saved);
          rememberKnown(barnId, cameraId, saved);
        }
      }
      await persistMissingCameraDefaults();
      hydrated = true;
      hydrateRetryAt = 0;
      hydrateBackoffMs = process.env.NODE_ENV === "test" ? 40 : 1000;
    } catch (error) {
      restoreLastKnownModes();
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "read_failed") : "read_failed";
      console.error(
        "[barn-watch] monitoring load failed; last known modes were kept and seeding was skipped",
        code,
        error instanceof Error ? error.message : error,
      );
      hydrateRetryAt = Date.now() + hydrateBackoffMs;
      hydrateBackoffMs = Math.min(HYDRATE_BACKOFF_MAX_MS, hydrateBackoffMs * 2);
      scheduleHydrateRetry();
    }
  })();
  try {
    await hydrateWait;
  } finally {
    hydrateWait = null;
  }
}

export async function saveMonitoring(
  barnId: string,
  cameraId: string,
  next: CameraMonitoring,
  audit?: { actorUserId: string | null; source: string },
) {
  await hydrateBarnWatchMonitor();
  if (!hydrated) return null;
  const previous = monitoring.has(key(barnId, cameraId)) ? getMonitoring(barnId, cameraId) : null;
  const saved = monitoringForSave(cameraId, next);
  setMonitoring(barnId, cameraId, saved);
  await persistMonitoringRow(barnId, cameraId, saved, audit?.actorUserId ?? null);
  if (audit) {
    await writeSettingsAudit({
      barnId,
      cameraId,
      actorUserId: audit.actorUserId,
      source: audit.source,
      oldValue: previous,
      newValue: saved,
    });
  }
  return saved;
}

function minutes(value: string) {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

export function inSchedule(config: CameraMonitoring, at: Date) {
  if (config.schedule === "always") return true;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: config.timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const weekdayName = parts.find((part) => part.type === "weekday")?.value ?? "Sun";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekdayName);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
  const now = hour * 60 + minute;
  return config.schedule.windows.some((window) => window.weekday === weekday && now >= minutes(window.start) && now < minutes(window.end));
}

function pointInPolygon(point: { x: number; y: number }, polygon: { x: number; y: number }[]) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersect = yi > point.y !== yj > point.y && point.x < ((xj - xi) * (point.y - yi)) / (yj - yi + 0.0) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function inZones(config: CameraMonitoring, point: { x: number; y: number } | null) {
  if (!point || !config.zones.length) return true;
  if (config.zones.some((zone) => !zone.include && pointInPolygon(point, zone.points))) return false;
  const includes = config.zones.filter((zone) => zone.include);
  if (!includes.length) return true;
  return includes.some((zone) => pointInPolygon(point, zone.points));
}

export function eventSeverityFor(mode: MonitorMode, type: string) {
  if (mode === "foaling" || mode === "vet_alert") return "high";
  if (mode === "security") return "medium";
  if (["foaling", "foaling_suspected", "mare_down_prolonged", "horse_down", "cast", "rolling_thrashing"].includes(type)) return "high";
  return "normal";
}

export function gateDeviceEvent(input: {
  barnId: string;
  cameraId: string;
  type: string;
  confidence: number;
  at: string;
  point?: { x: number; y: number } | null;
}) {
  if (!hydrated && !knownMonitoring(input.barnId, input.cameraId)) {
    return { ok: false as const, reason: "mode_unknown" };
  }
  const config = getMonitoring(input.barnId, input.cameraId);
  if (config.mode === "watch") return { ok: false as const, reason: "watch_mode" };
  if (!MODE_EVENT_TYPES[config.mode].includes(input.type)) return { ok: false as const, reason: "wrong_mode" };
  if (input.confidence < config.threshold) return { ok: false as const, reason: "below_threshold" };
  if (!inSchedule(config, new Date(input.at))) return { ok: false as const, reason: "outside_schedule" };
  if (!inZones(config, input.point ?? null)) return { ok: false as const, reason: "outside_zone" };
  return { ok: true as const, config, severity: eventSeverityFor(config.mode, input.type) };
}

export async function recipientsFor(barnId: string, cameraId: string) {
  const config = getMonitoring(barnId, cameraId);
  const audience = await barnWatchAudience(barnId);
  if (!config.recipients) return audience;
  return audience.filter((id) => config.recipients!.includes(id));
}

export function applyFeedback(barnId: string, cameraId: string, label: FeedbackLabel) {
  const current = getMonitoring(barnId, cameraId);
  let threshold = current.threshold;
  if (label === "false_alarm") threshold = Math.min(THRESHOLD_MAX, Number((threshold + THRESHOLD_STEP).toFixed(2)));
  if (label === "real" || label === "missed") threshold = Math.max(THRESHOLD_MIN, Number((threshold - THRESHOLD_STEP).toFixed(2)));
  return setMonitoring(barnId, cameraId, { ...current, threshold });
}

export async function saveFeedback(barnId: string, cameraId: string, label: FeedbackLabel, actorUserId: string | null) {
  await hydrateBarnWatchMonitor();
  if (!hydrated) return null;
  const previous = getMonitoring(barnId, cameraId);
  const next = monitoringForSave(cameraId, applyFeedback(barnId, cameraId, label));
  setMonitoring(barnId, cameraId, next);
  await persistMonitoringRow(barnId, cameraId, next, actorUserId);
  await writeSettingsAudit({
    barnId,
    cameraId,
    actorUserId,
    source: "feedback",
    oldValue: previous,
    newValue: next,
  });
  return next;
}

export function storeClip(input: Omit<TrainingClip, "id" | "createdAt" | "label" | "note"> & { label?: FeedbackLabel | null; note?: string | null }) {
  pruneClips();
  const clip: TrainingClip = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    label: input.label ?? null,
    note: input.note ?? null,
    barnId: input.barnId,
    cameraId: input.cameraId,
    eventId: input.eventId,
    contentType: input.contentType,
    body: input.body,
  };
  clips.set(clip.id, clip);
  return clip;
}

export function clipById(clipId: string) {
  pruneClips();
  return clips.get(clipId) ?? null;
}

export function trainingClips(barnId: string) {
  pruneClips();
  return [...clips.values()]
    .filter((clip) => clip.barnId === barnId)
    .map((clip) => ({
      id: clip.id,
      cameraId: clip.cameraId,
      eventId: clip.eventId,
      contentType: clip.contentType,
      label: clip.label,
      note: clip.note,
      createdAt: clip.createdAt,
      bytes: clip.body.length,
    }));
}

export function labelClipForEvent(eventId: string, label: FeedbackLabel, note: string | null, barnId?: string) {
  for (const clip of clips.values()) {
    if (clip.eventId === eventId && (!barnId || clip.barnId === barnId)) {
      clip.label = label;
      clip.note = note;
    }
  }
}

function pruneClips() {
  const cutoff = Date.now() - CLIP_RETENTION_MS;
  for (const [id, clip] of clips) {
    if (Date.parse(clip.createdAt) < cutoff) clips.delete(id);
  }
}

export function deviceConfigFor(barnId: string, cameras: { id: string; name: string }[]) {
  return {
    barnId,
    cameras: cameras.map((camera) => {
      const config = getMonitoring(barnId, camera.id);
      return {
        id: camera.id,
        name: camera.name,
        mode: config.mode,
        sensitivity: config.sensitivity,
        threshold: config.threshold,
        schedule: config.schedule,
        timezone: config.timezone,
        zones: config.zones,
        eventTypes: MODE_EVENT_TYPES[config.mode],
        watchdogEnabled: watchdogOn(barnId, camera.id),
        severityOverrides: config.severityOverrides,
      };
    }),
  };
}
