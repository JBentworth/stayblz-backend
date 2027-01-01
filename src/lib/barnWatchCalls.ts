/**
 * Barn Watch voice escalation. Calls go through Telnyx Call Control when
 * FEATURE_BARN_WATCH_CALLS is on and the voice settings are present.
 */
import { supabase } from "./supabase";
import { runAsBarnWatch } from "./dbGate";
import { normalizePhoneE164, verifyTelnyxSignature } from "./sms";
import { barnWatchCallsOn, barnWatchEventById, barnWatchIsCurrentMember, barnWatchMemberIds, barnWatchOn, barnWatchUserHasAccess, getAlertPrefs, getOnCallList, markBarnWatchEventAcked } from "./barnWatch";
import { claimBarnWatchAlertPairResult, finishBarnWatchAlertPair, readBarnWatchAlertClaimStatus } from "./barnWatchAlertClaim";
import { cameraAutomaticAlertsAllowed, hydrateBarnWatchMonitor, isBarnWideWatchEvent } from "./barnWatchMonitor";
import { siteOrigin } from "./site";

export type EscalationState = {
  eventId: string;
  barnId: string;
  cameraId: string;
  cameraName: string;
  barnName: string;
  type: string;
  acknowledged: boolean;
  acknowledgedBy: string | null;
  acknowledgedVia: "app" | "sms" | "call" | null;
  round: number;
  index: number;
  callingUserId: string | null;
  callControlId: string | null;
  texted: Map<string, string>;
  timer: ReturnType<typeof setTimeout> | null;
  staged?: boolean;
  test?: boolean;
  speak?: string;
};

const escalations = new Map<string, EscalationState>();
let fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis);

export function useBarnWatchCallFetch(next: typeof fetch | null) {
  fetchImpl = next ?? globalThis.fetch.bind(globalThis);
}

export function resetBarnWatchCalls() {
  for (const state of escalations.values()) {
    if (state.timer) clearTimeout(state.timer);
  }
  escalations.clear();
}

export function barnWatchEscalation(eventId: string) {
  return escalations.get(eventId) ?? null;
}

export function snapshotCallEscalation(eventId: string) {
  const state = escalations.get(eventId);
  if (!state) return null;
  return {
    acknowledged: state.acknowledged,
    acknowledgedBy: state.acknowledgedBy,
    acknowledgedVia: state.acknowledgedVia,
    round: state.round,
    index: state.index,
    callingUserId: state.callingUserId,
    callControlId: state.callControlId,
    texted: Object.fromEntries(state.texted),
  };
}

export function restoreCallEscalation(input: {
  eventId: string;
  barnId: string;
  cameraId: string;
  cameraName: string;
  barnName: string;
  type: string;
  test?: boolean;
  speak?: string;
  acknowledged: boolean;
  acknowledgedBy: string | null;
  acknowledgedVia: "app" | "sms" | "call" | null;
  round: number;
  index: number;
  callingUserId: string | null;
  callControlId: string | null;
  texted: Record<string, string>;
}) {
  const existing = escalations.get(input.eventId);
  if (existing) return existing;
  const state: EscalationState = {
    eventId: input.eventId,
    barnId: input.barnId,
    cameraId: input.cameraId,
    cameraName: input.cameraName,
    barnName: input.barnName,
    type: input.type,
    acknowledged: input.acknowledged,
    acknowledgedBy: input.acknowledgedBy,
    acknowledgedVia: input.acknowledgedVia,
    round: input.round,
    index: input.index,
    callingUserId: input.callingUserId,
    callControlId: input.callControlId,
    texted: new Map(Object.entries(input.texted)),
    timer: null,
    staged: true,
    test: Boolean(input.test),
    speak: input.speak,
  };
  escalations.set(input.eventId, state);
  return state;
}

export function escalationSeconds() {
  const raw = Number(process.env.ESCALATION_SECONDS ?? 120);
  return Number.isFinite(raw) && raw >= 0 ? raw : 120;
}

export function callRounds() {
  const raw = Number(process.env.BARN_WATCH_CALL_ROUNDS ?? 3);
  return Number.isInteger(raw) && raw >= 1 && raw <= 10 ? raw : 3;
}

export function barnWatchCallWebhookUrl() {
  const explicit = (process.env.BARN_WATCH_CALL_WEBHOOK_URL ?? "").trim();
  if (explicit) return explicit;
  const api = (process.env.BARN_WATCH_API_ORIGIN ?? process.env.API_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  if (api) return `${api}/api/barns/watch-calls/webhook`;
  if (process.env.NODE_ENV === "production" || process.env.RENDER === "true") {
    return "https://api.stayblz-app.com/api/barns/watch-calls/webhook";
  }
  return `${siteOrigin()}/api/barns/watch-calls/webhook`;
}

function voiceSetting(voiceName: string, fallbackName: string) {
  const voice = (process.env[voiceName] ?? "").trim();
  if (voice) return voice;
  return (process.env[fallbackName] ?? "").trim();
}

export function voiceApiKey() {
  return voiceSetting("TELNYX_VOICE_API_KEY", "TELNYX_API_KEY");
}

export function voiceFromNumber() {
  return voiceSetting("TELNYX_VOICE_FROM_NUMBER", "TELNYX_FROM_NUMBER");
}

function voiceConnectionId() {
  return voiceSetting("TELNYX_VOICE_CONNECTION_ID", "TELNYX_CONNECTION_ID");
}

function voiceOutboundProfile() {
  return (process.env.TELNYX_VOICE_OUTBOUND_PROFILE_ID || process.env.TELNYX_OUTBOUND_VOICE_PROFILE_ID || "").trim();
}

export function callsConfigured() {
  return (
    barnWatchCallsOn() &&
    !!voiceApiKey() &&
    !!voiceFromNumber() &&
    !!voiceConnectionId()
  );
}

export function highSeverity(type: string) {
  const value = type.trim().toLowerCase();
  return [
    "foaling",
    "foaling_suspected",
    "mare_down_prolonged",
    "horse_down",
    "cast",
    "rolling_thrashing",
    "no_motion",
    "iv_tamper",
  ].includes(value);
}

async function phoneFor(userId: string) {
  const full = await supabase.from("accounts").select("phone_e164,sms_opt_out_at,status").eq("id", userId).maybeSingle();
  if (full.error || !full.data || full.data.status !== "active") return null;
  return normalizePhoneE164(full.data.phone_e164 ?? "");
}

async function telnyx(path: string, body: Record<string, unknown>) {
  const response = await fetchImpl(`https://api.telnyx.com/v2${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${voiceApiKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as { data?: { call_control_id?: string } } | null;
  return { ok: response.ok, callControlId: data?.data?.call_control_id ?? null };
}

export function rememberTextedPhone(eventId: string, phone: string, userId: string) {
  const state = escalations.get(eventId);
  if (state) state.texted.set(phone, userId);
}

export function startEscalation(input: {
  eventId: string;
  barnId: string;
  cameraId: string;
  cameraName: string;
  barnName: string;
  type: string;
  test?: boolean;
  speak?: string;
}) {
  const existing = escalations.get(input.eventId);
  if (existing) return existing;
  const state: EscalationState = {
    ...input,
    acknowledged: false,
    acknowledgedBy: null,
    acknowledgedVia: null,
    round: 1,
    index: 0,
    callingUserId: null,
    callControlId: null,
    texted: new Map(),
    timer: null,
    staged: input.type === "watch" || input.type === "staged",
    test: Boolean(input.test),
    speak: input.speak,
  };
  escalations.set(input.eventId, state);
  if (state.staged) return state;
  if (!highSeverity(input.type)) return state;
  armCallTimer(state, escalationSeconds() * 1000, () => {
    void runAsBarnWatch(() => escalate(input.eventId));
  });
  return state;
}

function armCallTimer(state: EscalationState, ms: number, work: () => void) {
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    work();
  }, ms);
  if (typeof state.timer.unref === "function") state.timer.unref();
}

function advanceCallCursor(state: EscalationState, next: { round: number; attempt: number }) {
  state.round = next.round;
  state.index = next.attempt + 1;
}

export async function acknowledgeBarnWatchEvent(
  eventId: string,
  via: "app" | "sms" | "call",
  userId: string | null,
) {
  return runAsBarnWatch(() => acknowledgeBarnWatchEventInner(eventId, via, userId));
}

async function acknowledgeBarnWatchEventInner(
  eventId: string,
  via: "app" | "sms" | "call",
  userId: string | null,
) {
  markBarnWatchEventAcked(eventId, userId);
  const { stagedEscalation } = require("./barnWatchEscalation") as typeof import("./barnWatchEscalation");
  const stagedState = stagedEscalation(eventId);
  if (stagedState && !stagedState.acknowledged) {
    stagedState.acknowledged = true;
    if (stagedState.timer) {
      clearTimeout(stagedState.timer);
      stagedState.timer = null;
    }
  }
  const state = escalations.get(eventId);
  if (!state) return stagedState ? ({ acknowledged: true, acknowledgedBy: userId, acknowledgedVia: via } as EscalationState) : null;
  if (state.acknowledged) return state;
  state.acknowledged = true;
  state.acknowledgedBy = userId;
  state.acknowledgedVia = via;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.callControlId && callsConfigured()) {
    await telnyx(`/calls/${encodeURIComponent(state.callControlId)}/actions/hangup`, {}).catch(() => undefined);
  }
  state.callControlId = null;
  state.callingUserId = null;
  const escalation = require("./barnWatchEscalation") as typeof import("./barnWatchEscalation");
  const stagedNow = escalation.stagedEscalation(eventId);
  if (stagedNow) {
    stagedNow.acknowledged = true;
    stagedNow.nextFireAt = null;
  }
  void escalation.persistBarnWatchEscalation(eventId);
  return state;
}

export async function acknowledgeByPhone(phone: string, via: "sms" | "call", text?: string) {
  if (via === "sms" && text != null && text !== "") {
    const { isBarnWatchAckText, acknowledgeStagedEvent } = require("./barnWatchEscalation") as typeof import("./barnWatchEscalation");
    if (!isBarnWatchAckText(text)) return null;
    const normalizedEarly = normalizePhoneE164(phone);
    if (!normalizedEarly) return null;
    for (const state of escalations.values()) {
      if (state.acknowledged) continue;
      const userId = state.texted.get(normalizedEarly) ?? (state.callingUserId && (await phoneFor(state.callingUserId)) === normalizedEarly ? state.callingUserId : null);
      if (userId) {
        await acknowledgeStagedEvent(state.eventId, "sms", userId);
        return acknowledgeBarnWatchEvent(state.eventId, via, userId);
      }
    }
  }
  const normalized = normalizePhoneE164(phone);
  if (!normalized) return null;
  for (const state of escalations.values()) {
    if (state.acknowledged) continue;
    const userId = state.texted.get(normalized) ?? (state.callingUserId && (await phoneFor(state.callingUserId)) === normalized ? state.callingUserId : null);
    if (!userId && state.callingUserId) {
      const callingPhone = await phoneFor(state.callingUserId);
      if (callingPhone === normalized) {
        return acknowledgeBarnWatchEvent(state.eventId, via, state.callingUserId);
      }
    }
    if (userId) return acknowledgeBarnWatchEvent(state.eventId, via, userId);
  }
  return null;
}

/** On-call order when the owner saved one; otherwise the same barn-member fallback SMS uses. */
export async function barnWatchCallRecipients(barnId: string) {
  const listed = await getOnCallList(barnId);
  if (listed.length) return listed;
  const kept: string[] = [];
  for (const id of await barnWatchMemberIds(barnId)) {
    if (await barnWatchIsCurrentMember(id, barnId)) kept.push(id);
  }
  return kept;
}

async function nextCallee(state: EscalationState) {
  const listed = await getOnCallList(state.barnId);
  const list = listed.length ? listed : await barnWatchCallRecipients(state.barnId);
  let round = state.round;
  let index = state.index;
  while (round <= callRounds()) {
    while (index < list.length) {
      const userId = list[index];
      const attempt = index;
      index += 1;
      if (listed.length) {
        if (!(await barnWatchUserHasAccess(userId, state.barnId))) continue;
      } else if (!(await barnWatchIsCurrentMember(userId, state.barnId))) {
        continue;
      }
      const prefs = await getAlertPrefs(state.barnId, userId);
      if (!prefs.call) continue;
      const phone = await phoneFor(userId);
      if (!phone) continue;
      return { userId, phone, round, attempt };
    }
    round += 1;
    index = 0;
  }
  return null;
}

async function cancelCallIfWatchMode(state: EscalationState) {
  if (state.acknowledged || state.test) return false;
  await hydrateBarnWatchMonitor();
  const event = barnWatchEventById(state.eventId);
  if (event && isBarnWideWatchEvent(event)) return false;
  if (cameraAutomaticAlertsAllowed(state.barnId, state.cameraId)) return false;
  await acknowledgeBarnWatchEvent(state.eventId, "app", null);
  return true;
}

async function placeCall(state: EscalationState, userId: string, phone: string) {
  if (!callsConfigured() || state.acknowledged) return false;
  if (await cancelCallIfWatchMode(state)) return false;
  const fromNumber = voiceFromNumber();
  const outboundProfile = voiceOutboundProfile();
  const placed = await telnyx("/calls", {
    connection_id: voiceConnectionId(),
    to: phone,
    from: normalizePhoneE164(fromNumber) ?? fromNumber,
    webhook_url: barnWatchCallWebhookUrl(),
    webhook_url_method: "POST",
    client_state: Buffer.from(JSON.stringify({ eventId: state.eventId, userId })).toString("base64"),
    ...(outboundProfile ? { outbound_voice_profile_id: outboundProfile } : {}),
  });
  if (!placed.ok || !placed.callControlId) return false;
  state.callingUserId = userId;
  state.callControlId = placed.callControlId;
  return true;
}

export async function escalate(eventId: string) {
  return runAsBarnWatch(() => escalateInner(eventId));
}

async function escalateInner(eventId: string) {
  const state = escalations.get(eventId);
  if (!state || state.acknowledged) return state ?? null;
  if (await cancelCallIfWatchMode(state)) return state;
  if (!callsConfigured()) return state;
  if (state.callControlId) return state;
  const next = await nextCallee(state);
  if (!next) {
    state.round = callRounds() + 1;
    state.index = 0;
    return state;
  }
  const claim = await claimBarnWatchAlertPairResult(state.barnId, state.eventId, "call", next.userId, next.round, next.attempt);
  if (!claim.claimed && !claim.error) {
    const status = await readBarnWatchAlertClaimStatus(state.barnId, state.eventId, "call", next.userId, next.round, next.attempt);
    if (status === "placed" || status === "failed") {
      advanceCallCursor(state, next);
      armCallTimer(state, 1_000, () => {
        void runAsBarnWatch(() => escalate(eventId));
      });
      return state;
    }
    armCallTimer(state, 1_000, () => {
      void runAsBarnWatch(() => escalate(eventId));
    });
    return state;
  }
  if (claim.error) {
    console.error("[barn-watch] call claim failed; placing the call anyway", {
      barnId: state.barnId,
      eventId: state.eventId,
      userId: next.userId,
      round: next.round,
      attempt: next.attempt,
      code: claim.code,
    });
  }
  const placed = await placeCall(state, next.userId, next.phone);
  if (claim.claimed) {
    await finishBarnWatchAlertPair(state.barnId, state.eventId, "call", next.userId, placed ? "placed" : "failed", next.round, next.attempt);
  }
  advanceCallCursor(state, next);
  if (!placed) {
    armCallTimer(state, 1_000, () => {
      void runAsBarnWatch(() => escalate(eventId));
    });
  }
  return state;
}

function clientState(payload: Record<string, unknown>) {
  const raw = typeof payload.client_state === "string" ? payload.client_state : "";
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as { eventId?: string; userId?: string };
    return parsed.eventId ? parsed : null;
  } catch {
    return null;
  }
}

export async function handleBarnWatchCallEvent(type: string, payload: Record<string, unknown>) {
  const callControlId = typeof payload.call_control_id === "string" ? payload.call_control_id : "";
  const stateFromCall = [...escalations.values()].find((row) => row.callControlId && row.callControlId === callControlId) ?? null;
  const fromClient = clientState(payload);
  const state = stateFromCall ?? (fromClient?.eventId ? escalations.get(fromClient.eventId) ?? null : null);
  if (!state) return { ok: true };
  if (state.acknowledged) return { ok: true };

  if (type === "call.answered" && callControlId) {
    await telnyx(`/calls/${encodeURIComponent(callControlId)}/actions/gather_using_speak`, {
      payload: state.speak
        || (state.test
          ? `TEST: Barn Watch daily check for ${state.barnName}. Reply SEEN. Press 1 to acknowledge.`
          : `Foaling alert at ${state.barnName}, camera ${state.cameraName}. Press 1 to acknowledge.`),
      voice: "female",
      language: "en-US",
      minimum_digits: 1,
      maximum_digits: 1,
      valid_digits: "1",
    });
    return { ok: true };
  }

  const digits = String(payload.digits ?? payload.digit ?? "");
  if ((type === "call.gather.ended" || type === "call.dtmf.received") && digits.includes("1")) {
    await acknowledgeBarnWatchEvent(state.eventId, "call", state.callingUserId);
    return { ok: true };
  }

  if (type === "call.machine.detection.ended") {
    const result = String(payload.result ?? payload.machine_detection_result ?? "").toLowerCase();
    if (result === "machine" || result === "fax" || result === "silence") {
      if (callControlId && callsConfigured()) {
        await telnyx(`/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {}).catch(() => undefined);
      }
      state.callControlId = null;
      state.callingUserId = null;
      await escalate(state.eventId);
    }
    return { ok: true };
  }

  if (type === "call.hangup" || (type === "call.gather.ended" && !digits.includes("1"))) {
    state.callControlId = null;
    state.callingUserId = null;
    await escalate(state.eventId);
  }
  return { ok: true };
}

export function verifyBarnWatchCallWebhook(body: Buffer, signature: string, timestamp: string) {
  const publicKey = voiceSetting("TELNYX_VOICE_PUBLIC_KEY", "TELNYX_PUBLIC_KEY");
  if (process.env.NODE_ENV === "test" && process.env.BARN_WATCH_CALL_WEBHOOK_LIVE !== "on" && !publicKey) {
    return false;
  }
  return verifyTelnyxSignature(body, signature, timestamp, publicKey);
}

export async function placeOwnerTestCall(input: {
  eventId: string;
  barnId: string;
  cameraId: string;
  cameraName: string;
  barnName: string;
  userId: string;
}) {
  const phone = await phoneFor(input.userId);
  if (!phone) return { ok: false as const, reason: "no_phone" };
  const speak = `TEST: Barn Watch call check for ${input.barnName}. Press 1 to acknowledge.`;
  startEscalation({
    eventId: input.eventId,
    barnId: input.barnId,
    cameraId: input.cameraId,
    cameraName: input.cameraName,
    barnName: input.barnName,
    type: "watch",
    test: true,
    speak,
  });
  if (!callsConfigured()) return { ok: false as const, reason: "provider not configured", phone };
  const state = escalations.get(input.eventId);
  if (!state) return { ok: false as const, reason: "missing_state", phone };
  const placed = await placeCall(state, input.userId, phone);
  return placed
    ? { ok: true as const, phone, callControlId: state.callControlId }
    : { ok: false as const, reason: "failed", phone };
}

export function barnWatchCallsReady() {
  return barnWatchOn() && callsConfigured();
}
