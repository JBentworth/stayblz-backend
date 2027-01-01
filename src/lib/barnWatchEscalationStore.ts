/**
 * Restart-safe Barn Watch escalation timers, call progress, and alert attempts.
 * Uses 202701090015 when applied, and the already-applied 005 attempts table.
 */
import { supabase } from "./supabase";

export type StoredEscalation = {
  eventId: string;
  barnId: string;
  cameraId: string;
  cameraName: string;
  barnName: string;
  type: string;
  test: boolean;
  message: string;
  step: 1 | 2 | 3 | 4;
  smsRound: number;
  acknowledged: boolean;
  acknowledgedBy: string | null;
  acknowledgedVia: string | null;
  nextFireAt: string | null;
  startedAt: string;
  callRound: number;
  callIndex: number;
  callingUserId: string | null;
  callControlId: string | null;
  texted: Record<string, string>;
  eventSnapshot: Record<string, unknown>;
};

export type StoredAttempt = {
  id: string;
  eventId: string;
  barnId: string;
  channel: "in_app" | "push" | "sms" | "call";
  recipientUserId: string | null;
  providerId: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
};

let escalationReady: boolean | null = null;
let attemptsReady: boolean | null = null;
let escalationMissingUntil = 0;
let attemptsMissingUntil = 0;
let resetWait: Promise<void> = Promise.resolve();
let forcedReadError: string | null = null;
let forcedProbeError: { table: string; code?: string; message: string } | null = null;
const MISSING_TABLE_RETRY_MS = process.env.NODE_ENV === "test" ? 40 : 30_000;

export function forceBarnWatchEscalationReadError(table: string | null) {
  if (process.env.NODE_ENV !== "test") return;
  forcedReadError = table;
}

function failRead(table: string, message: string) {
  console.error("[barn-watch] persisted read failed", table, message);
  throw new Error(table + " read failed");
}

export function forceBarnWatchEscalationProbeError(error: { table: string; code?: string; message: string } | null) {
  if (process.env.NODE_ENV !== "test") return;
  forcedProbeError = error;
}

function missingTable(error: { message?: string; code?: string } | null) {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

function probeError(table: string) {
  if (forcedProbeError?.table !== table) return null;
  return { code: forcedProbeError.code, message: forcedProbeError.message };
}

async function probeEscalations() {
  if (forcedReadError === "barn_watch_escalations") failRead("barn_watch_escalations", "forced test read error");
  if (escalationReady === true) return true;
  if (escalationReady === false && Date.now() < escalationMissingUntil) return false;
  const forced = probeError("barn_watch_escalations");
  const probed = forced ? { error: forced } : await supabase.from("barn_watch_escalations").select("event_id").limit(1);
  const error = probed.error;
  if (error && missingTable(error)) {
    escalationReady = false;
    escalationMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
    return false;
  }
  if (error) failRead("barn_watch_escalations", error.message ?? "unknown error");
  escalationReady = true;
  return true;
}

async function probeAttempts() {
  if (forcedReadError === "barn_watch_alert_attempts") failRead("barn_watch_alert_attempts", "forced test read error");
  if (attemptsReady === true) return true;
  if (attemptsReady === false && Date.now() < attemptsMissingUntil) return false;
  const forced = probeError("barn_watch_alert_attempts");
  const probed = forced ? { error: forced } : await supabase.from("barn_watch_alert_attempts").select("id").limit(1);
  const error = probed.error;
  if (error && missingTable(error)) {
    attemptsReady = false;
    attemptsMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
    return false;
  }
  if (error) failRead("barn_watch_alert_attempts", error.message ?? "unknown error");
  attemptsReady = true;
  return true;
}

async function truncateTables() {
  if (await probeEscalations()) {
    await supabase.from("barn_watch_escalations").delete().neq("camera_id", "");
  }
  if (await probeAttempts()) {
    await supabase.from("barn_watch_alert_attempts").delete().neq("status", "");
  }
}

export function resetBarnWatchEscalationStore() {
  escalationReady = null;
  attemptsReady = null;
  escalationMissingUntil = 0;
  attemptsMissingUntil = 0;
  forcedReadError = null;
  forcedProbeError = null;
  if (process.env.NODE_ENV === "test") {
    resetWait = truncateTables().catch(() => undefined);
  }
}

export function forgetBarnWatchEscalationMemory() {
  escalationReady = null;
  attemptsReady = null;
  escalationMissingUntil = 0;
  attemptsMissingUntil = 0;
  forcedReadError = null;
  forcedProbeError = null;
}

export async function persistEscalation(row: StoredEscalation) {
  await resetWait;
  if (!(await probeEscalations())) return false;
  const written = await supabase.from("barn_watch_escalations").upsert({
    event_id: row.eventId,
    stable_id: row.barnId,
    camera_id: row.cameraId,
    camera_name: row.cameraName,
    barn_name: row.barnName,
    type: row.type,
    test: row.test,
    message: row.message,
    step: row.step,
    sms_round: row.smsRound,
    acknowledged: row.acknowledged,
    acknowledged_by: row.acknowledgedBy,
    acknowledged_via: row.acknowledgedVia,
    next_fire_at: row.nextFireAt,
    started_at: row.startedAt,
    call_round: row.callRound,
    call_index: row.callIndex,
    calling_user_id: row.callingUserId,
    call_control_id: row.callControlId,
    texted: row.texted,
    event_snapshot: row.eventSnapshot,
    updated_at: new Date().toISOString(),
  }, { onConflict: "event_id" });
  return !written.error;
}

export async function loadOpenEscalations() {
  await resetWait;
  if (!(await probeEscalations())) return [] as StoredEscalation[];
  const { data, error } = await supabase
    .from("barn_watch_escalations")
    .select("event_id,stable_id,camera_id,camera_name,barn_name,type,test,message,step,sms_round,acknowledged,acknowledged_by,acknowledged_via,next_fire_at,started_at,call_round,call_index,calling_user_id,call_control_id,texted,event_snapshot")
    .eq("acknowledged", false);
  if (error) failRead("barn_watch_escalations", error.message ?? "unknown error");
  return (data ?? []).map((row) => ({
    eventId: String(row.event_id),
    barnId: String(row.stable_id),
    cameraId: String(row.camera_id),
    cameraName: String(row.camera_name ?? ""),
    barnName: String(row.barn_name ?? ""),
    type: String(row.type ?? ""),
    test: row.test === true,
    message: String(row.message ?? ""),
    step: ([1, 2, 3, 4].includes(Number(row.step)) ? Number(row.step) : 1) as 1 | 2 | 3 | 4,
    smsRound: Number(row.sms_round) || 0,
    acknowledged: row.acknowledged === true,
    acknowledgedBy: row.acknowledged_by ? String(row.acknowledged_by) : null,
    acknowledgedVia: row.acknowledged_via ? String(row.acknowledged_via) : null,
    nextFireAt: row.next_fire_at ? String(row.next_fire_at) : null,
    startedAt: String(row.started_at ?? new Date().toISOString()),
    callRound: Number(row.call_round) || 1,
    callIndex: Number(row.call_index) || 0,
    callingUserId: row.calling_user_id ? String(row.calling_user_id) : null,
    callControlId: row.call_control_id ? String(row.call_control_id) : null,
    texted: row.texted && typeof row.texted === "object" && !Array.isArray(row.texted) ? row.texted as Record<string, string> : {},
    eventSnapshot: row.event_snapshot && typeof row.event_snapshot === "object" && !Array.isArray(row.event_snapshot)
      ? row.event_snapshot as Record<string, unknown>
      : {},
  }));
}

export async function persistAttempt(row: StoredAttempt) {
  await resetWait;
  if (!(await probeAttempts())) return false;
  const written = await supabase.from("barn_watch_alert_attempts").upsert({
    id: row.id,
    event_id: row.eventId,
    stable_id: row.barnId,
    channel: row.channel,
    recipient_user_id: row.recipientUserId,
    provider_id: row.providerId,
    status: row.status,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }, { onConflict: "id" });
  return !written.error;
}

export async function loadAttempts() {
  await resetWait;
  if (!(await probeAttempts())) return [] as StoredAttempt[];
  const { data, error } = await supabase
    .from("barn_watch_alert_attempts")
    .select("id,event_id,stable_id,channel,recipient_user_id,provider_id,status,created_at,updated_at")
    .order("created_at", { ascending: true })
    .limit(1000);
  if (error) failRead("barn_watch_alert_attempts", error.message ?? "unknown error");
  return (data ?? []).map((row) => ({
    id: String(row.id),
    eventId: String(row.event_id),
    barnId: String(row.stable_id),
    channel: row.channel as StoredAttempt["channel"],
    recipientUserId: row.recipient_user_id ? String(row.recipient_user_id) : null,
    providerId: row.provider_id ? String(row.provider_id) : null,
    status: String(row.status ?? ""),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }));
}
