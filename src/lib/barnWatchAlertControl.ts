/**
 * Barn Watch stall pause, first-tap quieting, and non-critical rollup.
 * Memory is the live cache. Postgres keeps pause, quiet counts, and rollup windows across restarts.
 * A failed read fails toward alerting: nothing is suppressed.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import {
  barnWatchEventById,
  barnWatchEventsForBarn,
  cameraForBarn,
  markBarnWatchEventAcked,
  type BarnWatchEvent,
} from "./barnWatch";
import { persistBarnWatchEvent } from "./barnWatchEventStore";
import { cameraTimezone } from "./barnWatchFeedback";
import { recordFeedback } from "./barnWatchFeedback";
import { busyBackoffMs, isDatabaseBusy, sleep } from "./dbBusy";
import { cameraAutomaticAlertsAllowed, hydrateBarnWatchMonitor, isBarnWideWatchEvent } from "./barnWatchMonitor";

export const PAUSE_MINUTES = [15, 30, 60] as const;
export const DEFAULT_PAUSE_MINUTES = 30;
export const MAX_PAUSE_MINUTES = 60;
export const QUIET_LADDER_MINUTES = [60, 120, 240, 480] as const;
export const QUIET_TAP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const ROLLUP_WINDOW_MS = 20 * 60 * 1000;
export const PAUSE_TYPES = new Set(["restless", "up_down"]);
export const ROLLUP_TYPES = new Set(["restless", "up_down"]);
export const NEVER_PAUSE_TYPES = new Set(["foal_watch_offline", "no_video"]);
export const ALERT_ACTIONS = ["cleaning", "normal", "real", "false_alarm"] as const;
export const FALSE_ALARM_LABEL_REASONS = ["horse_standing", "no_horse", "people_in_stall", "lighting_or_shadow", "other"] as const;
export const ALERT_NOTE_MAX = 500;
export const FALSE_ALARM_NOTE_MAX = ALERT_NOTE_MAX;

export type PauseMinutes = (typeof PAUSE_MINUTES)[number];
export type AlertActionName = (typeof ALERT_ACTIONS)[number];
export type FalseAlarmLabelReason = (typeof FALSE_ALARM_LABEL_REASONS)[number];
export type SuppressedReason = "paused" | "quieted" | "rolled_up" | "watch_mode";

export type CameraPause = {
  barnId: string;
  cameraId: string;
  pausedUntil: string;
  pausedBy: string | null;
  pausedAt: string;
};

export type QuietWindow = {
  barnId: string;
  cameraId: string;
  eventType: string;
  quietUntil: string;
  tapCount: number;
  lastTapAt: string;
};

export type RollupWindow = {
  barnId: string;
  cameraId: string;
  eventType: string;
  parentEventId: string | null;
  rollupCount: number;
  rollupSince: string;
  lastBannerAt: string;
};

export type DeliveryDecision = {
  notify: boolean;
  mode: "full" | "pause_push" | "suppress";
  suppressedReason: SuppressedReason | null;
  rollupParentId: string | null;
};

export type AlertActionRow = {
  id: string;
  barnId: string;
  cameraId: string | null;
  eventId: string | null;
  actorUserId: string | null;
  action: string;
  detail: Record<string, unknown>;
  createdAt: string;
};

export type AlertLabelRow = {
  id: string;
  eventId: string;
  barnId: string;
  cameraId: string;
  type: string;
  action: AlertActionName;
  reason: FalseAlarmLabelReason | null;
  note: string | null;
  userId: string;
  at: string;
  hasSnapshot: boolean;
  snapshotRef: string | null;
};

const pauses = new Map<string, CameraPause>();
const quiets = new Map<string, QuietWindow>();
const rollups = new Map<string, RollupWindow>();
const actions: AlertActionRow[] = [];
const labels: AlertLabelRow[] = [];
const ACTION_CAP = 500;
const LABEL_CAP = 1000;
const PAUSE_CAP = 500;
const QUIET_CAP = 1000;
const ROLLUP_CAP = 1000;
const BUSY_READ_ATTEMPTS = 3;
const BUSY_WRITE_ATTEMPTS = 3;
const LOAD_LIMIT = 1000;

let hydrated = false;
let hydrateWait: Promise<void> | null = null;
let tablesReady: boolean | null = null;
let tablesMissingUntil = 0;
let eventColumnsReady: boolean | null = null;
let forcedReadError: { table: string; code?: string; message: string } | null = null;
let forcedBusyReads = 0;
let forcedLabelWriteError: { code?: string; message: string } | null = null;
let labelsHydrated = false;
let nowFn = () => Date.now();
const MISSING_TABLE_RETRY_MS = process.env.NODE_ENV === "test" ? 40 : 30_000;

function cameraKey(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

function typeKey(barnId: string, cameraId: string, eventType: string) {
  return `${barnId}:${cameraId}:${eventType}`;
}

function nowMs() {
  return nowFn();
}

function nowIso() {
  return new Date(nowMs()).toISOString();
}

export function setBarnWatchAlertNow(next: (() => number) | null) {
  if (process.env.NODE_ENV !== "test") return;
  nowFn = next ?? (() => Date.now());
}

export function forceBarnWatchAlertControlReadError(error: { table: string; code?: string; message: string } | null) {
  if (process.env.NODE_ENV !== "test") return;
  forcedReadError = error;
}

export function forceBarnWatchAlertControlBusyReads(times: number) {
  if (process.env.NODE_ENV !== "test") return;
  forcedBusyReads = Math.max(0, Math.floor(times));
}

export function forceBarnWatchAlertLabelWriteError(error: { code?: string; message: string } | null) {
  if (process.env.NODE_ENV !== "test") return;
  forcedLabelWriteError = error;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, cap: number) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function pruneControlMemory() {
  const now = nowMs();
  for (const [key, row] of pauses) {
    if (Date.parse(row.pausedUntil) <= now) pauses.delete(key);
  }
  for (const [key, row] of quiets) {
    if (now - Date.parse(row.lastTapAt) > QUIET_TAP_WINDOW_MS && Date.parse(row.quietUntil) <= now) quiets.delete(key);
  }
  for (const [key, row] of rollups) {
    if (now - Date.parse(row.lastBannerAt) > ROLLUP_WINDOW_MS) rollups.delete(key);
  }
  while (pauses.size > PAUSE_CAP) {
    const oldest = pauses.keys().next().value;
    if (oldest === undefined) break;
    pauses.delete(oldest);
  }
  while (quiets.size > QUIET_CAP) {
    const oldest = quiets.keys().next().value;
    if (oldest === undefined) break;
    quiets.delete(oldest);
  }
  while (rollups.size > ROLLUP_CAP) {
    const oldest = rollups.keys().next().value;
    if (oldest === undefined) break;
    rollups.delete(oldest);
  }
}

function busyFailure(error: { message?: string; code?: string } | null | undefined) {
  return isDatabaseBusy(error) || isDatabaseBusy(error?.message) || error?.code === "database_busy";
}

async function readWithBusyRetry<T>(table: string, work: () => PromiseLike<{ data: T | null; error: { message?: string; code?: string } | null }>) {
  let last: { data: T | null; error: { message?: string; code?: string } | null } | null = null;
  for (let attempt = 0; attempt < BUSY_READ_ATTEMPTS; attempt++) {
    if (forcedBusyReads > 0) {
      forcedBusyReads -= 1;
      last = { data: null, error: { code: "database_busy", message: "database_busy" } };
    } else if (forcedReadError?.table === table) {
      last = { data: null, error: forcedReadError };
    } else {
      last = await work();
    }
    if (!last.error || !busyFailure(last.error) || attempt === BUSY_READ_ATTEMPTS - 1) return last;
    await sleep(busyBackoffMs(attempt, process.env.NODE_ENV === "test" ? 40 : 500));
  }
  return last ?? { data: null, error: { code: "database_busy", message: "database_busy" } };
}

async function writeWithBusyRetry(work: () => PromiseLike<{ error: { message?: string; code?: string } | null }>) {
  let last: { error: { message?: string; code?: string } | null } = { error: null };
  for (let attempt = 0; attempt < BUSY_WRITE_ATTEMPTS; attempt++) {
    last = await work();
    if (!last.error || !busyFailure(last.error) || attempt === BUSY_WRITE_ATTEMPTS - 1) return last;
    await sleep(busyBackoffMs(attempt, process.env.NODE_ENV === "test" ? 40 : 500));
  }
  return last;
}

function stampEventLater(event: BarnWatchEvent) {
  void persistBarnWatchEvent(event).catch((error) => {
    console.error("[barn-watch] alert state write failed", error && typeof error === "object" && "code" in error ? String((error as { code?: string }).code ?? "") : "", error instanceof Error ? error.message : error);
  });
}

function missingTable(error: { message?: string; code?: string } | null) {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

function missingColumn(error: { message?: string; code?: string } | null) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return error?.code === "42703" || error?.code === "PGRST204" || text.includes("suppressed_reason") || text.includes("alert_action") || text.includes("rollup_");
}

function logReadFailure(table: string, error: { message?: string; code?: string } | null) {
  console.error("[barn-watch] persisted read failed", table, error?.code ?? "unknown", error?.message ?? "unknown error");
}

async function probeTables() {
  if (tablesReady === true) return true;
  if (tablesReady === false && Date.now() < tablesMissingUntil) return false;
  const probed = await readWithBusyRetry("barn_watch_camera_pauses", () => supabase.from("barn_watch_camera_pauses").select("stable_id").limit(1));
  if (probed.error && missingTable(probed.error)) {
    tablesReady = false;
    tablesMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
    return false;
  }
  if (probed.error) {
    logReadFailure("barn_watch_camera_pauses", probed.error);
    throw Object.assign(new Error("barn_watch_camera_pauses read failed"), { code: probed.error.code || (busyFailure(probed.error) ? "database_busy" : "") });
  }
  tablesReady = true;
  return true;
}

export function barnWatchEventControlColumnsReady() {
  return eventColumnsReady !== false;
}

export function resetBarnWatchAlertControl() {
  pauses.clear();
  quiets.clear();
  rollups.clear();
  actions.length = 0;
  labels.length = 0;
  hydrated = false;
  hydrateWait = null;
  labelsHydrated = false;
  tablesReady = null;
  tablesMissingUntil = 0;
  eventColumnsReady = null;
  forcedReadError = null;
  forcedBusyReads = 0;
  forcedLabelWriteError = null;
  nowFn = () => Date.now();
  if (process.env.NODE_ENV === "test") {
    void Promise.all([
      supabase.from("barn_watch_camera_pauses").delete().gte("paused_at", "1970-01-01"),
      supabase.from("barn_watch_quiet_windows").delete().gte("last_tap_at", "1970-01-01"),
      supabase.from("barn_watch_rollup_windows").delete().gte("last_banner_at", "1970-01-01"),
      supabase.from("barn_watch_alert_actions").delete().gte("created_at", "1970-01-01"),
      supabase.from("barn_watch_alert_labels").delete().gte("labeled_at", "1970-01-01"),
    ]).catch(() => undefined);
  }
}

export function forgetBarnWatchAlertControlMemory() {
  pauses.clear();
  quiets.clear();
  rollups.clear();
  actions.length = 0;
  labels.length = 0;
  hydrated = false;
  hydrateWait = null;
  labelsHydrated = false;
  tablesReady = null;
  tablesMissingUntil = 0;
  eventColumnsReady = null;
}

function expirePause(row: CameraPause) {
  if (Date.parse(row.pausedUntil) > nowMs()) return row;
  pauses.delete(cameraKey(row.barnId, row.cameraId));
  void persistPauseDelete(row.barnId, row.cameraId);
  return null;
}

export function cameraPauseState(barnId: string, cameraId: string) {
  const row = pauses.get(cameraKey(barnId, cameraId));
  if (!row) return { pausedUntil: null as string | null, pausedBy: null as string | null };
  const live = expirePause(row);
  if (!live) return { pausedUntil: null, pausedBy: null };
  return { pausedUntil: live.pausedUntil, pausedBy: live.pausedBy };
}

export function parsePauseMinutes(value: unknown, fallback = DEFAULT_PAUSE_MINUTES): PauseMinutes | null {
  if (value == null || value === "") return fallback as PauseMinutes;
  const minutes = Number(value);
  if (!PAUSE_MINUTES.includes(minutes as PauseMinutes)) return null;
  if (minutes > MAX_PAUSE_MINUTES) return null;
  return minutes as PauseMinutes;
}

export function parseAlertAction(value: unknown): AlertActionName | null {
  return value === "cleaning" || value === "normal" || value === "real" || value === "false_alarm" ? value : null;
}

export function parseFalseAlarmLabelReason(value: unknown): FalseAlarmLabelReason | null {
  return typeof value === "string" && (FALSE_ALARM_LABEL_REASONS as readonly string[]).includes(value)
    ? (value as FalseAlarmLabelReason)
    : null;
}

export function parseAlertNote(value: unknown): { ok: true; note: string | null } | { ok: false } {
  if (value == null || value === "") return { ok: true, note: null };
  if (typeof value !== "string") return { ok: false };
  const note = value.trim();
  if (!note) return { ok: true, note: null };
  if (note.length > ALERT_NOTE_MAX) return { ok: false };
  return { ok: true, note };
}

export function parseFalseAlarmNote(value: unknown): { ok: true; note: string | null } | { ok: false } {
  return parseAlertNote(value);
}

function quietMinutesForCount(count: number) {
  if (count <= 1) return QUIET_LADDER_MINUTES[0];
  if (count === 2) return QUIET_LADDER_MINUTES[1];
  if (count === 3) return QUIET_LADDER_MINUTES[2];
  return QUIET_LADDER_MINUTES[3];
}

const ALWAYS_CRITICAL_TYPES = new Set([
  "foaling",
  "foaling_suspected",
  "mare_down_prolonged",
  "foal_watch_offline",
  "test_alert",
]);

function isCriticalEvent(event: { type: string; severity?: string | null }) {
  const severity = String(event.severity ?? "").trim().toLowerCase();
  return severity === "critical" || ALWAYS_CRITICAL_TYPES.has(event.type);
}

function isNonCritical(event: { type: string; severity?: string | null }) {
  return !isCriticalEvent(event);
}

function severityOf(event: { severity?: string | null }) {
  const raw = String(event.severity ?? "warning").trim().toLowerCase();
  if (raw === "warn") return "warning";
  return raw;
}

async function persistPause(row: CameraPause) {
  try {
    if (!(await probeTables())) return;
  } catch {
    return;
  }
  const written = await writeWithBusyRetry(() => supabase.from("barn_watch_camera_pauses").upsert({
    stable_id: row.barnId,
    camera_id: row.cameraId,
    paused_until: row.pausedUntil,
    paused_by: row.pausedBy,
    paused_at: row.pausedAt,
  }, { onConflict: "stable_id,camera_id" }));
  if (written.error && !missingTable(written.error)) {
    console.error("[barn-watch] pause persist failed", written.error.code, written.error.message);
  }
}

async function persistPauseDelete(barnId: string, cameraId: string) {
  try {
    if (!(await probeTables())) return;
  } catch {
    return;
  }
  const written = await writeWithBusyRetry(() => supabase.from("barn_watch_camera_pauses").delete().eq("stable_id", barnId).eq("camera_id", cameraId));
  if (written.error && !missingTable(written.error)) {
    console.error("[barn-watch] pause delete failed", written.error.code, written.error.message);
  }
}

async function persistQuiet(row: QuietWindow) {
  try {
    if (!(await probeTables())) return;
  } catch {
    return;
  }
  const written = await writeWithBusyRetry(() => supabase.from("barn_watch_quiet_windows").upsert({
    stable_id: row.barnId,
    camera_id: row.cameraId,
    event_type: row.eventType,
    quiet_until: row.quietUntil,
    tap_count: row.tapCount,
    last_tap_at: row.lastTapAt,
  }, { onConflict: "stable_id,camera_id,event_type" }));
  if (written.error && !missingTable(written.error)) {
    console.error("[barn-watch] quiet persist failed", written.error.code, written.error.message);
  }
}

async function persistRollup(row: RollupWindow) {
  try {
    if (!(await probeTables())) return;
  } catch {
    return;
  }
  const written = await writeWithBusyRetry(() => supabase.from("barn_watch_rollup_windows").upsert({
    stable_id: row.barnId,
    camera_id: row.cameraId,
    event_type: row.eventType,
    parent_event_id: row.parentEventId,
    rollup_count: row.rollupCount,
    rollup_since: row.rollupSince,
    last_banner_at: row.lastBannerAt,
  }, { onConflict: "stable_id,camera_id,event_type" }));
  if (written.error && !missingTable(written.error)) {
    console.error("[barn-watch] rollup persist failed", written.error.code, written.error.message);
  }
}

async function persistAction(row: AlertActionRow) {
  actions.push(row);
  if (actions.length > ACTION_CAP) actions.splice(0, actions.length - ACTION_CAP);
  try {
    if (!(await probeTables())) return;
  } catch {
    return;
  }
  const written = await writeWithBusyRetry(() => supabase.from("barn_watch_alert_actions").insert({
    id: row.id,
    stable_id: row.barnId,
    camera_id: row.cameraId,
    event_id: row.eventId,
    actor_user_id: row.actorUserId,
    action: row.action,
    detail: row.detail,
    created_at: row.createdAt,
  }));
  if (written.error && !missingTable(written.error)) {
    console.error("[barn-watch] alert action persist failed", written.error.code, written.error.message);
  }
}

export async function writeAlertAction(input: {
  barnId: string;
  cameraId?: string | null;
  eventId?: string | null;
  actorUserId: string | null;
  action: string;
  detail?: Record<string, unknown>;
}) {
  const row: AlertActionRow = {
    id: randomUUID(),
    barnId: input.barnId,
    cameraId: input.cameraId ?? null,
    eventId: input.eventId ?? null,
    actorUserId: input.actorUserId,
    action: input.action,
    detail: input.detail ?? {},
    createdAt: nowIso(),
  };
  await persistAction(row);
  return row;
}

export async function hydrateBarnWatchAlertControl() {
  if (hydrated) return true;
  if (hydrateWait) {
    await hydrateWait;
    return hydrated || tablesReady === false;
  }
  hydrateWait = (async () => {
    try {
      if (!(await probeTables())) {
        hydrated = true;
        return;
      }
      const [pauseRows, quietRows, rollupRows] = await Promise.all([
        readWithBusyRetry<Record<string, unknown>[]>("barn_watch_camera_pauses", () => supabase.from("barn_watch_camera_pauses").select("stable_id,camera_id,paused_until,paused_by,paused_at").limit(LOAD_LIMIT)),
        readWithBusyRetry<Record<string, unknown>[]>("barn_watch_quiet_windows", () => supabase.from("barn_watch_quiet_windows").select("stable_id,camera_id,event_type,quiet_until,tap_count,last_tap_at").limit(LOAD_LIMIT)),
        readWithBusyRetry<Record<string, unknown>[]>("barn_watch_rollup_windows", () => supabase.from("barn_watch_rollup_windows").select("stable_id,camera_id,event_type,parent_event_id,rollup_count,rollup_since,last_banner_at").limit(LOAD_LIMIT)),
      ]);
      if (pauseRows.error) {
        logReadFailure("barn_watch_camera_pauses", pauseRows.error);
        throw Object.assign(new Error("barn_watch_camera_pauses read failed"), { code: pauseRows.error.code || (busyFailure(pauseRows.error) ? "database_busy" : "") });
      }
      if (quietRows.error) {
        logReadFailure("barn_watch_quiet_windows", quietRows.error);
        throw Object.assign(new Error("barn_watch_quiet_windows read failed"), { code: quietRows.error.code || (busyFailure(quietRows.error) ? "database_busy" : "") });
      }
      if (rollupRows.error) {
        logReadFailure("barn_watch_rollup_windows", rollupRows.error);
        throw Object.assign(new Error("barn_watch_rollup_windows read failed"), { code: rollupRows.error.code || (busyFailure(rollupRows.error) ? "database_busy" : "") });
      }
      pauses.clear();
      for (const row of pauseRows.data ?? []) {
        const pause: CameraPause = {
          barnId: String(row.stable_id),
          cameraId: String(row.camera_id),
          pausedUntil: String(row.paused_until),
          pausedBy: row.paused_by ? String(row.paused_by) : null,
          pausedAt: String(row.paused_at ?? row.paused_until),
        };
        if (Date.parse(pause.pausedUntil) > nowMs()) remember(pauses, cameraKey(pause.barnId, pause.cameraId), pause, PAUSE_CAP);
      }
      quiets.clear();
      for (const row of quietRows.data ?? []) {
        const quiet: QuietWindow = {
          barnId: String(row.stable_id),
          cameraId: String(row.camera_id),
          eventType: String(row.event_type),
          quietUntil: String(row.quiet_until),
          tapCount: Number(row.tap_count) || 1,
          lastTapAt: String(row.last_tap_at),
        };
        remember(quiets, typeKey(quiet.barnId, quiet.cameraId, quiet.eventType), quiet, QUIET_CAP);
      }
      rollups.clear();
      for (const row of rollupRows.data ?? []) {
        const rollup: RollupWindow = {
          barnId: String(row.stable_id),
          cameraId: String(row.camera_id),
          eventType: String(row.event_type),
          parentEventId: row.parent_event_id ? String(row.parent_event_id) : null,
          rollupCount: Number(row.rollup_count) || 1,
          rollupSince: String(row.rollup_since),
          lastBannerAt: String(row.last_banner_at),
        };
        remember(rollups, typeKey(rollup.barnId, rollup.cameraId, rollup.eventType), rollup, ROLLUP_CAP);
      }
      pruneControlMemory();
      hydrated = true;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: string }).code ?? "") : "";
      const busy = isDatabaseBusy(error) || code === "database_busy";
      console.error("[barn-watch] alert control load failed; alerts will not be suppressed", busy ? "database_busy" : code, error instanceof Error ? error.message : error);
      hydrated = false;
    }
  })();
  try {
    await hydrateWait;
  } finally {
    hydrateWait = null;
  }
  return hydrated || tablesReady === false;
}

export async function startCameraPause(input: {
  barnId: string;
  cameraId: string;
  minutes: PauseMinutes;
  userId: string | null;
  source: string;
}) {
  await hydrateBarnWatchAlertControl();
  const pausedAt = nowIso();
  const pausedUntil = new Date(nowMs() + input.minutes * 60_000).toISOString();
  const row: CameraPause = {
    barnId: input.barnId,
    cameraId: input.cameraId,
    pausedUntil,
    pausedBy: input.userId,
    pausedAt,
  };
  remember(pauses, cameraKey(input.barnId, input.cameraId), row, PAUSE_CAP);
  await persistPause(row);
  await writeAlertAction({
    barnId: input.barnId,
    cameraId: input.cameraId,
    actorUserId: input.userId,
    action: "pause",
    detail: { minutes: input.minutes, pausedUntil, source: input.source },
  });
  return cameraPauseState(input.barnId, input.cameraId);
}

export async function clearCameraPause(input: {
  barnId: string;
  cameraId: string;
  userId: string | null;
}) {
  await hydrateBarnWatchAlertControl();
  pauses.delete(cameraKey(input.barnId, input.cameraId));
  await persistPauseDelete(input.barnId, input.cameraId);
  await writeAlertAction({
    barnId: input.barnId,
    cameraId: input.cameraId,
    actorUserId: input.userId,
    action: "resume",
    detail: {},
  });
  return cameraPauseState(input.barnId, input.cameraId);
}

function nextQuietWindow(barnId: string, cameraId: string, eventType: string) {
  const key = typeKey(barnId, cameraId, eventType);
  const previous = quiets.get(key);
  const now = nowMs();
  let tapCount = 1;
  if (previous && now - Date.parse(previous.lastTapAt) <= QUIET_TAP_WINDOW_MS) {
    tapCount = previous.tapCount + 1;
  }
  const minutes = quietMinutesForCount(tapCount);
  const row: QuietWindow = {
    barnId,
    cameraId,
    eventType,
    quietUntil: new Date(now + minutes * 60_000).toISOString(),
    tapCount,
    lastTapAt: new Date(now).toISOString(),
  };
  remember(quiets, key, row, QUIET_CAP);
  return { row, minutes };
}

export function quietState(barnId: string, cameraId: string, eventType: string) {
  const row = quiets.get(typeKey(barnId, cameraId, eventType));
  if (!row) return null;
  return row;
}

function quietActive(barnId: string, cameraId: string, eventType: string) {
  const row = quiets.get(typeKey(barnId, cameraId, eventType));
  if (!row) return false;
  return Date.parse(row.quietUntil) > nowMs();
}

function formatClock(iso: string, timeZone: string) {
  try {
    return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone }).format(new Date(iso));
  } catch {
    return iso.slice(11, 16);
  }
}

export function rollupLabelFor(event: BarnWatchEvent) {
  const count = event.rollupCount ?? 1;
  if (count <= 1) return null;
  const since = event.rollupSince || event.at;
  return `x ${count} since ${formatClock(since, cameraTimezone(event.barnId, event.cameraId))}`;
}

function attachRollup(event: BarnWatchEvent, parent: BarnWatchEvent | null, window: RollupWindow) {
  window.rollupCount += 1;
  event.suppressedReason = "rolled_up";
  event.rollupParentId = parent?.id ?? window.parentEventId;
  event.rollupCount = window.rollupCount;
  event.rollupSince = window.rollupSince;
  if (parent) {
    parent.rollupCount = window.rollupCount;
    parent.rollupSince = window.rollupSince;
    stampEventLater(parent);
  }
  void persistRollup(window);
  stampEventLater(event);
}

export async function decideBarnWatchDelivery(event: BarnWatchEvent): Promise<DeliveryDecision> {
  await hydrateBarnWatchMonitor();
  if (!event.test && !isBarnWideWatchEvent(event) && !cameraAutomaticAlertsAllowed(event.barnId, event.cameraId)) {
    event.suppressedReason = "watch_mode";
    stampEventLater(event);
    return { notify: false, mode: "suppress", suppressedReason: "watch_mode", rollupParentId: null };
  }
  pruneControlMemory();
  const loaded = await hydrateBarnWatchAlertControl();
  if (!loaded && tablesReady !== false) {
    return { notify: true, mode: "full", suppressedReason: null, rollupParentId: null };
  }

  const pause = cameraPauseState(event.barnId, event.cameraId);
  const paused = Boolean(pause.pausedUntil);
  const critical = isCriticalEvent(event);

  if (NEVER_PAUSE_TYPES.has(event.type) || event.type === "foal_watch_offline") {
    return { notify: true, mode: "full", suppressedReason: null, rollupParentId: null };
  }

  if (critical) {
    if (paused && event.type === "down_long") {
      return { notify: true, mode: "pause_push", suppressedReason: null, rollupParentId: null };
    }
    return { notify: true, mode: "full", suppressedReason: null, rollupParentId: null };
  }

  if (paused && PAUSE_TYPES.has(event.type)) {
    event.suppressedReason = "paused";
    stampEventLater(event);
    return { notify: false, mode: "suppress", suppressedReason: "paused", rollupParentId: null };
  }

  if (quietActive(event.barnId, event.cameraId, event.type) && isNonCritical(event)) {
    event.suppressedReason = "quieted";
    stampEventLater(event);
    return { notify: false, mode: "suppress", suppressedReason: "quieted", rollupParentId: null };
  }

  const severity = severityOf(event);
  if (ROLLUP_TYPES.has(event.type) && (severity === "warning" || severity === "info") && event.type !== "down_long") {
    const key = typeKey(event.barnId, event.cameraId, event.type);
    const window = rollups.get(key);
    if (window && nowMs() - Date.parse(window.lastBannerAt) < ROLLUP_WINDOW_MS) {
      if (window.parentEventId === event.id) {
        return { notify: true, mode: "full", suppressedReason: null, rollupParentId: null };
      }
      const parent = window.parentEventId ? barnWatchEventById(window.parentEventId) : null;
      attachRollup(event, parent, window);
      return { notify: false, mode: "suppress", suppressedReason: "rolled_up", rollupParentId: window.parentEventId };
    }
    const started: RollupWindow = {
      barnId: event.barnId,
      cameraId: event.cameraId,
      eventType: event.type,
      parentEventId: event.id,
      rollupCount: 1,
      rollupSince: event.at || nowIso(),
      lastBannerAt: nowIso(),
    };
    remember(rollups, key, started, ROLLUP_CAP);
    event.rollupCount = 1;
    event.rollupSince = started.rollupSince;
    void persistRollup(started);
    stampEventLater(event);
  }

  return { notify: true, mode: "full", suppressedReason: null, rollupParentId: null };
}

async function eventHasSnapshot(event: BarnWatchEvent) {
  const { eventHasDurableSnapshot } = require("./barnWatchFeedback") as typeof import("./barnWatchFeedback");
  return eventHasDurableSnapshot(event.barnId, event.id);
}

function stampLabelOnEvent(row: AlertLabelRow) {
  const event = barnWatchEventById(row.eventId);
  if (!event) return;
  if (row.reason) event.feedbackReason = row.reason;
  event.feedbackNote = row.note;
  event.feedbackAction = row.action;
  event.feedbackBy = row.userId;
  event.feedbackAt = row.at;
}

function snapshotRefFor(event: BarnWatchEvent, hasSnapshot: boolean) {
  if (!hasSnapshot) return null;
  const { snapshotPathForEvent } = require("./barnWatchFeedback") as typeof import("./barnWatchFeedback");
  return snapshotPathForEvent(event.barnId, event.id);
}

async function persistAlertLabel(row: AlertLabelRow) {
  labels.push(row);
  if (labels.length > LABEL_CAP) labels.splice(0, labels.length - LABEL_CAP);
  stampLabelOnEvent(row);
  try {
    if (forcedLabelWriteError) {
      console.error("[barn-watch] alert label persist failed", forcedLabelWriteError.code ?? "unknown", forcedLabelWriteError.message);
      return false;
    }
    const written = await writeWithBusyRetry(() => supabase.from("barn_watch_alert_labels").insert({
      id: row.id,
      event_id: row.eventId,
      stable_id: row.barnId,
      camera_id: row.cameraId,
      event_type: row.type,
      action: row.action,
      reason: row.reason,
      note: row.note,
      user_id: row.userId,
      labeled_at: row.at,
      has_snapshot: row.hasSnapshot,
      snapshot_ref: row.snapshotRef,
    }));
    if (written.error && missingColumn(written.error) && row.action === "false_alarm" && row.reason) {
      const fallback = await writeWithBusyRetry(() => supabase.from("barn_watch_alert_labels").insert({
        id: row.id,
        event_id: row.eventId,
        stable_id: row.barnId,
        camera_id: row.cameraId,
        event_type: row.type,
        reason: row.reason,
        note: row.note,
        user_id: row.userId,
        labeled_at: row.at,
        has_snapshot: row.hasSnapshot,
      }));
      if (fallback.error) {
        console.error("[barn-watch] alert label persist failed", fallback.error.code ?? "unknown", fallback.error.message);
        return false;
      }
      return true;
    }
    if (written.error) {
      console.error("[barn-watch] alert label persist failed", written.error.code ?? "unknown", written.error.message);
      return false;
    }
    return true;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: string }).code ?? "") : "";
    console.error("[barn-watch] alert label persist failed", code || "unknown", error instanceof Error ? error.message : error);
    return false;
  }
}

export async function hydrateBarnWatchAlertLabels() {
  if (labelsHydrated) {
    for (const row of labels) stampLabelOnEvent(row);
    return true;
  }
  let loaded = await readWithBusyRetry<Record<string, unknown>[]>("barn_watch_alert_labels", () =>
    supabase.from("barn_watch_alert_labels").select("id,event_id,stable_id,camera_id,event_type,action,reason,note,user_id,labeled_at,has_snapshot,snapshot_ref").order("labeled_at", { ascending: true }).limit(LOAD_LIMIT),
  );
  if (loaded.error && missingColumn(loaded.error)) {
    loaded = await readWithBusyRetry<Record<string, unknown>[]>("barn_watch_alert_labels", () =>
      supabase.from("barn_watch_alert_labels").select("id,event_id,stable_id,camera_id,event_type,reason,note,user_id,labeled_at,has_snapshot").order("labeled_at", { ascending: true }).limit(LOAD_LIMIT),
    ) as typeof loaded;
  }
  if (loaded.error) {
    if (!missingTable(loaded.error)) {
      logReadFailure("barn_watch_alert_labels", loaded.error);
    }
    return labels.length > 0;
  }
  labels.length = 0;
  for (const row of loaded.data ?? []) {
    const action = parseAlertAction(row.action) ?? (row.reason ? "false_alarm" : null);
    if (!action) continue;
    const reason = row.reason ? parseFalseAlarmLabelReason(row.reason) : null;
    if (action === "false_alarm" && !reason) continue;
    const label: AlertLabelRow = {
      id: String(row.id),
      eventId: String(row.event_id),
      barnId: String(row.stable_id),
      cameraId: String(row.camera_id),
      type: String(row.event_type),
      action,
      reason,
      note: row.note ? String(row.note) : null,
      userId: String(row.user_id),
      at: String(row.labeled_at),
      hasSnapshot: Boolean(row.has_snapshot),
      snapshotRef: row.snapshot_ref ? String(row.snapshot_ref) : null,
    };
    labels.push(label);
    stampLabelOnEvent(label);
  }
  if (labels.length > LABEL_CAP) labels.splice(0, labels.length - LABEL_CAP);
  labelsHydrated = true;
  return true;
}

export async function listBarnWatchAlertLabels(barnId: string) {
  await hydrateBarnWatchAlertLabels();
  const { snapshotPathForEvent } = require("./barnWatchFeedback") as typeof import("./barnWatchFeedback");
  return labels
    .filter((row) => row.barnId === barnId)
    .slice()
    .reverse()
    .map((row) => ({
      id: row.id,
      eventId: row.eventId,
      barnId: row.barnId,
      cameraId: row.cameraId,
      type: row.type,
      action: row.action,
      reason: row.reason,
      note: row.note,
      userId: row.userId,
      at: row.at,
      hasSnapshot: row.hasSnapshot,
      snapshotUrl: row.hasSnapshot ? (row.snapshotRef || snapshotPathForEvent(row.barnId, row.eventId)) : null,
    }));
}

export function barnWatchAlertLabelsCsv(rows: Awaited<ReturnType<typeof listBarnWatchAlertLabels>>) {
  const header = ["id", "eventId", "barnId", "cameraId", "type", "action", "reason", "note", "userId", "at", "hasSnapshot", "snapshotUrl"];
  const escape = (value: unknown) => {
    let text = value == null ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [header.join(","), ...rows.map((row) => header.map((key) => escape(row[key as keyof typeof row])).join(","))].join("\n") + "\n";
}

async function feedTuning(event: BarnWatchEvent, userId: string, action: AlertActionName) {
  if (action === "false_alarm") return;
  if (action === "real") {
    await recordFeedback({
      barnId: event.barnId,
      eventId: event.id,
      userId,
      label: "real",
      reason: null,
      note: "alert action real",
    });
    return;
  }
  await recordFeedback({
    barnId: event.barnId,
    eventId: event.id,
    userId,
    label: "false_alarm",
    reason: "chores",
    note: `alert action ${action}`,
  });
}

async function acknowledgeAlert(event: BarnWatchEvent, userId: string, action: string) {
  const { acknowledgeStagedEvent } = require("./barnWatchEscalation") as typeof import("./barnWatchEscalation");
  await acknowledgeStagedEvent(event.id, "app", userId);
  markBarnWatchEventAcked(event.id, userId);
  event.alertAction = action;
  event.alertActionBy = userId;
  event.alertActionAt = nowIso();
  stampEventLater(event);
}

export async function applyAlertAction(input: {
  barnId: string;
  eventId: string;
  userId: string;
  action: AlertActionName;
  pauseMinutes?: PauseMinutes;
  reason?: FalseAlarmLabelReason;
  note?: string | null;
}) {
  await hydrateBarnWatchAlertControl();
  const event = barnWatchEventById(input.eventId);
  if (!event || event.barnId !== input.barnId) return null;
  await acknowledgeAlert(event, input.userId, input.action);
  await feedTuning(event, input.userId, input.action);

  let pause = cameraPauseState(event.barnId, event.cameraId);
  let quiet: QuietWindow | null = quietState(event.barnId, event.cameraId, event.type);
  let labelSaved = false;

  if (input.action === "cleaning") {
    const minutes = input.pauseMinutes ?? DEFAULT_PAUSE_MINUTES;
    pause = await startCameraPause({
      barnId: event.barnId,
      cameraId: event.cameraId,
      minutes,
      userId: input.userId,
      source: "cleaning",
    });
  }

  if ((input.action === "normal" || input.action === "false_alarm") && !isCriticalEvent(event)) {
    const next = nextQuietWindow(event.barnId, event.cameraId, event.type);
    quiet = next.row;
    await persistQuiet(next.row);
  }

  const note = input.note ?? null;
  if ((input.action === "false_alarm" && input.reason) || note) {
    const hasSnapshot = await eventHasSnapshot(event);
    labelSaved = await persistAlertLabel({
      id: randomUUID(),
      eventId: event.id,
      barnId: event.barnId,
      cameraId: event.cameraId,
      type: event.type,
      action: input.action,
      reason: input.action === "false_alarm" ? input.reason ?? null : null,
      note,
      userId: input.userId,
      at: event.alertActionAt || nowIso(),
      hasSnapshot,
      snapshotRef: snapshotRefFor(event, hasSnapshot),
    });
  }

  await writeAlertAction({
    barnId: event.barnId,
    cameraId: event.cameraId,
    eventId: event.id,
    actorUserId: input.userId,
    action: input.action,
    detail: {
      type: event.type,
      severity: event.severity ?? null,
      pauseMinutes: input.action === "cleaning" ? (input.pauseMinutes ?? DEFAULT_PAUSE_MINUTES) : null,
      quietUntil: quiet?.quietUntil ?? null,
      tapCount: quiet?.tapCount ?? null,
      reason: input.action === "false_alarm" ? input.reason ?? null : null,
      note,
      labelSaved: input.action === "false_alarm" || Boolean(note) ? labelSaved : null,
    },
  });

  return {
    eventId: event.id,
    cameraId: event.cameraId,
    type: event.type,
    action: input.action,
    actionBy: input.userId,
    actionAt: event.alertActionAt,
    acknowledged: true,
    pausedUntil: pause.pausedUntil,
    pausedBy: pause.pausedBy,
    quietUntil: quiet && Date.parse(quiet.quietUntil) > nowMs() ? quiet.quietUntil : null,
    quietTapCount: quiet?.tapCount ?? 0,
    reason: input.action === "false_alarm" ? input.reason ?? null : null,
    note,
    feedbackReason: event.feedbackReason ?? null,
    feedbackNote: event.feedbackNote ?? null,
    feedbackAction: event.feedbackAction ?? null,
    feedbackBy: event.feedbackBy ?? null,
    feedbackAt: event.feedbackAt ?? null,
  };
}

/** Store a follow-up note on an alert that already has an action. No pause, quiet, ack, or training write. */
export async function saveAlertNote(input: {
  barnId: string;
  eventId: string;
  userId: string;
  note: string;
}) {
  await hydrateBarnWatchAlertControl();
  await hydrateBarnWatchAlertLabels();
  const event = barnWatchEventById(input.eventId);
  if (!event || event.barnId !== input.barnId) return null;
  const action = parseAlertAction(event.alertAction);
  if (action !== "cleaning" && action !== "normal" && action !== "real") {
    return { error: "action_required" as const };
  }
  const at = nowIso();
  const hasSnapshot = await eventHasSnapshot(event);
  await persistAlertLabel({
    id: randomUUID(),
    eventId: event.id,
    barnId: event.barnId,
    cameraId: event.cameraId,
    type: event.type,
    action,
    reason: null,
    note: input.note,
    userId: input.userId,
    at,
    hasSnapshot,
    snapshotRef: snapshotRefFor(event, hasSnapshot),
  });
  return {
    eventId: event.id,
    cameraId: event.cameraId,
    type: event.type,
    action,
    actionBy: event.alertActionBy ?? null,
    actionAt: event.alertActionAt ?? null,
    acknowledged: Boolean(event.acknowledgedAt),
    note: input.note,
    feedbackReason: event.feedbackReason ?? null,
    feedbackNote: event.feedbackNote ?? input.note,
    feedbackAction: event.feedbackAction ?? action,
    feedbackBy: event.feedbackBy ?? input.userId,
    feedbackAt: event.feedbackAt ?? at,
  };
}

export async function clearNonCriticalAlerts(input: {
  barnId: string;
  cameraId?: string | null;
  userId: string;
}) {
  await hydrateBarnWatchAlertControl();
  const cleared: string[] = [];
  const skippedCritical: string[] = [];
  for (const event of barnWatchEventsForBarn(input.barnId)) {
    if (input.cameraId && event.cameraId !== input.cameraId) continue;
    if (event.acknowledgedAt || event.resolvedAt) continue;
    if (event.suppressedReason) continue;
    if (isCriticalEvent(event)) {
      skippedCritical.push(event.id);
      continue;
    }
    await acknowledgeAlert(event, input.userId, "clear_all");
    cleared.push(event.id);
  }
  await writeAlertAction({
    barnId: input.barnId,
    cameraId: input.cameraId ?? null,
    actorUserId: input.userId,
    action: "clear_all",
    detail: { cleared, skippedCritical, cameraId: input.cameraId ?? null },
  });
  return { cleared, skippedCritical, cameraId: input.cameraId ?? null };
}

export function monitoringPauseFields(barnId: string, cameraId: string) {
  return cameraPauseState(barnId, cameraId);
}

export function cameraNameFor(barnId: string, cameraId: string) {
  return cameraForBarn(barnId, cameraId)?.name ?? cameraId;
}

export { missingColumn as barnWatchAlertControlMissingColumn };
