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
let resetWait: Promise<void> = Promise.resolve();

function missingTable(error: { message?: string; code?: string } | null) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return text.includes("barn_watch_") || text.includes("does not exist") || text.includes("schema cache") || error?.code === "42P01" || error?.code === "PGRST205";
}

async function probeEscalations() {
  if (escalationReady !== null) return escalationReady;
  const { error } = await supabase.from("barn_watch_escalations").select("event_id").limit(1);
  escalationReady = !error;
  if (error && !missingTable(error)) escalationReady = false;
  return escalationReady;
}

async function probeAttempts() {
  if (attemptsReady !== null) return attemptsReady;
  const { error } = await supabase.from("barn_watch_alert_attempts").select("id").limit(1);
  attemptsReady = !error;
  if (error && !missingTable(error)) attemptsReady = false;
  return attemptsReady;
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
  if (process.env.NODE_ENV === "test") {
    resetWait = truncateTables().catch(() => undefined);
  }
}

export function forgetBarnWatchEscalationMemory() {
  escalationReady = null;
  attemptsReady = null;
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
  if (error) return [];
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
  if (error) return [];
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
