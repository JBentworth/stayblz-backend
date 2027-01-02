/**
 * Restart-safe Barn Watch camera monitoring, settings audit, and daily test schedules.
 * Memory stays the live cache. Postgres is written when the monitoring table exists.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import type { CameraMonitoring } from "./barnWatchMonitor";

export type SettingsAuditRow = {
  id: string;
  barnId: string;
  cameraId: string | null;
  actorUserId: string | null;
  source: string;
  oldValue: unknown;
  newValue: unknown;
  createdAt: string;
};

type TestScheduleRow = {
  enabled: boolean;
  time: string;
  timezone: string;
  lastRunDay: string | null;
};

const audits: SettingsAuditRow[] = [];
const AUDIT_CAP = 2000;
let monitoringReady: boolean | null = null;
let extraColumnsReady: boolean | null = null;
let profileColumnReady: boolean | null = null;
let auditReady: boolean | null = null;
let scheduleReady: boolean | null = null;
let monitoringMissingUntil = 0;
let auditMissingUntil = 0;
let scheduleMissingUntil = 0;
let resetWait: Promise<void> = Promise.resolve();
let forcedReadError: string | null = null;
let forcedProbeError: { table: string; code?: string; message: string } | null = null;
const MISSING_TABLE_RETRY_MS = process.env.NODE_ENV === "test" ? 40 : 30_000;

export function forceBarnWatchSettingsReadError(table: string | null) {
  if (process.env.NODE_ENV !== "test") return;
  forcedReadError = table;
}

export function forceBarnWatchSettingsProbeError(error: { table: string; code?: string; message: string } | null) {
  if (process.env.NODE_ENV !== "test") return;
  forcedProbeError = error;
}

function readFailed(table: string, error: { message?: string; code?: string } | null) {
  const forced = forcedReadError === table;
  if (!forced && !error) return false;
  const code = forced ? "forced_test_read_error" : error?.code || "read_failed";
  console.error("[barn-watch] persisted read failed", table, code, forced ? "forced test read error" : error?.message ?? "unknown error");
  return true;
}

function monitoringReadError(error: { message?: string; code?: string } | null) {
  const code = error?.code || (forcedReadError === "barn_watch_monitoring" ? "forced_test_read_error" : "read_failed");
  return Object.assign(new Error("barn_watch_monitoring read failed"), { code });
}

function missingTable(error: { message?: string; code?: string } | null) {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

function probeError(table: string) {
  if (forcedProbeError?.table !== table) return null;
  return { code: forcedProbeError.code, message: forcedProbeError.message };
}

function missingColumn(error: { message?: string; code?: string } | null) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return text.includes("watchdog_enabled") || text.includes("severity_overrides") || text.includes("updated_by") || text.includes("profile") || error?.code === "42703" || error?.code === "PGRST204";
}

function missingProfileColumn(error: { message?: string; code?: string } | null) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return text.includes("profile") || error?.code === "42703" || error?.code === "PGRST204";
}

async function probeMonitoring() {
  if (forcedReadError === "barn_watch_monitoring") {
    readFailed("barn_watch_monitoring", null);
    throw monitoringReadError(null);
  }
  if (!forcedProbeError && monitoringReady === true) return true;
  if (monitoringReady === false && Date.now() < monitoringMissingUntil) return false;
  const forced = probeError("barn_watch_monitoring");
  const probed = forced ? { error: forced } : await supabase.from("barn_watch_monitoring").select("stable_id").limit(1);
  const error = probed.error;
  if (error && missingTable(error)) {
    monitoringReady = false;
    extraColumnsReady = false;
    profileColumnReady = false;
    monitoringMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
    return false;
  }
  if (error) {
    readFailed("barn_watch_monitoring", error);
    throw monitoringReadError(error);
  }
  monitoringReady = true;
  if (extraColumnsReady !== true) {
    const extra = await supabase.from("barn_watch_monitoring").select("watchdog_enabled,severity_overrides,updated_by").limit(1);
    if (extra.error && missingColumn(extra.error)) extraColumnsReady = false;
    else if (extra.error && missingTable(extra.error)) extraColumnsReady = false;
    else if (extra.error) {
      readFailed("barn_watch_monitoring", extra.error);
      throw monitoringReadError(extra.error);
    } else extraColumnsReady = true;
  }
  if (profileColumnReady === null) {
    const profile = await supabase.from("barn_watch_monitoring").select("profile").limit(1);
    if (profile.error && (missingProfileColumn(profile.error) || missingTable(profile.error))) profileColumnReady = false;
    else if (profile.error) {
      readFailed("barn_watch_monitoring", profile.error);
      throw new Error("barn_watch_monitoring read failed");
    } else profileColumnReady = true;
  }
  return monitoringReady;
}

async function probeAudit() {
  if (auditReady === true) return true;
  if (auditReady === false && Date.now() < auditMissingUntil) return false;
  const forced = probeError("barn_watch_settings_audit");
  const probed = forced ? { error: forced } : await supabase.from("barn_watch_settings_audit").select("id").limit(1);
  const error = probed.error;
  if (error && missingTable(error)) {
    auditReady = false;
    auditMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
    return false;
  }
  if (error) {
    readFailed("barn_watch_settings_audit", error);
    throw new Error("barn_watch_settings_audit read failed");
  }
  auditReady = true;
  return true;
}

async function probeSchedules() {
  if (forcedReadError === "barn_watch_test_schedules") {
    readFailed("barn_watch_test_schedules", null);
    throw new Error("barn_watch_test_schedules read failed");
  }
  if (scheduleReady === true) return true;
  if (scheduleReady === false && Date.now() < scheduleMissingUntil) return false;
  const forced = probeError("barn_watch_test_schedules");
  const probed = forced ? { error: forced } : await supabase.from("barn_watch_test_schedules").select("stable_id").limit(1);
  const error = probed.error;
  if (error && missingTable(error)) {
    scheduleReady = false;
    scheduleMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
    return false;
  }
  if (error) {
    readFailed("barn_watch_test_schedules", error);
    throw new Error("barn_watch_test_schedules read failed");
  }
  scheduleReady = true;
  return true;
}

async function truncateTables() {
  if (await probeMonitoring()) {
    await supabase.from("barn_watch_monitoring").delete().neq("camera_id", "");
  }
  if (await probeAudit()) {
    await supabase.from("barn_watch_settings_audit").delete().neq("source", "");
  }
  if (await probeSchedules()) {
    await supabase.from("barn_watch_test_schedules").delete().neq("stable_id", "00000000-0000-4000-8000-000000000000");
  }
}

export function resetBarnWatchSettingsStore() {
  audits.length = 0;
  monitoringReady = null;
  extraColumnsReady = null;
  profileColumnReady = null;
  auditReady = null;
  scheduleReady = null;
  monitoringMissingUntil = 0;
  auditMissingUntil = 0;
  scheduleMissingUntil = 0;
  forcedReadError = null;
  forcedProbeError = null;
  if (process.env.NODE_ENV === "test") {
    resetWait = truncateTables().catch(() => undefined);
  }
}

export function forgetBarnWatchSettingsMemory() {
  audits.length = 0;
  monitoringReady = null;
  extraColumnsReady = null;
  profileColumnReady = null;
  auditReady = null;
  scheduleReady = null;
  monitoringMissingUntil = 0;
  auditMissingUntil = 0;
  scheduleMissingUntil = 0;
  forcedReadError = null;
  forcedProbeError = null;
}

function monitoringPayload(barnId: string, cameraId: string, next: CameraMonitoring, actorUserId: string | null) {
  const row: Record<string, unknown> = {
    stable_id: barnId,
    camera_id: cameraId,
    mode: next.mode,
    sensitivity: next.sensitivity,
    threshold: next.threshold,
    timezone: next.timezone,
    schedule: next.schedule,
    zones: next.zones,
    recipients: next.recipients,
    updated_at: new Date().toISOString(),
  };
  if (extraColumnsReady !== false) {
    row.watchdog_enabled = next.watchdogEnabled;
    row.severity_overrides = next.severityOverrides ?? {};
    row.updated_by = actorUserId;
  }
  if (profileColumnReady) row.profile = next.profile ?? null;
  return row;
}

export async function persistMonitoringRow(
  barnId: string,
  cameraId: string,
  next: CameraMonitoring,
  actorUserId: string | null = null,
) {
  await resetWait;
  if (!(await probeMonitoring())) return false;
  const payload = monitoringPayload(barnId, cameraId, next, actorUserId);
  const written = await supabase.from("barn_watch_monitoring").upsert(payload, { onConflict: "stable_id,camera_id" });
  if (written.error && missingColumn(written.error)) {
    if (extraColumnsReady !== false && /watchdog_enabled|severity_overrides|updated_by/i.test(written.error.message ?? "")) extraColumnsReady = false;
    if (profileColumnReady && /profile/i.test(written.error.message ?? "")) profileColumnReady = false;
    if (!/watchdog_enabled|severity_overrides|updated_by|profile/i.test(written.error.message ?? "")) {
      extraColumnsReady = extraColumnsReady ? false : extraColumnsReady;
      profileColumnReady = false;
    }
    const retry = await supabase.from("barn_watch_monitoring").upsert(monitoringPayload(barnId, cameraId, next, actorUserId), {
      onConflict: "stable_id,camera_id",
    });
    return !retry.error;
  }
  return !written.error;
}

export async function insertMonitoringDefault(
  barnId: string,
  cameraId: string,
  next: CameraMonitoring,
) {
  await resetWait;
  if (!(await probeMonitoring())) return { inserted: false, row: null as Record<string, unknown> | null };
  const payload = monitoringPayload(barnId, cameraId, next, null);
  const written = await supabase
    .from("barn_watch_monitoring")
    .upsert(payload, { onConflict: "stable_id,camera_id", ignoreDuplicates: true })
    .select("*");
  if (written.error && missingColumn(written.error)) {
    if (/watchdog_enabled|severity_overrides|updated_by/i.test(written.error.message ?? "")) extraColumnsReady = false;
    if (/profile/i.test(written.error.message ?? "")) profileColumnReady = false;
    if (!/watchdog_enabled|severity_overrides|updated_by|profile/i.test(written.error.message ?? "")) {
      extraColumnsReady = extraColumnsReady ? false : extraColumnsReady;
      profileColumnReady = false;
    }
    const retry = await supabase
      .from("barn_watch_monitoring")
      .upsert(monitoringPayload(barnId, cameraId, next, null), { onConflict: "stable_id,camera_id", ignoreDuplicates: true })
      .select("*");
    if (retry.error) {
      readFailed("barn_watch_monitoring", retry.error);
      throw new Error("barn_watch_monitoring default insert failed");
    }
    const inserted = Array.isArray(retry.data) ? retry.data[0] : retry.data;
    return { inserted: Boolean(inserted), row: (inserted ?? null) as Record<string, unknown> | null };
  }
  if (written.error) {
    readFailed("barn_watch_monitoring", written.error);
    throw new Error("barn_watch_monitoring default insert failed");
  }
  const inserted = Array.isArray(written.data) ? written.data[0] : written.data;
  if (inserted) return { inserted: true, row: inserted as Record<string, unknown> };
  const existing = extraColumnsReady !== false
    ? await supabase.from("barn_watch_monitoring").select(`stable_id,camera_id,mode,sensitivity,threshold,timezone,schedule,zones,recipients,watchdog_enabled,severity_overrides,updated_by,updated_at${profileColumnReady ? ",profile" : ""}`).eq("stable_id", barnId).eq("camera_id", cameraId).maybeSingle()
    : await supabase.from("barn_watch_monitoring").select(`stable_id,camera_id,mode,sensitivity,threshold,timezone,schedule,zones,recipients,updated_at${profileColumnReady ? ",profile" : ""}`).eq("stable_id", barnId).eq("camera_id", cameraId).maybeSingle();
  if (existing.error) {
    readFailed("barn_watch_monitoring", existing.error);
    throw monitoringReadError(existing.error);
  }
  return { inserted: false, row: (existing.data ?? null) as Record<string, unknown> | null };
}

export async function loadMonitoringRows() {
  await resetWait;
  if (!(await probeMonitoring())) return [] as Record<string, unknown>[];
  if (forcedReadError === "barn_watch_monitoring") {
    readFailed("barn_watch_monitoring", null);
    throw monitoringReadError(null);
  }
  const extra = extraColumnsReady !== false ? ",watchdog_enabled,severity_overrides,updated_by" : "";
  const profile = profileColumnReady ? ",profile" : "";
  const full = await supabase.from("barn_watch_monitoring").select(`stable_id,camera_id,mode,sensitivity,threshold,timezone,schedule,zones,recipients,updated_at${extra}${profile}`);
  if (!full.error) {
    if (extra) extraColumnsReady = true;
    return (full.data ?? []) as unknown as Record<string, unknown>[];
  }
  if (missingColumn(full.error)) {
    if (/profile/i.test(full.error.message ?? "")) profileColumnReady = false;
    else extraColumnsReady = false;
    const retryExtra = extraColumnsReady !== false ? ",watchdog_enabled,severity_overrides,updated_by" : "";
    const retryProfile = profileColumnReady ? ",profile" : "";
    const basic = await supabase.from("barn_watch_monitoring").select(`stable_id,camera_id,mode,sensitivity,threshold,timezone,schedule,zones,recipients,updated_at${retryExtra}${retryProfile}`);
    if (basic.error) {
      readFailed("barn_watch_monitoring", basic.error);
      throw monitoringReadError(basic.error);
    }
    return (basic.data ?? []) as unknown as Record<string, unknown>[];
  }
  readFailed("barn_watch_monitoring", full.error);
  throw monitoringReadError(full.error);
}

export async function writeSettingsAudit(input: {
  barnId: string;
  cameraId: string | null;
  actorUserId: string | null;
  source: string;
  oldValue: unknown;
  newValue: unknown;
}) {
  const row: SettingsAuditRow = {
    id: randomUUID(),
    barnId: input.barnId,
    cameraId: input.cameraId,
    actorUserId: input.actorUserId,
    source: input.source,
    oldValue: input.oldValue,
    newValue: input.newValue,
    createdAt: new Date().toISOString(),
  };
  audits.push(row);
  if (audits.length > AUDIT_CAP) audits.splice(0, audits.length - AUDIT_CAP);
  await resetWait;
  if (!(await probeAudit())) return row;
  await supabase.from("barn_watch_settings_audit").insert({
    id: row.id,
    stable_id: row.barnId,
    camera_id: row.cameraId,
    actor_user_id: row.actorUserId,
    source: row.source,
    old_value: row.oldValue,
    new_value: row.newValue,
    created_at: row.createdAt,
  });
  return row;
}

export async function settingsAuditFor(barnId: string, cameraId?: string) {
  await resetWait;
  if (await probeAudit()) {
    let query = supabase
      .from("barn_watch_settings_audit")
      .select("id,stable_id,camera_id,actor_user_id,source,old_value,new_value,created_at")
      .eq("stable_id", barnId)
      .order("created_at", { ascending: false })
      .limit(100);
    if (cameraId) query = query.eq("camera_id", cameraId);
    const { data, error } = await query;
    if (!error) {
      return (data ?? []).map((row) => ({
        id: String(row.id),
        barnId: String(row.stable_id),
        cameraId: row.camera_id ? String(row.camera_id) : null,
        actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
        source: String(row.source),
        oldValue: row.old_value ?? null,
        newValue: row.new_value ?? null,
        createdAt: String(row.created_at),
      }));
    }
  }
  return audits
    .filter((row) => row.barnId === barnId && (!cameraId || row.cameraId === cameraId))
    .slice()
    .reverse();
}

export async function persistTestSchedule(barnId: string, schedule: TestScheduleRow) {
  await resetWait;
  if (!(await probeSchedules())) return false;
  const written = await supabase.from("barn_watch_test_schedules").upsert({
    stable_id: barnId,
    enabled: schedule.enabled,
    time_hhmm: schedule.time,
    timezone: schedule.timezone,
    last_run_day: schedule.lastRunDay,
    updated_at: new Date().toISOString(),
  }, { onConflict: "stable_id" });
  return !written.error;
}

export async function loadTestSchedules() {
  await resetWait;
  if (!(await probeSchedules())) return [] as { barnId: string; enabled: boolean; time: string; timezone: string; lastRunDay: string | null }[];
  if (forcedReadError === "barn_watch_test_schedules") {
    readFailed("barn_watch_test_schedules", null);
    throw new Error("barn_watch_test_schedules read failed");
  }
  const { data, error } = await supabase.from("barn_watch_test_schedules").select("stable_id,enabled,time_hhmm,timezone,last_run_day");
  if (error) {
    readFailed("barn_watch_test_schedules", error);
    throw new Error("barn_watch_test_schedules read failed");
  }
  return (data ?? []).map((row) => ({
    barnId: String(row.stable_id),
    enabled: row.enabled === true,
    time: typeof row.time_hhmm === "string" ? row.time_hhmm : "20:00",
    timezone: typeof row.timezone === "string" ? row.timezone : "America/Denver",
    lastRunDay: typeof row.last_run_day === "string" ? row.last_run_day : null,
  }));
}

export function barnWatchMonitoringTablesReady() {
  return monitoringReady === true;
}
