/**
 * Barn Watch alert feedback, bounded restless tuning, and event snapshot copies.
 * Restless can be desensitized after repeated chores false alarms in the same
 * 30-minute local window. up_down can be desensitized only from explicit #628
 * `normal` alert-action feedback, daytime only, capped at 1.5x. down_long stays
 * at multiplier 1. Critical thresholds are never raised by feedback.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { barnWatchEventById, barnWatchEvents, barnWatchEventsForBarn, cameraForBarn, camerasForBarn, storeBarnWatchEvent, type BarnWatchEvent } from "./barnWatch";
import { runAsBarnWatch } from "./dbGate";
import { snapshotForEvent } from "./barnWatchIngest";
import { getMonitoring, profileActiveAt } from "./barnWatchMonitor";

export const FEEDBACK_LABELS = ["real", "false_alarm", "missed"] as const;
export const FALSE_ALARM_REASONS = ["chores", "person", "animal", "lighting", "other"] as const;
export const SAFETY_EVENT_TYPES = ["down_long", "up_down", "no_video", "video_restored", "foal_watch_offline", "test_alert", "horse_not_visible"] as const;
export const TUNING_WINDOW_MINUTES = 30;
export const TUNING_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
export const CHORES_MARKS_REQUIRED = 3;
export const RESTLESS_DESENSE_MAX = 1.5;
export const RESTLESS_SENSE_MIN = 0.85;
export const DEFAULT_BARN_TIMEZONE = "America/Denver";

export type FeedbackLabel = (typeof FEEDBACK_LABELS)[number];
export type FalseAlarmReason = (typeof FALSE_ALARM_REASONS)[number];

export type StoredFeedback = {
  id: string;
  eventId: string;
  barnId: string;
  cameraId: string;
  eventType: string;
  eventAt: string;
  label: FeedbackLabel;
  reason: FalseAlarmReason | null;
  note: string | null;
  userId: string;
  createdAt: string;
};

export type TuningWindow = {
  start: string;
  end: string;
  thresholdMultiplier: number;
  reason: "chores";
  falseAlarmChoresCount: number;
};

export type CameraTuning = {
  id: string;
  name: string;
  timezone: string;
  resetAt: string | null;
  restless: {
    tunable: true;
    baseThreshold: number;
    cameraSensitivityMultiplier: number;
    cameraMissedCount: number;
    desensitizeMultiplierMax: number;
    sensitivityMultiplierMin: number;
    windows: TuningWindow[];
  };
  types: Record<string, { tunable: boolean; thresholdMultiplier: number }>;
  learned: string;
};

const feedbackRows: StoredFeedback[] = [];
const resetAt = new Map<string, { at: string; by: string }>();
const snapshots = new Map<string, { barnId: string; cameraId: string; jpeg: Buffer; at: number }>();
const DEFAULT_FEEDBACK_SNAPSHOT_MAX = 500;
const DEFAULT_FEEDBACK_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;
const FEEDBACK_SNAPSHOT_TTL_MS = 6 * 60 * 60 * 1000;
const SNAPSHOT_ID_CHUNK = 500;
const OFFLINE_EVENT_TYPES = new Set(["no_video", "foal_watch_offline"]);
const hydratedBarns = new Set<string>();
let testClear: Promise<void> | null = null;
let forcedSnapshotWriteError: { code?: string; message: string } | null = null;
let forcedSnapshotWriteFailures = 0;
let snapshotWriteAttempts = 0;

function cameraKey(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

function missingTable(error: { code?: string; message?: string } | null | undefined) {
  if (!error) return false;
  const code = error.code ?? "";
  const message = error.message ?? "";
  return ["42P01", "PGRST205", "PGRST204", "42703"].includes(code) || /does not exist|schema cache/i.test(message);
}

export function forgetBarnWatchFeedbackMemory() {
  feedbackRows.length = 0;
  resetAt.clear();
  snapshots.clear();
  hydratedBarns.clear();
}

export function resetBarnWatchFeedback() {
  forgetBarnWatchFeedbackMemory();
  forcedSnapshotWriteError = null;
  forcedSnapshotWriteFailures = 0;
  snapshotWriteAttempts = 0;
  if (process.env.NODE_ENV === "test") {
    testClear = Promise.all([
      supabase.from("barn_watch_event_feedback").delete().gte("created_at", "1970-01-01"),
      supabase.from("barn_watch_camera_training").delete().gte("updated_at", "1970-01-01"),
      supabase.from("barn_watch_event_snapshots").delete().gte("created_at", "1970-01-01"),
      supabase.from("barn_watch_device_events").delete().gte("created_at", "1970-01-01"),
    ]).then(() => undefined);
  }
}

export function forceBarnWatchSnapshotWriteError(error: { code?: string; message: string } | null, failures = Number.POSITIVE_INFINITY) {
  if (process.env.NODE_ENV !== "test") return;
  forcedSnapshotWriteError = error;
  forcedSnapshotWriteFailures = error ? failures : 0;
}

export function barnWatchSnapshotWriteAttempts() {
  return snapshotWriteAttempts;
}

export function isSafetyEventType(type: string) {
  return (SAFETY_EVENT_TYPES as readonly string[]).includes(type);
}

export function parseFeedbackLabel(value: unknown): FeedbackLabel | null {
  return value === "real" || value === "false_alarm" || value === "missed" ? value : null;
}

export function parseFalseAlarmReason(value: unknown): FalseAlarmReason | null {
  return typeof value === "string" && (FALSE_ALARM_REASONS as readonly string[]).includes(value)
    ? (value as FalseAlarmReason)
    : null;
}

export function snapshotPathForEvent(barnId: string, eventId: string) {
  return `/api/barns/${barnId}/watch-events/${eventId}/snapshot.jpg`;
}

export function barnWatchFeedbackSnapshotMax() {
  const raw = Number(process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_FEEDBACK_SNAPSHOT_MAX;
}

export function barnWatchFeedbackSnapshotMaxBytes() {
  const raw = Number(process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX_BYTES);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_FEEDBACK_SNAPSHOT_MAX_BYTES;
}

export function barnWatchFeedbackSnapshotBytes() {
  let bytes = 0;
  for (const row of snapshots.values()) bytes += row.jpeg.length;
  return bytes;
}

export function barnWatchFeedbackSnapshotSize() {
  return snapshots.size;
}

export function pruneBarnWatchFeedbackSnapshots(now = Date.now()) {
  const live = new Set(barnWatchEvents().map((event) => event.id));
  for (const [eventId, row] of snapshots) {
    if (now - row.at >= FEEDBACK_SNAPSHOT_TTL_MS || !live.has(eventId) || !barnWatchEventById(eventId)) {
      snapshots.delete(eventId);
    }
  }
  const maxCount = barnWatchFeedbackSnapshotMax();
  const maxBytes = barnWatchFeedbackSnapshotMaxBytes();
  while (snapshots.size > maxCount || (snapshots.size > 0 && barnWatchFeedbackSnapshotBytes() > maxBytes)) {
    const oldest = snapshots.keys().next().value;
    if (!oldest) break;
    snapshots.delete(oldest);
  }
}

export function rememberEventSnapshot(eventId: string, barnId: string, cameraId: string, jpeg: Buffer) {
  snapshots.set(eventId, { barnId, cameraId, jpeg, at: Date.now() });
  pruneBarnWatchFeedbackSnapshots();
}

export function memoryHasEventSnapshot(barnId: string, eventId: string) {
  pruneBarnWatchFeedbackSnapshots();
  const memory = snapshots.get(eventId);
  if (memory && memory.barnId === barnId) return true;
  return Boolean(snapshotForEvent(eventId));
}

export function snapshotStatusForEvent(type: string, hasSnapshot: boolean): "available" | "offline" | "none" {
  if (hasSnapshot) return "available";
  if (OFFLINE_EVENT_TYPES.has(type)) return "offline";
  return "none";
}

export function cameraTimezone(barnId: string, cameraId: string) {
  const zone = getMonitoring(barnId, cameraId).timezone?.trim();
  return zone || DEFAULT_BARN_TIMEZONE;
}

function localClock(iso: string, timeZone: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return { hour: 0, minute: 0 };
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
  return { hour: Number.isFinite(hour) ? hour : 0, minute: Number.isFinite(minute) ? minute : 0 };
}

export function windowStartFor(iso: string, timeZone: string) {
  const { hour, minute } = localClock(iso, timeZone);
  const bucket = minute < TUNING_WINDOW_MINUTES ? 0 : TUNING_WINDOW_MINUTES;
  return `${String(hour).padStart(2, "0")}:${String(bucket).padStart(2, "0")}`;
}

export function windowEndFor(start: string) {
  const [hourText, minuteText] = start.split(":");
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const total = hour * 60 + minute + TUNING_WINDOW_MINUTES;
  const endHour = Math.floor(total / 60) % 24;
  const endMinute = total % 60;
  return `${String(endHour).padStart(2, "0")}:${String(endMinute).padStart(2, "0")}`;
}

function rollupClock(iso: string, timeZone: string) {
  try {
    return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone }).format(new Date(iso));
  } catch {
    return iso.slice(11, 16);
  }
}

function formatClock(hhmm: string) {
  const [hourText, minuteText] = hhmm.split(":");
  let hour = Number(hourText);
  const minute = minuteText ?? "00";
  const suffix = hour >= 12 ? "PM" : "AM";
  hour = hour % 12;
  if (hour === 0) hour = 12;
  return `${hour}:${minute} ${suffix}`;
}

function choresMultiplier(count: number) {
  if (count < CHORES_MARKS_REQUIRED) return 1;
  return Math.min(RESTLESS_DESENSE_MAX, Number((1 + 0.1 * count).toFixed(2)));
}

function missedMultiplier(count: number) {
  if (count <= 0) return 1;
  return Math.max(RESTLESS_SENSE_MIN, Number((1 - 0.05 * count).toFixed(2)));
}

function activeFeedback(barnId: string, cameraId: string, now = Date.now()) {
  const reset = resetAt.get(cameraKey(barnId, cameraId))?.at;
  const resetMs = reset ? Date.parse(reset) : 0;
  const cutoff = now - TUNING_LOOKBACK_MS;
  return feedbackRows.filter((row) => {
    if (row.barnId !== barnId || row.cameraId !== cameraId) return false;
    const at = Date.parse(row.createdAt);
    if (!Number.isFinite(at) || at < cutoff) return false;
    if (resetMs && at < resetMs) return false;
    return true;
  });
}

export function latestFeedbackForEvent(eventId: string) {
  for (let i = feedbackRows.length - 1; i >= 0; i -= 1) {
    if (feedbackRows[i]?.eventId === eventId) return feedbackRows[i] ?? null;
  }
  return null;
}

export function deriveCameraTuning(barnId: string, cameraId: string, cameraName: string, now = Date.now()): CameraTuning {
  const timezone = cameraTimezone(barnId, cameraId);
  const rows = activeFeedback(barnId, cameraId, now);
  const choresByWindow = new Map<string, number>();
  let missedCount = 0;
  let upDownNormal = 0;
  for (const row of rows) {
    if (row.label === "missed") missedCount += 1;
    if (row.label === "false_alarm" && row.reason === "chores" && row.eventType === "restless") {
      const start = windowStartFor(row.eventAt, timezone);
      choresByWindow.set(start, (choresByWindow.get(start) ?? 0) + 1);
    }
    if (row.label === "false_alarm" && typeof row.note === "string" && /alert action normal/i.test(row.note) && row.eventType === "up_down") {
      upDownNormal += 1;
    }
  }
  const windows: TuningWindow[] = [...choresByWindow.entries()]
    .filter(([, count]) => count >= CHORES_MARKS_REQUIRED)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([start, count]) => ({
      start,
      end: windowEndFor(start),
      thresholdMultiplier: choresMultiplier(count),
      reason: "chores" as const,
      falseAlarmChoresCount: count,
    }));
  const cameraSensitivityMultiplier = missedMultiplier(missedCount);
  const night = profileActiveAt(getMonitoring(barnId, cameraId), new Date(now)) === "night";
  const upDownMultiplier = night || upDownNormal < CHORES_MARKS_REQUIRED ? 1 : Math.min(RESTLESS_DESENSE_MAX, choresMultiplier(upDownNormal));
  const types: CameraTuning["types"] = {
    restless: { tunable: true, thresholdMultiplier: cameraSensitivityMultiplier },
    down_long: { tunable: false, thresholdMultiplier: 1 },
    up_down: { tunable: true, thresholdMultiplier: upDownMultiplier },
    no_video: { tunable: false, thresholdMultiplier: 1 },
    video_restored: { tunable: false, thresholdMultiplier: 1 },
    foal_watch_offline: { tunable: false, thresholdMultiplier: 1 },
    horse_not_visible: { tunable: false, thresholdMultiplier: 1 },
    test_alert: { tunable: false, thresholdMultiplier: 1 },
  };
  return {
    id: cameraId,
    name: cameraName,
    timezone,
    resetAt: resetAt.get(cameraKey(barnId, cameraId))?.at ?? null,
    restless: {
      tunable: true,
      baseThreshold: getMonitoring(barnId, cameraId).threshold,
      cameraSensitivityMultiplier,
      cameraMissedCount: missedCount,
      desensitizeMultiplierMax: RESTLESS_DESENSE_MAX,
      sensitivityMultiplierMin: RESTLESS_SENSE_MIN,
      windows,
    },
    types,
    learned: learnedLine(cameraName, windows, missedCount),
  };
}

export function learnedLine(cameraName: string, windows: TuningWindow[], missedCount: number) {
  const parts: string[] = [];
  if (windows.length) {
    const merged = mergeWindows(windows);
    const ranges = merged.map((row) => `${formatClock(row.start)}-${formatClock(row.end)}`).join(", ");
    parts.push(`Less sensitive to restlessness ${ranges} on ${cameraName} (chores)`);
  }
  if (missedCount > 0) {
    parts.push(`More sensitive to restlessness on ${cameraName} (missed alerts)`);
  }
  if (!parts.length) return `No training changes on ${cameraName} yet.`;
  return parts.join(". ") + ".";
}

function mergeWindows(windows: TuningWindow[]) {
  const merged: { start: string; end: string }[] = [];
  for (const window of windows) {
    const last = merged[merged.length - 1];
    if (last && last.end === window.start) last.end = window.end;
    else merged.push({ start: window.start, end: window.end });
  }
  return merged;
}

export function deviceTuningFor(barnId: string) {
  return {
    barnId,
    generatedAt: new Date().toISOString(),
    timezone: DEFAULT_BARN_TIMEZONE,
    rules: {
      tunableTypes: ["restless", "up_down"],
      neverTunedTypes: SAFETY_EVENT_TYPES.filter((type) => type !== "up_down"),
      normalMovementMarksRequired: CHORES_MARKS_REQUIRED,
      neverDesenseCriticalAtNight: true,
      windowMinutes: TUNING_WINDOW_MINUTES,
      lookbackDays: 14,
      choresMarksRequired: CHORES_MARKS_REQUIRED,
      restlessDesensitizeMax: RESTLESS_DESENSE_MAX,
      restlessSenseMin: RESTLESS_SENSE_MIN,
      neverMute: true,
    },
    cameras: camerasForBarn(barnId).map((camera) => deriveCameraTuning(barnId, camera.id, camera.name)),
  };
}

export function ownerTrainingFor(barnId: string) {
  return {
    barnId,
    cameras: camerasForBarn(barnId).map((camera) => {
      const tuning = deriveCameraTuning(barnId, camera.id, camera.name);
      return {
        cameraId: camera.id,
        cameraName: camera.name,
        timezone: tuning.timezone,
        learned: tuning.learned,
        resetAt: tuning.resetAt,
        windows: tuning.restless.windows,
        missedCount: tuning.restless.cameraMissedCount,
      };
    }),
  };
}

async function persistFeedback(row: StoredFeedback) {
  if (testClear) await testClear;
  const { error } = await supabase.from("barn_watch_event_feedback").insert({
    id: row.id,
    event_id: row.eventId,
    stable_id: row.barnId,
    camera_id: row.cameraId,
    event_type: row.eventType,
    event_at: row.eventAt,
    label: row.label,
    reason: row.reason,
    note: row.note,
    user_id: row.userId,
    created_at: row.createdAt,
  });
  if (error && !missingTable(error)) {
    console.error("[barn-watch] feedback persist failed", error.message);
  }
}

async function persistReset(barnId: string, cameraId: string, at: string, userId: string) {
  if (testClear) await testClear;
  const { error } = await supabase.from("barn_watch_camera_training").upsert(
    {
      stable_id: barnId,
      camera_id: cameraId,
      reset_at: at,
      reset_by: userId,
      updated_at: at,
    },
    { onConflict: "stable_id,camera_id" },
  );
  if (error && !missingTable(error)) {
    console.error("[barn-watch] training reset persist failed", error.message);
  }
}

export async function persistEventRecord(event: BarnWatchEvent, jpeg: Buffer | null, clientEventId?: string | null) {
  return runAsBarnWatch(() => persistEventRecordInner(event, jpeg, clientEventId));
}

async function writeSnapshotRow(event: BarnWatchEvent, jpeg: Buffer) {
  const row = {
    event_id: event.id,
    stable_id: event.barnId,
    camera_id: event.cameraId,
    jpeg_base64: jpeg.toString("base64"),
  };
  const write = async () => {
    snapshotWriteAttempts += 1;
    if (forcedSnapshotWriteError && forcedSnapshotWriteFailures > 0) {
      forcedSnapshotWriteFailures -= 1;
      return { error: forcedSnapshotWriteError };
    }
    return supabase.from("barn_watch_event_snapshots").upsert(row, { onConflict: "event_id" });
  };
  let snap = await write();
  if (snap.error && !missingTable(snap.error)) {
    snap = await write();
  }
  return snap;
}

async function persistEventRecordInner(event: BarnWatchEvent, jpeg: Buffer | null, clientEventId?: string | null) {
  if (testClear) await testClear;
  if (jpeg) rememberEventSnapshot(event.id, event.barnId, event.cameraId, jpeg);
  const snapshotWrite = jpeg ? writeSnapshotRow(event, jpeg) : Promise.resolve({ error: null });
  const eventRow = {
    id: event.id,
    client_event_id: clientEventId ?? null,
    stable_id: event.barnId,
    camera_id: event.cameraId,
    event_ts: event.at,
    type: event.type,
    severity: event.severity === "warn" ? "warning" : event.severity || "info",
    details: event.details ?? null,
    snapshot_url: event.snapshotUrl,
    snapshot_ref: typeof event.snapshotUrl === "string" ? event.snapshotUrl : null,
    test: Boolean(event.test),
    title: event.title ?? null,
    acknowledged_by: event.acknowledgedBy,
    acknowledged_at: event.acknowledgedAt,
    resolved_at: event.resolvedAt ?? null,
  };
  let stored = await supabase.from("barn_watch_device_events").upsert(
    {
      ...eventRow,
      suppressed_reason: event.suppressedReason ?? null,
      alert_action: event.alertAction ?? null,
      alert_action_by: event.alertActionBy ?? null,
      alert_action_at: event.alertActionAt ?? null,
      rollup_count: event.rollupCount ?? 1,
      rollup_since: event.rollupSince ?? null,
      rollup_parent_id: event.rollupParentId ?? null,
      confidence: event.confidence,
    },
    { onConflict: "id" },
  );
  if (stored.error && (stored.error.code === "42703" || stored.error.code === "PGRST204" || /suppressed_reason|alert_action|rollup_|confidence/i.test(stored.error.message ?? ""))) {
    stored = await supabase.from("barn_watch_device_events").upsert(
      {
        ...eventRow,
        suppressed_reason: event.suppressedReason ?? null,
        alert_action: event.alertAction ?? null,
        alert_action_by: event.alertActionBy ?? null,
        alert_action_at: event.alertActionAt ?? null,
        rollup_count: event.rollupCount ?? 1,
        rollup_since: event.rollupSince ?? null,
        rollup_parent_id: event.rollupParentId ?? null,
      },
      { onConflict: "id" },
    );
    if (stored.error) stored = await supabase.from("barn_watch_device_events").upsert(eventRow, { onConflict: "id" });
  }
  const snap = await snapshotWrite;
  if (snap.error && !missingTable(snap.error)) console.error("[barn-watch] snapshot persist failed", snap.error.message);
  if (stored.error && !missingTable(stored.error) && stored.error.code !== "23505") {
    console.error("[barn-watch] event persist failed", stored.error.message);
  }
}

function decodeJpeg(value: unknown): Buffer | null {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value !== "string" || !value) return null;
  if (value.startsWith("\\x")) return Buffer.from(value.slice(2), "hex");
  try {
    const jpeg = Buffer.from(value, "base64");
    if (jpeg.length >= 2 && jpeg[0] === 0xff && jpeg[1] === 0xd8) return jpeg;
  } catch {
    return null;
  }
  return null;
}

export async function persistCapturedEventSnapshot(event: BarnWatchEvent, jpeg: Buffer) {
  return runAsBarnWatch(async () => {
    if (testClear) await testClear;
    if (memoryHasEventSnapshot(event.barnId, event.id)) return true;
    const existing = await supabase
      .from("barn_watch_event_snapshots")
      .select("event_id")
      .eq("event_id", event.id)
      .eq("stable_id", event.barnId)
      .maybeSingle();
    if (!existing.error && existing.data) return true;
    rememberEventSnapshot(event.id, event.barnId, event.cameraId, jpeg);
    const snap = await writeSnapshotRow(event, jpeg);
    if (snap.error && !missingTable(snap.error)) {
      console.error("[barn-watch] captured snapshot persist failed", snap.error.message);
      return false;
    }
    return true;
  });
}

export async function storedSnapshotEventIds(barnId: string, eventIds: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const ids = [...new Set(eventIds.filter(Boolean))];
  for (let i = 0; i < ids.length; i += SNAPSHOT_ID_CHUNK) {
    const chunk = ids.slice(i, i + SNAPSHOT_ID_CHUNK);
    const stored = await supabase
      .from("barn_watch_event_snapshots")
      .select("event_id")
      .eq("stable_id", barnId)
      .in("event_id", chunk);
    if (stored.error) {
      if (!missingTable(stored.error)) {
        console.error("[barn-watch] snapshot listing lookup failed", stored.error.message);
      }
      return new Set<string>();
    }
    for (const row of stored.data ?? []) {
      const id = String(row.event_id ?? "");
      if (id) found.add(id);
    }
  }
  return found;
}

export async function eventHasDurableSnapshot(barnId: string, eventId: string) {
  if (memoryHasEventSnapshot(barnId, eventId)) return true;
  const stored = await supabase
    .from("barn_watch_event_snapshots")
    .select("event_id")
    .eq("event_id", eventId)
    .eq("stable_id", barnId)
    .maybeSingle();
  if (stored.error) {
    if (!missingTable(stored.error)) {
      console.error("[barn-watch] snapshot presence lookup failed", stored.error.message);
    }
    return false;
  }
  return Boolean(stored.data);
}

export async function loadEventSnapshot(barnId: string, eventId: string) {
  pruneBarnWatchFeedbackSnapshots();
  const memory = snapshots.get(eventId) ?? null;
  if (memory && memory.barnId === barnId) return memory.jpeg;
  const ingest = snapshotForEvent(eventId);
  if (ingest) return ingest;
  const stored = await supabase
    .from("barn_watch_event_snapshots")
    .select("stable_id, jpeg_base64")
    .eq("event_id", eventId)
    .maybeSingle();
  if (!stored.error && stored.data && String(stored.data.stable_id) === barnId) {
    const jpeg = decodeJpeg(stored.data.jpeg_base64);
    if (jpeg) {
      rememberEventSnapshot(eventId, barnId, "", jpeg);
      return jpeg;
    }
  }
  const ingestRow = await supabase
    .from("barn_watch_device_events")
    .select("stable_id, snapshot_jpeg")
    .eq("id", eventId)
    .maybeSingle();
  if (!ingestRow.error && ingestRow.data && String(ingestRow.data.stable_id) === barnId) {
    return decodeJpeg(ingestRow.data.snapshot_jpeg);
  }
  return null;
}

export async function hydrateBarnWatchFeedback(barnId: string) {
  if (testClear) await testClear;
  if (hydratedBarns.has(barnId)) return;
  hydratedBarns.add(barnId);
  const since = new Date(Date.now() - TUNING_LOOKBACK_MS).toISOString();
  const feedback = await supabase
    .from("barn_watch_event_feedback")
    .select("*")
    .eq("stable_id", barnId)
    .gte("created_at", since)
    .order("created_at", { ascending: true });
  if (!feedback.error) {
    for (const row of feedback.data ?? []) {
      const id = String(row.id ?? "");
      if (!id || feedbackRows.some((item) => item.id === id)) continue;
      const label = parseFeedbackLabel(row.label);
      if (!label) continue;
      feedbackRows.push({
        id,
        eventId: String(row.event_id),
        barnId,
        cameraId: String(row.camera_id),
        eventType: String(row.event_type),
        eventAt: String(row.event_at),
        label,
        reason: parseFalseAlarmReason(row.reason),
        note: typeof row.note === "string" ? row.note : null,
        userId: String(row.user_id),
        createdAt: String(row.created_at),
      });
    }
  }
  const resets = await supabase.from("barn_watch_camera_training").select("*").eq("stable_id", barnId);
  if (!resets.error) {
    for (const row of resets.data ?? []) {
      if (!row.reset_at) continue;
      resetAt.set(cameraKey(barnId, String(row.camera_id)), {
        at: String(row.reset_at),
        by: String(row.reset_by ?? ""),
      });
    }
  }
  const events = await supabase
    .from("barn_watch_device_events")
    .select("*")
    .eq("stable_id", barnId)
    .order("event_ts", { ascending: false })
    .limit(200);
  if (!events.error) {
    for (const row of [...(events.data ?? [])].reverse()) {
      const id = String(row.id ?? "");
      if (!id || barnWatchEventById(id)) continue;
      storeBarnWatchEvent({
        id,
        barnId,
        cameraId: String(row.camera_id),
        type: String(row.type),
        confidence: row.confidence == null || row.confidence === "" ? null : Number(row.confidence),
        snapshotUrl: typeof row.snapshot_url === "string" ? row.snapshot_url : null,
        at: String(row.event_ts),
        receivedAt: String(row.created_at ?? row.event_ts),
        acknowledgedBy: row.acknowledged_by ? String(row.acknowledged_by) : null,
        acknowledgedAt: row.acknowledged_at ? String(row.acknowledged_at) : null,
        severity: typeof row.severity === "string" ? row.severity : undefined,
        details: row.details ?? null,
        test: Boolean(row.test),
        resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
        title: typeof row.title === "string" ? row.title : undefined,
        suppressedReason: row.suppressed_reason === "paused" || row.suppressed_reason === "quieted" || row.suppressed_reason === "rolled_up" || row.suppressed_reason === "watch_mode" || row.suppressed_reason === "below_threshold" || row.suppressed_reason === "outside_zone"
          ? row.suppressed_reason
          : null,
        alertAction: typeof row.alert_action === "string" ? row.alert_action : null,
        alertActionBy: row.alert_action_by ? String(row.alert_action_by) : null,
        alertActionAt: row.alert_action_at ? String(row.alert_action_at) : null,
        rollupCount: Number.isFinite(Number(row.rollup_count)) ? Number(row.rollup_count) : 1,
        rollupSince: row.rollup_since ? String(row.rollup_since) : null,
        rollupParentId: row.rollup_parent_id ? String(row.rollup_parent_id) : null,
      });
    }
  }
}

export async function recordFeedback(input: {
  barnId: string;
  eventId: string;
  userId: string;
  label: FeedbackLabel;
  reason: FalseAlarmReason | null;
  note: string | null;
}) {
  await hydrateBarnWatchFeedback(input.barnId);
  const event = barnWatchEventById(input.eventId);
  if (!event || event.barnId !== input.barnId) return null;
  const row: StoredFeedback = {
    id: randomUUID(),
    eventId: event.id,
    barnId: event.barnId,
    cameraId: event.cameraId,
    eventType: event.type,
    eventAt: event.at,
    label: input.label,
    reason: input.label === "false_alarm" ? input.reason ?? "other" : null,
    note: input.note,
    userId: input.userId,
    createdAt: new Date().toISOString(),
  };
  feedbackRows.push(row);
  await persistFeedback(row);
  return row;
}

export async function resetCameraTraining(barnId: string, cameraId: string, userId: string) {
  await hydrateBarnWatchFeedback(barnId);
  if (!cameraForBarn(barnId, cameraId)) return null;
  const at = new Date().toISOString();
  resetAt.set(cameraKey(barnId, cameraId), { at, by: userId });
  await persistReset(barnId, cameraId, at, userId);
  return deriveCameraTuning(barnId, cameraId, cameraForBarn(barnId, cameraId)?.name ?? cameraId);
}

export function publicWatchEvent(barnId: string, event: BarnWatchEvent, storedIds?: Set<string>) {
  const camera = cameraForBarn(barnId, event.cameraId);
  const feedback = latestFeedbackForEvent(event.id);
  const jpeg = snapshots.get(event.id)?.jpeg ?? snapshotForEvent(event.id);
  const hasSnapshot = Boolean(jpeg) || Boolean(storedIds?.has(event.id));
  return {
    id: event.id,
    cameraId: event.cameraId,
    cameraName: camera?.name ?? event.cameraId,
    type: event.type,
    severity: event.severity && event.severity.trim() ? event.severity.trim() : undefined,
    createdAt: event.at || event.receivedAt,
    at: event.at,
    receivedAt: event.receivedAt,
    timezone: cameraTimezone(barnId, event.cameraId),
    test: Boolean(event.test),
    hasSnapshot,
    snapshotStatus: snapshotStatusForEvent(event.type, hasSnapshot),
    snapshotPath: hasSnapshot ? snapshotPathForEvent(barnId, event.id) : null,
    snapshotUrl: hasSnapshot ? snapshotPathForEvent(barnId, event.id) : null,
    feedback: feedback?.label ?? null,
    feedbackReason: event.feedbackReason ?? feedback?.reason ?? null,
    feedbackNote: event.feedbackNote ?? null,
    feedbackAction: event.feedbackAction ?? null,
    feedbackBy: event.feedbackBy ?? null,
    feedbackAt: event.feedbackAt ?? null,
    acknowledged: Boolean(event.acknowledgedAt || event.resolvedAt),
    confidence: event.confidence ?? null,
    suppressedReason: event.suppressedReason ?? null,
    action: event.alertAction ?? null,
    actionBy: event.alertActionBy ?? null,
    actionAt: event.alertActionAt ?? null,
    rollupCount: event.rollupCount ?? 1,
    rollupSince: event.rollupSince ?? null,
    rollupParentId: event.rollupParentId ?? null,
    rollupLabel: (event.rollupCount ?? 1) > 1
      ? `x ${event.rollupCount} since ${rollupClock(event.rollupSince || event.at, cameraTimezone(barnId, event.cameraId))}`
      : null,
    ...(event.title ? { title: event.title } : {}),
    ...(event.acknowledgedBy ? { acknowledgedBy: event.acknowledgedBy } : {}),
    ...(event.resolvedAt ? { resolvedAt: event.resolvedAt } : {}),
  };
}

export async function listedWatchEvents(barnId: string, activeOnly: boolean) {
  pruneBarnWatchFeedbackSnapshots();
  const events = barnWatchEventsForBarn(barnId)
    .filter((event) => (activeOnly ? !event.acknowledgedAt && !event.resolvedAt && !event.suppressedReason : true));
  let storedIds: Set<string> = new Set();
  try {
    storedIds = await storedSnapshotEventIds(barnId, events.map((event) => event.id));
  } catch (error) {
    console.error("[barn-watch] snapshot listing lookup failed", error instanceof Error ? error.message : error);
  }
  return events.map((event) => publicWatchEvent(barnId, event, storedIds));
}
