/**
 * Barn Watch feedback, barn timezone/schedule, event snapshots, and restless-only tuning.
 * Safety: critical types are never muted or dropped. Viewer marks are stored and not applied.
 * Runtime memory is the source of truth until the additive migration is applied.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { barnWatchEventsForBarn, type BarnWatchEvent } from "./barnWatch";
import { snapshotForEvent } from "./barnWatchIngest";
import { getMonitoring } from "./barnWatchMonitor";
import {
  bucketFor,
  bucketOverlapsWindow,
  inLocalWindow,
  isIanaTimeZone,
  type TimeBucket,
} from "./barnWatchTime";

export const FEEDBACK_LABELS = ["real", "false_alarm", "missed"] as const;
export const FALSE_ALARM_REASONS = [
  "barn_chores",
  "person_in_stall",
  "other_horse",
  "lighting_camera",
  "other",
] as const;
export const FALSE_ALARM_REASON_LABELS: Record<(typeof FALSE_ALARM_REASONS)[number], string> = {
  barn_chores: "Barn chores / turnout / walker",
  person_in_stall: "Person in stall",
  other_horse: "Other horse / animal",
  lighting_camera: "Lighting / camera",
  other: "Other",
};

export const TUNING_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const RESTLESS_COOCCUR_MS = 30 * 60 * 1000;
export const RESTLESS_MULTIPLIER_MAX = 1.5;
export const RESTLESS_MULTIPLIER_MIN = 0.75;
export const RESTLESS_FALSE_ALARM_MIN = 3;
export const SCHEDULE_SEED_MULTIPLIER = 1.25;
export const NEVER_AFFECT_TYPES = ["down_long", "up_down", "no_video", "foal_watch_offline", "video_restored"] as const;
export const BARN_WORK_LABEL = "During barn work hours - likely chores";

export type FeedbackLabel = (typeof FEEDBACK_LABELS)[number];
export type FalseAlarmReason = (typeof FALSE_ALARM_REASONS)[number];
export type FeedbackRole = "owner" | "manager" | "viewer" | "member" | "admin";

export type BarnWorkWindow = { weekday: number; start: string; end: string; label: string };
export type BarnWatchSettings = {
  barnId: string;
  timezone: string | null;
  schedule: { windows: BarnWorkWindow[] };
  timezoneSetAt: string | null;
  scheduleUpdatedAt: string | null;
};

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
  role: FeedbackRole;
  applied: boolean;
  createdAt: string;
};

export type TuningBucket = {
  weekday: number;
  start: string;
  end: string;
  multiplier: number;
  source: "feedback" | "barn_schedule" | "missed" | "none";
  expiresAt: string | null;
  falseAlarms: number;
  missed: number;
  notify: "call" | "push_text";
};

const settings = new Map<string, BarnWatchSettings>();
const feedback = new Map<string, StoredFeedback>();
const snapshots = new Map<string, Buffer>();
const resets = new Map<string, string>();
const loaded = new Set<string>();

function cameraKey(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

export function resetBarnWatchFeedback() {
  settings.clear();
  feedback.clear();
  snapshots.clear();
  resets.clear();
  loaded.clear();
}

export function ageBarnWatchFeedback(barnId: string, ageMs: number) {
  for (const row of feedback.values()) {
    if (row.barnId !== barnId) continue;
    row.createdAt = new Date(Date.parse(row.createdAt) - ageMs).toISOString();
  }
}

export function restlessDesenseNotify(): "call" | "push_text" {
  const raw = (process.env.BARN_WATCH_RESTLESS_DESENSE_NOTIFY ?? "push_text").trim().toLowerCase();
  return raw === "call" ? "call" : "push_text";
}

function emptySettings(barnId: string): BarnWatchSettings {
  return {
    barnId,
    timezone: null,
    schedule: { windows: [] },
    timezoneSetAt: null,
    scheduleUpdatedAt: null,
  };
}

export function getBarnWatchSettings(barnId: string): BarnWatchSettings {
  return settings.get(barnId) ?? emptySettings(barnId);
}

export function barnTimeZone(barnId: string): string | null {
  return getBarnWatchSettings(barnId).timezone;
}

function parseWindow(value: unknown): BarnWorkWindow | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const weekday = Number(row.weekday);
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return null;
  if (typeof row.start !== "string" || typeof row.end !== "string") return null;
  if (!/^\d{2}:\d{2}$/.test(row.start) || !/^\d{2}:\d{2}$/.test(row.end)) return null;
  const label = typeof row.label === "string" && row.label.trim() ? row.label.trim().slice(0, 80) : "Barn work";
  return { weekday, start: row.start, end: row.end, label };
}

export function parseBarnWatchSettings(body: unknown, current: BarnWatchSettings): BarnWatchSettings | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const row = body as Record<string, unknown>;
  let timezone = current.timezone;
  if (row.timezone !== undefined) {
    if (row.timezone === null || row.timezone === "") timezone = current.timezone;
    else if (!isIanaTimeZone(row.timezone)) return null;
    else timezone = String(row.timezone).trim();
  }
  let windows = current.schedule.windows;
  if (row.schedule !== undefined) {
    if (!row.schedule || typeof row.schedule !== "object" || Array.isArray(row.schedule)) return null;
    const list = (row.schedule as { windows?: unknown }).windows;
    if (!Array.isArray(list) || list.length > 56) return null;
    windows = [];
    for (const item of list) {
      const parsed = parseWindow(item);
      if (!parsed) return null;
      windows.push(parsed);
    }
  }
  return {
    ...current,
    timezone,
    schedule: { windows },
  };
}

async function persistSettings(next: BarnWatchSettings) {
  settings.set(next.barnId, next);
  try {
    const { error } = await supabase.from("barn_watch_barn_settings").upsert({
      stable_id: next.barnId,
      timezone: next.timezone,
      schedule: next.schedule,
      timezone_set_at: next.timezoneSetAt,
      schedule_updated_at: next.scheduleUpdatedAt,
      updated_at: new Date().toISOString(),
    }, { onConflict: "stable_id" });
    if (error && !schemaMissing(error)) warnOnce("barn-watch-settings-write", "[barn-watch] barn settings could not be saved.");
  } catch {
    warnOnce("barn-watch-settings-write", "[barn-watch] barn settings could not be saved.");
  }
  return next;
}

export async function saveBarnWatchSettings(barnId: string, next: BarnWatchSettings) {
  const now = new Date().toISOString();
  const saved: BarnWatchSettings = {
    ...next,
    barnId,
    timezoneSetAt: next.timezone && !next.timezoneSetAt ? now : next.timezoneSetAt,
    scheduleUpdatedAt: now,
  };
  return persistSettings(saved);
}

export async function ensureBarnWatchFeedbackLoaded(barnId: string) {
  if (loaded.has(barnId)) return;
  loaded.add(barnId);
  try {
    const stored = await supabase.from("barn_watch_barn_settings").select("*").eq("stable_id", barnId).maybeSingle();
    if (stored.error && schemaMissing(stored.error)) return;
    if (stored.data) {
      const windows = Array.isArray(stored.data.schedule?.windows)
        ? stored.data.schedule.windows.map(parseWindow).filter((row: BarnWorkWindow | null): row is BarnWorkWindow => !!row)
        : [];
      settings.set(barnId, {
        barnId,
        timezone: isIanaTimeZone(stored.data.timezone) ? String(stored.data.timezone) : null,
        schedule: { windows },
        timezoneSetAt: stored.data.timezone_set_at ?? null,
        scheduleUpdatedAt: stored.data.schedule_updated_at ?? null,
      });
    }
    const marks = await supabase.from("barn_watch_event_feedback").select("*").eq("stable_id", barnId);
    if (!marks.error) {
      for (const row of marks.data ?? []) {
        const item: StoredFeedback = {
          id: String(row.id),
          eventId: String(row.event_id),
          barnId,
          cameraId: String(row.camera_id),
          eventType: String(row.event_type),
          eventAt: String(row.event_at),
          label: row.label,
          reason: row.reason ?? null,
          note: row.note ?? null,
          userId: String(row.user_id),
          role: row.role,
          applied: Boolean(row.applied),
          createdAt: String(row.created_at),
        };
        feedback.set(item.id, item);
      }
    }
    const resetRows = await supabase.from("barn_watch_tuning_resets").select("*").eq("stable_id", barnId);
    if (!resetRows.error) {
      for (const row of resetRows.data ?? []) resets.set(cameraKey(barnId, String(row.camera_id)), String(row.reset_at));
    }
  } catch {
    warnOnce("barn-watch-feedback-read", "[barn-watch] feedback tables are not available yet.");
  }
}

export function rememberEventSnapshot(eventId: string, jpeg: Buffer, barnId: string, cameraId: string) {
  snapshots.set(eventId, jpeg);
  try {
    void Promise.resolve(
      supabase.from("barn_watch_event_snapshots").upsert(
        { event_id: eventId, stable_id: barnId, camera_id: cameraId, jpeg: Uint8Array.from(jpeg) },
        { onConflict: "event_id" },
      ),
    ).then(({ error }) => {
      if (error && !schemaMissing(error)) warnOnce("barn-watch-snapshot-write", "[barn-watch] event snapshot could not be saved.");
    }).catch(() => undefined);
  } catch {
    warnOnce("barn-watch-snapshot-write", "[barn-watch] event snapshot could not be saved.");
  }
}

export async function eventSnapshotJpeg(barnId: string, eventId: string) {
  const memory = snapshots.get(eventId) ?? snapshotForEvent(eventId);
  if (memory) return memory;
  try {
    const { data, error } = await supabase
      .from("barn_watch_event_snapshots")
      .select("jpeg,stable_id")
      .eq("event_id", eventId)
      .maybeSingle();
    if (error || !data || String(data.stable_id) !== barnId) return null;
    const raw = data.jpeg;
    const jpeg = Buffer.isBuffer(raw)
      ? raw
      : typeof raw === "string" && raw.startsWith("\\x")
        ? Buffer.from(raw.slice(2), "hex")
        : Buffer.from(raw);
    snapshots.set(eventId, jpeg);
    return jpeg;
  } catch {
    return null;
  }
}

export function feedbackForEvent(eventId: string) {
  return [...feedback.values()].filter((row) => row.eventId === eventId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
}

export function parseFeedbackBody(body: unknown): { label: FeedbackLabel; reason: FalseAlarmReason | null; note: string | null } | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  if (row.label !== "real" && row.label !== "false_alarm" && row.label !== "missed") return null;
  const note = typeof row.note === "string" ? row.note.trim().slice(0, 500) : null;
  let reason: FalseAlarmReason | null = null;
  if (row.label === "false_alarm") {
    if (row.reason == null || row.reason === "") reason = "other";
    else if (FALSE_ALARM_REASONS.includes(row.reason as FalseAlarmReason)) reason = row.reason as FalseAlarmReason;
    else return null;
  }
  return { label: row.label, reason, note };
}

function roleApplies(role: FeedbackRole) {
  return role === "owner" || role === "manager" || role === "admin";
}

export async function recordFeedback(input: {
  event: BarnWatchEvent;
  label: FeedbackLabel;
  reason: FalseAlarmReason | null;
  note: string | null;
  userId: string;
  role: FeedbackRole;
}) {
  await ensureBarnWatchFeedbackLoaded(input.event.barnId);
  const applied = roleApplies(input.role);
  const row: StoredFeedback = {
    id: randomUUID(),
    eventId: input.event.id,
    barnId: input.event.barnId,
    cameraId: input.event.cameraId,
    eventType: input.event.type,
    eventAt: input.event.at,
    label: input.label,
    reason: input.reason,
    note: input.note,
    userId: input.userId,
    role: input.role,
    applied,
    createdAt: new Date().toISOString(),
  };
  feedback.set(row.id, row);
  try {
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
      role: row.role,
      applied: row.applied,
      created_at: row.createdAt,
    });
    if (error && !schemaMissing(error)) warnOnce("barn-watch-feedback-write", "[barn-watch] feedback could not be saved.");
  } catch {
    warnOnce("barn-watch-feedback-write", "[barn-watch] feedback could not be saved.");
  }
  return row;
}

export async function resetCameraTuning(barnId: string, cameraId: string, userId: string) {
  const at = new Date().toISOString();
  resets.set(cameraKey(barnId, cameraId), at);
  try {
    await supabase.from("barn_watch_tuning_resets").upsert({
      stable_id: barnId,
      camera_id: cameraId,
      reset_at: at,
      reset_by: userId,
    }, { onConflict: "stable_id,camera_id" });
  } catch {
    /* memory still holds the reset */
  }
  return at;
}

function eventTimeMs(event: BarnWatchEvent) {
  const at = Date.parse(event.at);
  return Number.isFinite(at) ? at : Date.parse(event.receivedAt);
}

export function restlessCooccurs(barnId: string, cameraId: string, at: string, ignoreEventId?: string) {
  const when = Date.parse(at);
  if (!Number.isFinite(when)) return false;
  return barnWatchEventsForBarn(barnId).some((event) => {
    if (event.cameraId !== cameraId || event.id === ignoreEventId) return false;
    if (event.type !== "down_long" && event.type !== "up_down") return false;
    return Math.abs(eventTimeMs(event) - when) <= RESTLESS_COOCCUR_MS;
  });
}

export function isStandaloneRestless(event: BarnWatchEvent) {
  if (event.type !== "restless") return false;
  return !restlessCooccurs(event.barnId, event.cameraId, event.at, event.id);
}

function appliedMarks(barnId: string, cameraId: string, now = Date.now()) {
  const resetAt = Date.parse(resets.get(cameraKey(barnId, cameraId)) ?? "") || 0;
  const cutoff = now - TUNING_WINDOW_MS;
  return [...feedback.values()].filter((row) => {
    if (row.barnId !== barnId || row.cameraId !== cameraId || !row.applied) return false;
    const created = Date.parse(row.createdAt);
    if (!Number.isFinite(created) || created < cutoff || created < resetAt) return false;
    return true;
  });
}

function multiplierForFalseAlarms(count: number) {
  if (count < RESTLESS_FALSE_ALARM_MIN) return 1;
  if (count === 3) return 1.25;
  if (count === 4) return 1.35;
  return RESTLESS_MULTIPLIER_MAX;
}

function barnZoneOrUtc(barnId: string) {
  return barnTimeZone(barnId) ?? "UTC";
}

export function tuningForCamera(barnId: string, cameraId: string, now = new Date()) {
  const zone = barnZoneOrUtc(barnId);
  const monitoring = getMonitoring(barnId, cameraId);
  const marks = appliedMarks(barnId, cameraId, now.getTime());
  const schedule = getBarnWatchSettings(barnId).schedule.windows;
  const buckets = new Map<string, TuningBucket>();

  const ensure = (bucket: TimeBucket) => {
    const existing = buckets.get(bucket.key);
    if (existing) return existing;
    const created: TuningBucket = {
      weekday: bucket.weekday,
      start: bucket.start,
      end: bucket.end,
      multiplier: 1,
      source: "none",
      expiresAt: null,
      falseAlarms: 0,
      missed: 0,
      notify: "call",
    };
    buckets.set(bucket.key, created);
    return created;
  };

  for (const mark of marks) {
    if (mark.eventType !== "restless") continue;
    if (restlessCooccurs(barnId, cameraId, mark.eventAt, mark.eventId)) continue;
    const bucket = bucketFor(mark.eventAt, zone);
    const row = ensure(bucket);
    if (mark.label === "false_alarm") row.falseAlarms += 1;
    if (mark.label === "missed") row.missed += 1;
    const expires = new Date(Date.parse(mark.createdAt) + TUNING_WINDOW_MS).toISOString();
    if (!row.expiresAt || expires > row.expiresAt) row.expiresAt = expires;
  }

  for (let weekday = 0; weekday < 7; weekday++) {
    for (let minute = 0; minute < 24 * 60; minute += 30) {
      const start = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
      const endTotal = minute + 30;
      const end = `${String(Math.floor(endTotal / 60) % 24).padStart(2, "0")}:${String(endTotal % 60).padStart(2, "0")}`;
      const bucket: TimeBucket = { weekday, start, end, key: `${weekday}:${start}` };
      if (schedule.some((window) => bucketOverlapsWindow(bucket, window))) ensure(bucket);
    }
  }

  const notify = restlessDesenseNotify();
  for (const row of buckets.values()) {
    const bucket: TimeBucket = { weekday: row.weekday, start: row.start, end: row.end, key: `${row.weekday}:${row.start}` };
    const inSchedule = schedule.some((window) => bucketOverlapsWindow(bucket, window));
    if (row.missed > 0) {
      row.multiplier = RESTLESS_MULTIPLIER_MIN;
      row.source = "missed";
      row.notify = "call";
      continue;
    }
    if (row.falseAlarms >= RESTLESS_FALSE_ALARM_MIN) {
      row.multiplier = Math.min(RESTLESS_MULTIPLIER_MAX, multiplierForFalseAlarms(row.falseAlarms));
      row.source = "feedback";
      row.notify = notify;
      continue;
    }
    if (inSchedule) {
      row.multiplier = Math.min(RESTLESS_MULTIPLIER_MAX, SCHEDULE_SEED_MULTIPLIER);
      row.source = "barn_schedule";
      row.notify = notify;
      const scheduleAt = Date.parse(getBarnWatchSettings(barnId).scheduleUpdatedAt ?? "") || now.getTime();
      row.expiresAt = new Date(scheduleAt + TUNING_WINDOW_MS).toISOString();
    }
  }

  const active = [...buckets.values()].filter((row) => row.source !== "none");
  const learned = learnedSummary(barnId, cameraId, active, zone);
  return {
    cameraId,
    timezone: barnTimeZone(barnId),
    baseThreshold: monitoring.threshold,
    maxMultiplier: RESTLESS_MULTIPLIER_MAX,
    minMultiplier: RESTLESS_MULTIPLIER_MIN,
    neverMute: true,
    neverDrop: true,
    defaultNotify: notify,
    restlessEscalateWindowSeconds: RESTLESS_COOCCUR_MS / 1000,
    neverAffect: [...NEVER_AFFECT_TYPES],
    buckets: active,
    learned,
  };
}

function learnedSummary(barnId: string, cameraId: string, buckets: TuningBucket[], zone: string) {
  if (!buckets.length) return "Barn Watch has not changed restless alerts for this camera.";
  const missed = buckets.filter((row) => row.source === "missed").length;
  const feedbackBuckets = buckets.filter((row) => row.source === "feedback").length;
  const scheduleBuckets = buckets.filter((row) => row.source === "barn_schedule").length;
  const parts: string[] = [];
  if (missed) parts.push(`Missed marks made ${missed} half-hour window${missed === 1 ? "" : "s"} more sensitive`);
  if (feedbackBuckets) parts.push(`false alarms eased restless alerts in ${feedbackBuckets} window${feedbackBuckets === 1 ? "" : "s"}, never above ${RESTLESS_MULTIPLIER_MAX}×`);
  if (scheduleBuckets) parts.push(`barn work hours seed ${scheduleBuckets} restless window${scheduleBuckets === 1 ? "" : "s"}`);
  return `${parts.join("; ")}. Times use ${zone}. Down, up-and-down, and no-video alerts stay unchanged.`;
}

export function deviceTuningFor(barnId: string, cameras: { id: string; name: string }[]) {
  const barn = getBarnWatchSettings(barnId);
  return {
    barnId,
    timezone: barn.timezone,
    generatedAt: new Date().toISOString(),
    barnSchedule: barn.schedule,
    rules: {
      onlyStandaloneRestless: true,
      neverAffect: [...NEVER_AFFECT_TYPES],
      neverMute: true,
      neverDrop: true,
      maxRestlessMultiplier: RESTLESS_MULTIPLIER_MAX,
      falseAlarmMinimum: RESTLESS_FALSE_ALARM_MIN,
      bucketMinutes: 30,
      expiresAfterDays: 14,
      missedWins: true,
      viewerFeedbackApplied: false,
    },
    cameras: cameras.map((camera) => ({
      id: camera.id,
      name: camera.name,
      ...tuningForCamera(barnId, camera.id),
    })),
  };
}

export function cameraLearned(barnId: string, cameraId: string) {
  const tuning = tuningForCamera(barnId, cameraId);
  return {
    cameraId,
    timezone: tuning.timezone,
    summary: tuning.learned,
    buckets: tuning.buckets,
    resetAt: resets.get(cameraKey(barnId, cameraId)) ?? null,
  };
}

export function applyRestlessPolicy(event: BarnWatchEvent) {
  if (event.type !== "restless") {
    if (event.type === "down_long" || event.type === "up_down") markNearbyRestless(event);
    return event;
  }
  const zone = barnTimeZone(event.barnId);
  const standalone = isStandaloneRestless(event);
  const inWork = Boolean(zone && getBarnWatchSettings(event.barnId).schedule.windows.some((window) => inLocalWindow(event.at, zone, window)));
  const tuning = tuningForCamera(event.barnId, event.cameraId);
  const bucket = zone ? bucketFor(event.at, zone) : null;
  const active = bucket ? tuning.buckets.find((row) => row.weekday === bucket.weekday && row.start === bucket.start) : undefined;
  const desense = standalone && active && active.source !== "missed" && active.multiplier > 1;
  if (!standalone) {
    event.details = { ...(typeof event.details === "object" && event.details ? event.details : {}), standaloneRestless: false };
    return event;
  }
  if (inWork) {
    event.title = BARN_WORK_LABEL;
    event.details = {
      ...(typeof event.details === "object" && event.details ? event.details : {}),
      barnWorkHours: true,
      label: BARN_WORK_LABEL,
    };
  }
  if (desense || inWork) {
    if (String(event.severity) === "critical" && restlessDesenseNotify() !== "call") {
      event.severity = "warning";
    }
    event.details = {
      ...(typeof event.details === "object" && event.details ? event.details : {}),
      restlessNotify: restlessDesenseNotify() === "call" ? "call" : "push_text",
      restlessMultiplier: active?.multiplier ?? (inWork ? SCHEDULE_SEED_MULTIPLIER : 1),
    };
  }
  return event;
}

function markNearbyRestless(event: BarnWatchEvent) {
  const when = eventTimeMs(event);
  for (const row of barnWatchEventsForBarn(event.barnId)) {
    if (row.cameraId !== event.cameraId || row.type !== "restless") continue;
    if (Math.abs(eventTimeMs(row) - when) > RESTLESS_COOCCUR_MS) continue;
    row.details = { ...(typeof row.details === "object" && row.details ? row.details : {}), standaloneRestless: false, escalated: true };
    if (row.title === BARN_WORK_LABEL) row.title = undefined;
  }
}

export function eventPublicFields(event: BarnWatchEvent) {
  const snap = snapshots.get(event.id) ?? snapshotForEvent(event.id);
  const mark = feedbackForEvent(event.id);
  const details = event.details && typeof event.details === "object" ? (event.details as Record<string, unknown>) : {};
  return {
    occurredAt: event.at,
    barnTimezone: barnTimeZone(event.barnId),
    hasSnapshot: Boolean(snap),
    snapshotPath: snap ? `/api/barns/${event.barnId}/watch-events/${event.id}/snapshot.jpg` : null,
    label: typeof details.label === "string" ? details.label : event.title ?? null,
    barnWorkHours: details.barnWorkHours === true,
    feedback: mark
      ? { label: mark.label, reason: mark.reason, note: mark.note, role: mark.role, createdAt: mark.createdAt }
      : null,
  };
}

export function publicSettings(barnId: string) {
  const row = getBarnWatchSettings(barnId);
  return {
    barnId,
    timezone: row.timezone,
    schedule: row.schedule,
    timezoneSetAt: row.timezoneSetAt,
    scheduleUpdatedAt: row.scheduleUpdatedAt,
  };
}
