/**
 * Staged Barn Watch escalation: in-app/push, then SMS, then Telnyx calls, then SMS repeats.
 * Reuses #579 call webhook, on-call lists, and ack. Open escalations and attempts persist when the tables exist.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { runAsBarnWatch } from "./dbGate";
import { sendNotice } from "./notify";
import { normalizePhoneE164 } from "./sms";
import { siteOrigin } from "./site";
import {
  barnWatchIsCurrentMember,
  barnWatchMemberIds,
  barnWatchViewerIds,
  cameraForBarn,
  getAlertPrefs,
  getOnCallList,
  liveViewPath,
  markBarnWatchEventAcked,
  type BarnWatchEvent,
} from "./barnWatch";
import {
  acknowledgeBarnWatchEvent,
  barnWatchCallRecipients,
  barnWatchEscalation,
  callRounds,
  callsConfigured,
  escalationSeconds,
  placeOwnerTestCall,
  rememberTextedPhone,
  startEscalation,
  useBarnWatchCallFetch,
} from "./barnWatchCalls";
import { barnWatchVapid, sendBarnWatchPush } from "./barnWatchPush";
import { holdsJobLease } from "./jobSupervisor";
import { startsEscalation, isWarnOnly } from "./barnWatchIngest";
import {
  cameraAutomaticAlertsAllowed,
  hydrateBarnWatchMonitor,
  isBarnWideWatchEvent,
} from "./barnWatchMonitor";
import { writeSettingsAudit } from "./barnWatchSettingsStore";
import { barnWatchEventById as eventById, storeBarnWatchEvent } from "./barnWatch";
import {
  forgetBarnWatchEscalationMemory,
  loadAttempts,
  loadOpenEscalations,
  persistAttempt,
  persistEscalation,
  resetBarnWatchEscalationStore,
  type StoredEscalation,
} from "./barnWatchEscalationStore";
import { restoreCallEscalation, snapshotCallEscalation } from "./barnWatchCalls";
import {
  claimBarnWatchAlertPair,
  claimBarnWatchDelivery,
  finishBarnWatchAlertPair,
  finishBarnWatchDelivery,
  resetBarnWatchAlertClaims,
} from "./barnWatchAlertClaim";

export type AlertAttempt = {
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

type StagedState = {
  eventId: string;
  barnId: string;
  cameraId: string;
  cameraName: string;
  barnName: string;
  type: string;
  test: boolean;
  message: string;
  step: 1 | 2 | 3 | 4;
  acknowledged: boolean;
  smsRound: number;
  timer: ReturnType<typeof setTimeout> | null;
  nextFireAt: string | null;
  startedAt: string;
};

let escalationsHydrated = false;

const attempts: AlertAttempt[] = [];
const staged = new Map<string, StagedState>();
const ATTEMPT_CAP = 5000;
let telnyxFetch: typeof fetch = globalThis.fetch.bind(globalThis);

export function useBarnWatchEscalationFetch(next: typeof fetch | null) {
  telnyxFetch = next ?? globalThis.fetch.bind(globalThis);
  useBarnWatchCallFetch(next);
}

export function resetBarnWatchEscalation() {
  for (const state of staged.values()) {
    if (state.timer) clearTimeout(state.timer);
  }
  staged.clear();
  attempts.length = 0;
  failedDeliveries.clear();
  resetBarnWatchAlertClaims();
  escalationsHydrated = false;
  resetBarnWatchEscalationStore();
}

export function forgetBarnWatchEscalationRuntime() {
  for (const state of staged.values()) {
    if (state.timer) clearTimeout(state.timer);
  }
  staged.clear();
  attempts.length = 0;
  failedDeliveries.clear();
  resetBarnWatchAlertClaims();
  escalationsHydrated = false;
  forgetBarnWatchEscalationMemory();
}

export function attemptsForEvent(barnId: string, eventId: string) {
  return attempts.filter((row) => row.barnId === barnId && row.eventId === eventId);
}

const SUCCESS_STATUSES = new Set(["sent", "placed"]);

function attemptPairKey(channel: string, recipientUserId: string | null) {
  return `${channel}:${recipientUserId ?? ""}`;
}

async function hydrateAttempts(barnId: string, eventId: string) {
  if (!barnId || !eventId) return;
  const saved = await loadAttempts();
  const known = new Set(attempts.map((row) => row.id));
  for (const row of saved) {
    if (row.barnId !== barnId || row.eventId !== eventId) continue;
    if (!row.id || known.has(row.id)) continue;
    attempts.push(row);
    known.add(row.id);
  }
  attempts.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

function latestAttemptsByPair(barnId: string, eventId: string) {
  const latest = new Map<string, AlertAttempt>();
  for (const row of attemptsForEvent(barnId, eventId)) {
    latest.set(attemptPairKey(row.channel, row.recipientUserId), row);
  }
  return latest;
}

function channelAlreadySucceeded(barnId: string, eventId: string, channel: AlertAttempt["channel"], recipientUserId: string) {
  const latest = latestAttemptsByPair(barnId, eventId).get(attemptPairKey(channel, recipientUserId));
  return Boolean(latest && SUCCESS_STATUSES.has(latest.status));
}

export async function barnWatchAlertNeedsRetry(barnId: string, eventId: string) {
  await hydrateAttempts(barnId, eventId);
  const latest = latestAttemptsByPair(barnId, eventId);
  for (const row of latest.values()) {
    if (row.status === "failed" && row.recipientUserId) return true;
  }
  const handler = latest.get(attemptPairKey("in_app", null));
  if (handler?.status === "failed") {
    const anyRecipient = [...latest.values()].some((row) => row.recipientUserId);
    if (!anyRecipient) return true;
    for (const row of latest.values()) {
      if (row.recipientUserId && row.status === "failed") return true;
    }
    return ![...latest.values()].some((row) => row.recipientUserId && SUCCESS_STATUSES.has(row.status));
  }
  return false;
}

export function stagedEscalation(eventId: string) {
  return staged.get(eventId) ?? null;
}

export function persistBarnWatchEscalation(eventId: string) {
  const state = staged.get(eventId);
  if (state) persistState(state);
}

function logAttempt(input: Omit<AlertAttempt, "id" | "createdAt" | "updatedAt">) {
  const now = new Date().toISOString();
  const row: AlertAttempt = { id: randomUUID(), createdAt: now, updatedAt: now, ...input };
  attempts.push(row);
  if (attempts.length > ATTEMPT_CAP) attempts.splice(0, attempts.length - ATTEMPT_CAP);
  void persistAttempt(row);
  return row;
}

function storedFrom(state: StagedState): StoredEscalation {
  const call = snapshotCallEscalation(state.eventId);
  const event = eventById(state.eventId);
  return {
    eventId: state.eventId,
    barnId: state.barnId,
    cameraId: state.cameraId,
    cameraName: state.cameraName,
    barnName: state.barnName,
    type: state.type,
    test: state.test,
    message: state.message,
    step: state.step,
    smsRound: state.smsRound,
    acknowledged: state.acknowledged,
    acknowledgedBy: call?.acknowledgedBy ?? event?.acknowledgedBy ?? null,
    acknowledgedVia: call?.acknowledgedVia ?? null,
    nextFireAt: state.nextFireAt,
    startedAt: state.startedAt,
    callRound: call?.round ?? 1,
    callIndex: call?.index ?? 0,
    callingUserId: call?.callingUserId ?? null,
    callControlId: call?.callControlId ?? null,
    texted: call?.texted ?? {},
    eventSnapshot: event
      ? {
        id: event.id,
        barnId: event.barnId,
        cameraId: event.cameraId,
        type: event.type,
        confidence: event.confidence,
        snapshotUrl: event.snapshotUrl,
        at: event.at,
        receivedAt: event.receivedAt,
        acknowledgedBy: event.acknowledgedBy,
        acknowledgedAt: event.acknowledgedAt,
        severity: event.severity ?? null,
        test: Boolean(event.test),
        title: event.title ?? null,
      }
      : {},
  };
}

function persistState(state: StagedState) {
  return persistEscalation(storedFrom(state));
}

const failedDeliveries = new Set<string>();

export function barnWatchAlertDeliveryFailed(eventId: string) {
  return failedDeliveries.has(eventId);
}

export function recordBarnWatchAlertFailure(event: { id: string; barnId: string; cameraId: string }, error: unknown) {
  const message = error instanceof Error ? error.message : "alert_delivery_failed";
  console.warn("[barn-watch] alert delivery failed", {
    barnId: event.barnId,
    cameraId: event.cameraId,
    eventId: event.id,
    error: message,
  });
  failedDeliveries.add(event.id);
  logAttempt({
    eventId: event.id,
    barnId: event.barnId,
    channel: "in_app",
    recipientUserId: null,
    providerId: null,
    status: "failed",
  });
}

const standbyDeliveries: Array<{ event: BarnWatchEvent; cameraName: string }> = [];

export function queueStandbyBarnWatchDelivery(event: BarnWatchEvent, cameraName: string) {
  if (standbyDeliveries.some((item) => item.event.id === event.id)) return;
  standbyDeliveries.push({ event, cameraName });
}

export async function flushStandbyBarnWatchDeliveries() {
  if (!holdsJobLease()) return 0;
  const pending = standbyDeliveries.splice(0, standbyDeliveries.length);
  let flushed = 0;
  for (const item of pending) {
    await deliverBarnWatchAlert(item.event, item.cameraName);
    flushed += 1;
  }
  return flushed;
}

export async function deliverBarnWatchAlert(event: BarnWatchEvent, cameraName: string) {
  if (!holdsJobLease()) {
    queueStandbyBarnWatchDelivery(event, cameraName);
    return { ok: true as const, deferred: true as const };
  }
  await hydrateBarnWatchEscalations();
  await hydrateAttempts(event.barnId, event.id);
  if (!(await claimBarnWatchDelivery(event.barnId, event.id))) {
    return { ok: false as const, error: "alert_delivery_failed" as const };
  }
  try {
    const result = await handleBarnWatchAlert(event, cameraName);
    if (await barnWatchAlertNeedsRetry(event.barnId, event.id)) {
      failedDeliveries.add(event.id);
      await finishBarnWatchDelivery(event.barnId, event.id, false);
      return { ok: false as const, error: "alert_delivery_failed" as const, result };
    }
    failedDeliveries.delete(event.id);
    await finishBarnWatchDelivery(event.barnId, event.id, true);
    return { ok: true as const, result };
  } catch (error) {
    recordBarnWatchAlertFailure(event, error);
    await finishBarnWatchDelivery(event.barnId, event.id, false);
    return { ok: false as const, error: "alert_delivery_failed" as const };
  }
}

export function smsRepeatSeconds() {
  const raw = Number(process.env.BARN_WATCH_SMS_REPEAT_SECONDS ?? 180);
  return Number.isFinite(raw) && raw >= 1 ? raw : 180;
}

export function telnyxSmsConfigured() {
  return !!(process.env.TELNYX_API_KEY ?? "").trim()
    && !!(process.env.TELNYX_FROM_NUMBER ?? "").trim()
    && !!(process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim();
}

async function barnName(barnId: string) {
  const { data } = await supabase.from("member_stables").select("name").eq("id", barnId).maybeSingle();
  return typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "the barn";
}

async function phoneFor(userId: string) {
  const full = await supabase.from("accounts").select("phone_e164,sms_opt_out_at,status").eq("id", userId).maybeSingle();
  if (full.error || !full.data || full.data.status !== "active" || full.data.sms_opt_out_at) return null;
  return normalizePhoneE164(full.data.phone_e164 ?? "");
}

async function alertAudience(barnId: string) {
  const ids = new Set<string>(await barnWatchMemberIds(barnId));
  for (const id of await barnWatchViewerIds(barnId)) ids.add(id);
  const kept: string[] = [];
  for (const id of ids) {
    if (await barnWatchIsCurrentMember(id, barnId)) kept.push(id);
  }
  return kept;
}

async function onCallAudience(barnId: string) {
  const listed = await getOnCallList(barnId);
  const source = listed.length ? listed : await barnWatchCallRecipients(barnId);
  const kept: string[] = [];
  for (const id of source) {
    if (await barnWatchIsCurrentMember(id, barnId)) kept.push(id);
  }
  return kept;
}

function schedule(state: StagedState, ms: number, work: () => void) {
  if (state.timer) clearTimeout(state.timer);
  state.nextFireAt = new Date(Date.now() + Math.max(0, ms)).toISOString();
  persistState(state);
  state.timer = setTimeout(() => {
    state.timer = null;
    void runAsBarnWatch(async () => {
      work();
    });
  }, ms);
  if (typeof state.timer.unref === "function") state.timer.unref();
}

async function sendTelnyxSms(to: string, text: string) {
  if (!telnyxSmsConfigured()) return { sent: false, id: null as string | null, status: "provider not configured" };
  try {
    const response = await telnyxFetch("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${(process.env.TELNYX_API_KEY ?? "").trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to,
        from: normalizePhoneE164(process.env.TELNYX_FROM_NUMBER ?? "") ?? process.env.TELNYX_FROM_NUMBER,
        text: text.slice(0, 320),
        messaging_profile_id: (process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim(),
      }),
    });
    const payload = (await response.json().catch(() => null)) as { data?: { id?: string } } | null;
    if (!response.ok) return { sent: false, id: payload?.data?.id ?? null, status: "failed" };
    return { sent: true, id: payload?.data?.id ?? null, status: "sent" };
  } catch {
    return { sent: false, id: null, status: "failed" };
  }
}

async function notifyStep1(event: BarnWatchEvent, cameraName: string, barn: string, message: string) {
  const audience = await alertAudience(event.barnId);
  const link = `${liveViewPath(event.barnId, event.cameraId)}&event=${encodeURIComponent(event.id)}`;
  const vapid = barnWatchVapid();
  for (const userId of audience) {
    const prefs = await getAlertPrefs(event.barnId, userId);
    if (!prefs.inApp) {
      logAttempt({
        eventId: event.id,
        barnId: event.barnId,
        channel: "in_app",
        recipientUserId: userId,
        providerId: null,
        status: "alerts_off",
      });
      continue;
    }
    if (!channelAlreadySucceeded(event.barnId, event.id, "in_app", userId) && await claimBarnWatchAlertPair(event.barnId, event.id, "in_app", userId)) {
      try {
        const saved = await sendNotice({
          kind: "reproduction",
          to: [userId],
          actor: null,
          title: event.title || `${cameraName}: ${event.type}`,
          body: `${message} Open the live view.`,
          link,
          ref: `barn-watch:${event.barnId}:${event.id}:${userId}`,
          push: false,
        });
        logAttempt({
          eventId: event.id,
          barnId: event.barnId,
          channel: "in_app",
          recipientUserId: userId,
          providerId: null,
          status: saved.saved ? "sent" : "skipped",
        });
        await finishBarnWatchAlertPair(event.barnId, event.id, "in_app", userId, saved.saved ? "sent" : "failed");
      } catch (error) {
        console.warn("[barn-watch] in-app alert failed", {
          barnId: event.barnId,
          cameraId: event.cameraId,
          eventId: event.id,
          error: error instanceof Error ? error.message : "in_app_failed",
        });
        logAttempt({
          eventId: event.id,
          barnId: event.barnId,
          channel: "in_app",
          recipientUserId: userId,
          providerId: null,
          status: "failed",
        });
        await finishBarnWatchAlertPair(event.barnId, event.id, "in_app", userId, "failed");
      }
    }
    if (!prefs.push) {
      logAttempt({
        eventId: event.id,
        barnId: event.barnId,
        channel: "push",
        recipientUserId: userId,
        providerId: null,
        status: "alerts_off",
      });
      continue;
    }
    if (!vapid) {
      logAttempt({
        eventId: event.id,
        barnId: event.barnId,
        channel: "push",
        recipientUserId: userId,
        providerId: null,
        status: "provider not configured",
      });
      continue;
    }
    if (channelAlreadySucceeded(event.barnId, event.id, "push", userId)) {
      continue;
    }
    if (!(await claimBarnWatchAlertPair(event.barnId, event.id, "push", userId))) {
      continue;
    }
    try {
      const pushed = await sendBarnWatchPush(userId, {
        title: event.title || `${cameraName}: ${event.type}`,
        body: message,
        tag: `barn-watch-${event.id}`,
        url: link,
        eventId: event.id,
        barnId: event.barnId,
        ackPath: `/api/barns/${event.barnId}/watch-events/${event.id}/ack`,
        kind: "alert",
      });
      const pushStatus = pushed.sent ? "sent" : pushed.devices ? "failed" : "no_subscription";
      logAttempt({
        eventId: event.id,
        barnId: event.barnId,
        channel: "push",
        recipientUserId: userId,
        providerId: null,
        status: pushStatus,
      });
      await finishBarnWatchAlertPair(event.barnId, event.id, "push", userId, pushed.sent ? "sent" : "failed");
    } catch (error) {
      console.warn("[barn-watch] push alert failed", {
        barnId: event.barnId,
        cameraId: event.cameraId,
        eventId: event.id,
        error: error instanceof Error ? error.message : "push_failed",
      });
      logAttempt({
        eventId: event.id,
        barnId: event.barnId,
        channel: "push",
        recipientUserId: userId,
        providerId: null,
        status: "failed",
      });
      await finishBarnWatchAlertPair(event.barnId, event.id, "push", userId, "failed");
    }
  }
  return { vapid: Boolean(vapid), barn };
}

async function cancelIfWatchMode(state: StagedState) {
  if (state.acknowledged || state.test) return false;
  await hydrateBarnWatchMonitor();
  const event = eventById(state.eventId);
  if (event && isBarnWideWatchEvent(event)) return false;
  if (cameraAutomaticAlertsAllowed(state.barnId, state.cameraId)) return false;
  await cancelStagedEscalation(state, "cancelled: mode=watch");
  return true;
}

async function sendSmsStep(state: StagedState, repeat = false) {
  if (state.acknowledged) return;
  if (await cancelIfWatchMode(state)) return;
  const people = await onCallAudience(state.barnId);
  for (const userId of people) {
    const smsRound = repeat ? state.smsRound : 0;
    if (!repeat && channelAlreadySucceeded(state.barnId, state.eventId, "sms", userId)) continue;
    if (!(await claimBarnWatchAlertPair(state.barnId, state.eventId, "sms", userId, smsRound, 0))) continue;
    if (!(await getAlertPrefs(state.barnId, userId)).sms) {
      logAttempt({
        eventId: state.eventId,
        barnId: state.barnId,
        channel: "sms",
        recipientUserId: userId,
        providerId: null,
        status: "alerts_off",
      });
      continue;
    }
    const phone = await phoneFor(userId);
    if (!phone) {
      logAttempt({
        eventId: state.eventId,
        barnId: state.barnId,
        channel: "sms",
        recipientUserId: userId,
        providerId: null,
        status: "no_phone",
      });
      continue;
    }
    try {
      const sent = await sendTelnyxSms(phone, `${state.message} Reply SEEN or 1.`);
      rememberTextedPhone(state.eventId, phone, userId);
      logAttempt({
        eventId: state.eventId,
        barnId: state.barnId,
        channel: "sms",
        recipientUserId: userId,
        providerId: sent.id,
        status: sent.status,
      });
      await finishBarnWatchAlertPair(state.barnId, state.eventId, "sms", userId, sent.sent ? "sent" : "failed", smsRound, 0);
    } catch (error) {
      console.warn("[barn-watch] sms alert failed", {
        barnId: state.barnId,
        cameraId: state.cameraId,
        eventId: state.eventId,
        error: error instanceof Error ? error.message : "sms_failed",
      });
      logAttempt({
        eventId: state.eventId,
        barnId: state.barnId,
        channel: "sms",
        recipientUserId: userId,
        providerId: null,
        status: "failed",
      });
      await finishBarnWatchAlertPair(state.barnId, state.eventId, "sms", userId, "failed", smsRound, 0);
    }
  }
}

async function startCalls(state: StagedState) {
  if (state.acknowledged) return;
  if (await cancelIfWatchMode(state)) return;
  if (!callsConfigured()) {
    const people = await onCallAudience(state.barnId);
    for (const userId of people) {
      logAttempt({
        eventId: state.eventId,
        barnId: state.barnId,
        channel: "call",
        recipientUserId: userId,
        providerId: null,
        status: "provider not configured",
      });
    }
    state.step = 4;
    schedule(state, smsRepeatSeconds() * 1000, () => {
      void repeatSms(state.eventId);
    });
    return;
  }
  const existing = barnWatchEscalation(state.eventId);
  if (!existing) {
    startEscalation({
      eventId: state.eventId,
      barnId: state.barnId,
      cameraId: state.cameraId,
      cameraName: state.cameraName,
      barnName: state.barnName,
      type: "foaling",
    });
  }
  const alreadyPlaced = attemptsForEvent(state.barnId, state.eventId).some(
    (row) => row.channel === "call" && row.status === "placed",
  );
  try {
    if (!alreadyPlaced && !existing?.callControlId) {
      const { escalate } = await import("./barnWatchCalls.js");
      await escalate(state.eventId);
    }
  } catch (error) {
    console.warn("[barn-watch] call alert failed", {
      barnId: state.barnId,
      cameraId: state.cameraId,
      eventId: state.eventId,
      error: error instanceof Error ? error.message : "call_failed",
    });
    logAttempt({
      eventId: state.eventId,
      barnId: state.barnId,
      channel: "call",
      recipientUserId: null,
      providerId: null,
      status: "failed",
    });
  }
  const callState = barnWatchEscalation(state.eventId);
  if (callState?.callControlId) {
    logAttempt({
      eventId: state.eventId,
      barnId: state.barnId,
      channel: "call",
      recipientUserId: callState.callingUserId,
      providerId: callState.callControlId,
      status: "placed",
    });
  } else if (callsConfigured()) {
    logAttempt({
      eventId: state.eventId,
      barnId: state.barnId,
      channel: "call",
      recipientUserId: null,
      providerId: null,
      status: "no_recipient",
    });
  }
  schedule(state, Math.max(5, escalationSeconds()) * 1000, () => {
    void afterCallWindow(state.eventId);
  });
}

async function afterCallWindow(eventId: string) {
  const state = staged.get(eventId);
  if (!state || state.acknowledged) return;
  if (await cancelIfWatchMode(state)) return;
  const callState = barnWatchEscalation(eventId);
  if (callState && !callState.acknowledged && callState.round <= callRounds() && callState.callControlId) {
    schedule(state, Math.max(5, escalationSeconds()) * 1000, () => {
      void afterCallWindow(eventId);
    });
    return;
  }
  if (callState && !callState.acknowledged && callState.round <= callRounds()) {
    const { escalate } = await import("./barnWatchCalls.js");
    await escalate(eventId);
    schedule(state, Math.max(5, escalationSeconds()) * 1000, () => {
      void afterCallWindow(eventId);
    });
    return;
  }
  state.step = 4;
  schedule(state, smsRepeatSeconds() * 1000, () => {
    void repeatSms(eventId);
  });
}

async function repeatSms(eventId: string) {
  const state = staged.get(eventId);
  if (!state || state.acknowledged) return;
  if (await cancelIfWatchMode(state)) return;
  state.smsRound += 1;
  await sendSmsStep(state, true);
  schedule(state, smsRepeatSeconds() * 1000, () => {
    void repeatSms(eventId);
  });
}

async function advanceFromStep1(eventId: string) {
  const state = staged.get(eventId);
  if (!state || state.acknowledged) return;
  if (await cancelIfWatchMode(state)) return;
  state.step = 2;
  await sendSmsStep(state);
  schedule(state, escalationSeconds() * 1000, () => {
    void advanceFromStep2(eventId);
  });
}

async function advanceFromStep2(eventId: string) {
  const state = staged.get(eventId);
  if (!state || state.acknowledged) return;
  if (await cancelIfWatchMode(state)) return;
  state.step = 3;
  await startCalls(state);
}

async function sendPauseSmsFallback(event: BarnWatchEvent, userId: string, message: string) {
  if (channelAlreadySucceeded(event.barnId, event.id, "sms", userId)) return;
  if (!(await claimBarnWatchAlertPair(event.barnId, event.id, "sms", userId, 0, 0))) return;
  if (!(await getAlertPrefs(event.barnId, userId)).sms) {
    logAttempt({
      eventId: event.id,
      barnId: event.barnId,
      channel: "sms",
      recipientUserId: userId,
      providerId: null,
      status: "alerts_off",
    });
    await finishBarnWatchAlertPair(event.barnId, event.id, "sms", userId, "failed", 0, 0);
    return;
  }
  const phone = await phoneFor(userId);
  if (!phone) {
    logAttempt({
      eventId: event.id,
      barnId: event.barnId,
      channel: "sms",
      recipientUserId: userId,
      providerId: null,
      status: "no_phone",
    });
    await finishBarnWatchAlertPair(event.barnId, event.id, "sms", userId, "failed", 0, 0);
    return;
  }
  try {
    const sent = await sendTelnyxSms(phone, `${message} Reply SEEN or 1.`);
    rememberTextedPhone(event.id, phone, userId);
    logAttempt({
      eventId: event.id,
      barnId: event.barnId,
      channel: "sms",
      recipientUserId: userId,
      providerId: sent.id,
      status: sent.status,
    });
    await finishBarnWatchAlertPair(event.barnId, event.id, "sms", userId, sent.sent ? "sent" : "failed", 0, 0);
  } catch (error) {
    console.warn("[barn-watch] pause sms fallback failed", {
      barnId: event.barnId,
      cameraId: event.cameraId,
      eventId: event.id,
      error: error instanceof Error ? error.message : "sms_failed",
    });
    logAttempt({
      eventId: event.id,
      barnId: event.barnId,
      channel: "sms",
      recipientUserId: userId,
      providerId: null,
      status: "failed",
    });
    await finishBarnWatchAlertPair(event.barnId, event.id, "sms", userId, "failed", 0, 0);
  }
}

export async function notifyPausePushOnly(event: BarnWatchEvent, cameraName: string) {
  const barn = await barnName(event.barnId);
  const camera = cameraName || cameraForBarn(event.barnId, event.cameraId)?.name || event.cameraId;
  const message = `${barn} camera ${camera} reported ${event.type} during cleaning pause.`;
  event.title = event.title || `${camera}: ${event.type} during cleaning pause`;
  const audience = await alertAudience(event.barnId);
  const link = `${liveViewPath(event.barnId, event.cameraId)}&event=${encodeURIComponent(event.id)}`;
  const vapid = barnWatchVapid();
  for (const userId of audience) {
    const prefs = await getAlertPrefs(event.barnId, userId);
    let pushDelivered = false;
    let needsSmsFallback = false;
    if (!prefs.push) {
      logAttempt({
        eventId: event.id,
        barnId: event.barnId,
        channel: "push",
        recipientUserId: userId,
        providerId: null,
        status: "alerts_off",
      });
      needsSmsFallback = true;
    } else if (!vapid) {
      logAttempt({
        eventId: event.id,
        barnId: event.barnId,
        channel: "push",
        recipientUserId: userId,
        providerId: null,
        status: "provider not configured",
      });
    } else if (channelAlreadySucceeded(event.barnId, event.id, "push", userId)) {
      pushDelivered = true;
    } else if (await claimBarnWatchAlertPair(event.barnId, event.id, "push", userId)) {
      try {
        const pushed = await sendBarnWatchPush(userId, {
          title: event.title,
          body: message,
          tag: `barn-watch-${event.id}`,
          url: link,
          eventId: event.id,
          barnId: event.barnId,
          ackPath: `/api/barns/${event.barnId}/watch-events/${event.id}/ack`,
          kind: "alert",
        });
        const pushStatus = pushed.sent ? "sent" : pushed.devices ? "failed" : "no_subscription";
        logAttempt({
          eventId: event.id,
          barnId: event.barnId,
          channel: "push",
          recipientUserId: userId,
          providerId: null,
          status: pushStatus,
        });
        await finishBarnWatchAlertPair(event.barnId, event.id, "push", userId, pushed.sent ? "sent" : "failed");
        pushDelivered = Boolean(pushed.sent);
        needsSmsFallback = !pushed.skipped && !pushed.sent && !pushed.devices;
      } catch (error) {
        console.warn("[barn-watch] pause push failed", {
          barnId: event.barnId,
          cameraId: event.cameraId,
          eventId: event.id,
          error: error instanceof Error ? error.message : "push_failed",
        });
        logAttempt({
          eventId: event.id,
          barnId: event.barnId,
          channel: "push",
          recipientUserId: userId,
          providerId: null,
          status: "failed",
        });
        await finishBarnWatchAlertPair(event.barnId, event.id, "push", userId, "failed");
      }
    }
    if (!pushDelivered && needsSmsFallback) {
      await sendPauseSmsFallback(event, userId, message);
    }
  }
  return { handled: true, escalated: false, pausePush: true, message };
}

async function cancelStagedEscalation(state: StagedState, status: string) {
  if (state.acknowledged) return;
  state.acknowledged = true;
  state.nextFireAt = null;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  logAttempt({
    eventId: state.eventId,
    barnId: state.barnId,
    channel: "in_app",
    recipientUserId: null,
    providerId: null,
    status,
  });
  await persistState(state);
  await acknowledgeBarnWatchEvent(state.eventId, "app", null);
}

export async function cancelCameraEscalationsForWatchMode(barnId: string, cameraId: string, actorUserId: string | null = null) {
  await hydrateBarnWatchMonitor();
  await hydrateBarnWatchEscalations();
  const cancelled: string[] = [];
  for (const state of [...staged.values()]) {
    if (state.barnId !== barnId || state.cameraId !== cameraId || state.acknowledged || state.test) continue;
    const event = eventById(state.eventId);
    if (event && isBarnWideWatchEvent(event)) continue;
    await cancelStagedEscalation(state, "cancelled: mode=watch");
    cancelled.push(state.eventId);
  }
  const { barnWatchEscalation, acknowledgeBarnWatchEvent: ackCall } = await import("./barnWatchCalls.js");
  const { barnWatchEventsForBarn, resolveBarnWatchEvent } = await import("./barnWatch.js");
  for (const event of barnWatchEventsForBarn(barnId)) {
    if (event.cameraId !== cameraId || event.test || isBarnWideWatchEvent(event)) continue;
    if (event.acknowledgedAt || event.resolvedAt) continue;
    resolveBarnWatchEvent(event.id);
    markBarnWatchEventAcked(event.id, null);
    const callState = barnWatchEscalation(event.id);
    if (callState && !callState.acknowledged) await ackCall(event.id, "app", null);
    if (!cancelled.includes(event.id)) cancelled.push(event.id);
  }
  if (cancelled.length) {
    await writeSettingsAudit({
      barnId,
      cameraId,
      actorUserId,
      source: "mode_watch_cancel",
      oldValue: { eventIds: cancelled },
      newValue: { cancelled: "mode=watch" },
    });
  }
  return cancelled;
}

export async function handleBarnWatchAlert(event: BarnWatchEvent, cameraName: string) {
  if (!holdsJobLease()) {
    queueStandbyBarnWatchDelivery(event, cameraName);
    return { handled: true, escalated: false, deferred: true, reason: "standby" };
  }
  return runAsBarnWatch(() => handleBarnWatchAlertInner(event, cameraName));
}

async function handleBarnWatchAlertInner(event: BarnWatchEvent, cameraName: string) {
  await hydrateBarnWatchMonitor();
  if (!event.test && !isBarnWideWatchEvent(event) && !cameraAutomaticAlertsAllowed(event.barnId, event.cameraId)) {
    event.suppressedReason = "watch_mode";
    const { persistBarnWatchEvent } = await import("./barnWatchEventStore.js");
    void persistBarnWatchEvent(event).catch((error) => {
      console.error("[barn-watch] watch-mode suppress write failed", error instanceof Error ? error.message : error);
    });
    return { handled: true, escalated: false, suppressed: true, suppressedReason: "watch_mode", reason: "watch_mode", message: "suppressed: watch mode" };
  }
  const { decideBarnWatchDelivery } = require("./barnWatchAlertControl") as typeof import("./barnWatchAlertControl");
  const decision = await decideBarnWatchDelivery(event);
  if (!decision.notify) {
    return { handled: true, escalated: false, suppressed: true, suppressedReason: decision.suppressedReason, message: "" };
  }
  if (decision.mode === "pause_push") {
    return notifyPausePushOnly(event, cameraName);
  }
  const barn = await barnName(event.barnId);
  const camera = cameraName || cameraForBarn(event.barnId, event.cameraId)?.name || event.cameraId;
  const testPrefix = event.test ? `TEST: Barn Watch daily check for ${barn}. Reply SEEN` : "";
  const message = event.test
    ? testPrefix
    : event.type === "foal_watch_offline"
      ? (event.title || `Barn Watch has stopped watching ${camera}`)
      : event.type === "horse_not_visible"
        ? (event.title || "Horse not in view")
        : `${barn} camera ${camera} reported ${event.type}.`;
  event.title = event.test ? testPrefix : event.type === "horse_not_visible" ? (event.title || "Horse not in view") : event.title;
  const severity = String(event.severity ?? "");
  if (event.type === "video_restored") {
    return { handled: true, escalated: false, message };
  }
  if (event.type === "horse_not_visible") {
    const { horseNotVisiblePushDue } = require("./barnWatchIngest") as typeof import("./barnWatchIngest");
    if (!horseNotVisiblePushDue(event.barnId, event.cameraId, event.id, event.at)) {
      return { handled: true, escalated: false, logged: true, message };
    }
    await notifyStep1(event, camera, barn, message);
    return { handled: true, escalated: false, warned: true, message };
  }
  if (!startsEscalation(event.type, severity) && severity === "info") {
    return { handled: true, escalated: false, logged: true, message };
  }
  if (!startsEscalation(event.type, severity) && (severity === "warn" || severity === "warning" || isWarnOnly(severity, event.type))) {
    await notifyStep1(event, camera, barn, message);
    return { handled: true, escalated: false, warned: true, message };
  }
  await notifyStep1(event, camera, barn, message);
  if (staged.has(event.id) || barnWatchEscalation(event.id)) {
    return { handled: true, escalated: true, resumed: true, message };
  }
  const state: StagedState = {
    eventId: event.id,
    barnId: event.barnId,
    cameraId: event.cameraId,
    cameraName: camera,
    barnName: barn,
    type: event.type,
    test: Boolean(event.test),
    message,
    step: 1,
    acknowledged: false,
    smsRound: 0,
    timer: null,
    nextFireAt: null,
    startedAt: new Date().toISOString(),
  };
  staged.set(event.id, state);
  await persistState(state);
  startEscalation({
    eventId: event.id,
    barnId: event.barnId,
    cameraId: event.cameraId,
    cameraName: camera,
    barnName: barn,
    type: "watch",
    test: Boolean(event.test),
    speak: event.test
      ? `${message}. Press 1 to acknowledge.`
      : event.type === "foal_watch_offline"
        ? `${event.title || `Barn Watch has stopped watching ${camera}`}. Press 1 to acknowledge.`
        : `Barn Watch alert at ${barn}, camera ${camera}. Press 1 to acknowledge.`,
  });
  schedule(state, escalationSeconds() * 1000, () => {
    void advanceFromStep1(event.id);
  });
  return { handled: true, escalated: true, message };
}

export async function acknowledgeStagedEvent(eventId: string, via: "app" | "sms" | "call", userId: string | null) {
  return runAsBarnWatch(() => acknowledgeStagedEventInner(eventId, via, userId));
}

async function acknowledgeStagedEventInner(eventId: string, via: "app" | "sms" | "call", userId: string | null) {
  const state = staged.get(eventId);
  if (state && !state.acknowledged) {
    state.acknowledged = true;
    state.nextFireAt = null;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    await persistState(state);
  }
  return acknowledgeBarnWatchEvent(eventId, via, userId);
}

function resumeWork(state: StagedState) {
  if (state.acknowledged) return;
  void cancelIfWatchMode(state).then((cancelled) => {
    if (cancelled || state.acknowledged) return;
    resumeWorkAfterModeCheck(state);
  });
}

function resumeWorkAfterModeCheck(state: StagedState) {
  if (state.acknowledged) return;
  if (state.step <= 1) {
    void advanceFromStep1(state.eventId);
    return;
  }
  if (state.step === 2) {
    void advanceFromStep2(state.eventId);
    return;
  }
  if (state.step === 3) {
    void afterCallWindow(state.eventId);
    return;
  }
  void repeatSms(state.eventId);
}

export async function hydrateBarnWatchEscalations() {
  return runAsBarnWatch(() => hydrateBarnWatchEscalationsInner());
}

async function hydrateBarnWatchEscalationsInner() {
  if (escalationsHydrated) return;
  const { hydrateBarnWatchEventLog } = require("./barnWatch") as typeof import("./barnWatch");
  await hydrateBarnWatchEventLog();
  let open: Awaited<ReturnType<typeof loadOpenEscalations>>;
  let savedAttempts: Awaited<ReturnType<typeof loadAttempts>>;
  try {
    [open, savedAttempts] = await Promise.all([loadOpenEscalations(), loadAttempts()]);
  } catch (error) {
    console.error("[barn-watch] escalation load failed; pending timers were left unchanged", error instanceof Error ? error.message : error);
    return;
  }
  await hydrateBarnWatchMonitor();
  escalationsHydrated = true;
  if (!attempts.length) {
    for (const row of savedAttempts) attempts.push(row);
  }
  for (const row of open) {
    if (staged.has(row.eventId)) continue;
    if (!eventById(row.eventId) && row.eventSnapshot.id) {
      storeBarnWatchEvent({
        id: String(row.eventSnapshot.id),
        barnId: row.barnId,
        cameraId: row.cameraId,
        type: String(row.eventSnapshot.type ?? row.type),
        confidence: row.eventSnapshot.confidence == null || row.eventSnapshot.confidence === ""
          ? null
          : Number(row.eventSnapshot.confidence),
        snapshotUrl: typeof row.eventSnapshot.snapshotUrl === "string" ? row.eventSnapshot.snapshotUrl : null,
        at: String(row.eventSnapshot.at ?? row.startedAt),
        receivedAt: String(row.eventSnapshot.receivedAt ?? row.startedAt),
        acknowledgedBy: row.eventSnapshot.acknowledgedBy ? String(row.eventSnapshot.acknowledgedBy) : null,
        acknowledgedAt: row.eventSnapshot.acknowledgedAt ? String(row.eventSnapshot.acknowledgedAt) : null,
        severity: typeof row.eventSnapshot.severity === "string" ? row.eventSnapshot.severity : undefined,
        test: row.test,
        title: typeof row.eventSnapshot.title === "string" ? row.eventSnapshot.title : undefined,
      });
    }
    restoreCallEscalation({
      eventId: row.eventId,
      barnId: row.barnId,
      cameraId: row.cameraId,
      cameraName: row.cameraName,
      barnName: row.barnName,
      type: "watch",
      test: row.test,
      acknowledged: row.acknowledged,
      acknowledgedBy: row.acknowledgedBy,
      acknowledgedVia: row.acknowledgedVia === "app" || row.acknowledgedVia === "sms" || row.acknowledgedVia === "call" ? row.acknowledgedVia : null,
      round: row.callRound,
      index: row.callIndex,
      callingUserId: row.callingUserId,
      callControlId: row.callControlId,
      texted: row.texted,
    });
    const state: StagedState = {
      eventId: row.eventId,
      barnId: row.barnId,
      cameraId: row.cameraId,
      cameraName: row.cameraName,
      barnName: row.barnName,
      type: row.type,
      test: row.test,
      message: row.message,
      step: row.step,
      acknowledged: false,
      smsRound: row.smsRound,
      timer: null,
      nextFireAt: row.nextFireAt,
      startedAt: row.startedAt,
    };
    staged.set(row.eventId, state);
    const restoredEvent = eventById(row.eventId);
    if (!row.test && !(restoredEvent && isBarnWideWatchEvent(restoredEvent)) && !cameraAutomaticAlertsAllowed(row.barnId, row.cameraId)) {
      await cancelStagedEscalation(state, "cancelled: mode=watch");
      continue;
    }
    const wait = row.nextFireAt ? Math.max(0, Date.parse(row.nextFireAt) - Date.now()) : 0;
    schedule(state, wait, () => resumeWork(state));
  }
}

export type OwnerTestChannel = "push" | "sms" | "call";

export function parseOwnerTestChannels(raw: unknown): OwnerTestChannel[] | null {
  const parts: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) parts.push(String(item ?? ""));
  } else if (typeof raw === "string") {
    parts.push(...raw.split(","));
  } else {
    return null;
  }
  const channels: OwnerTestChannel[] = [];
  for (const part of parts) {
    const value = part.trim().toLowerCase();
    if (!value) continue;
    const channel: OwnerTestChannel | null =
      value === "sms" || value === "text"
        ? "sms"
        : value === "push" || value === "inapp" || value === "in_app"
          ? "push"
          : value === "call" || value === "phone"
            ? "call"
            : null;
    if (!channel) return null;
    if (!channels.includes(channel)) channels.push(channel);
  }
  return channels.length ? channels : null;
}

export async function deliverOwnerChannelTest(input: {
  event: BarnWatchEvent;
  cameraName: string;
  barnName: string;
  userId: string;
  channels: OwnerTestChannel[];
}) {
  return runAsBarnWatch(() => deliverOwnerChannelTestInner(input));
}

async function deliverOwnerChannelTestInner(input: {
  event: BarnWatchEvent;
  cameraName: string;
  barnName: string;
  userId: string;
  channels: OwnerTestChannel[];
}) {
  const title = input.event.title || `TEST: Barn Watch alert check for ${input.barnName}. Reply SEEN`;
  const message = `${title} This test goes only to the barn owner.`;
  const link = `${liveViewPath(input.event.barnId, input.event.cameraId)}&event=${encodeURIComponent(input.event.id)}`;
  const result: {
    push?: { delivered: boolean; inApp: boolean; devices: number; status: string };
    sms?: { delivered: boolean; id: string | null; status: string };
    call?: { placed: boolean; reason: string | null; callControlId: string | null };
  } = {};

  if (input.channels.includes("push")) {
    const saved = await sendNotice({
      kind: "reproduction",
      to: [input.userId],
      actor: null,
      title,
      body: `${message} Open the live view.`,
      link,
      ref: `barn-watch-test:${input.event.barnId}:${input.event.id}:${input.userId}`,
      push: false,
    });
    const vapid = barnWatchVapid();
    let devices = 0;
    let pushed = 0;
    let status = "sent";
    if (!vapid) {
      status = saved.saved ? "in_app" : "provider not configured";
    } else {
      const push = await sendBarnWatchPush(input.userId, {
        title,
        body: message,
        tag: `barn-watch-${input.event.id}`,
        url: link,
        eventId: input.event.id,
        barnId: input.event.barnId,
        ackPath: `/api/barns/${input.event.barnId}/watch-events/${input.event.id}/ack`,
        kind: "alert",
      });
      devices = push.devices ?? 0;
      pushed = push.sent;
      status = pushed ? "sent" : devices ? "failed" : saved.saved ? "no_subscription" : "skipped";
    }
    logAttempt({
      eventId: input.event.id,
      barnId: input.event.barnId,
      channel: "push",
      recipientUserId: input.userId,
      providerId: null,
      status,
    });
    result.push = {
      delivered: Boolean(saved.saved || pushed),
      inApp: Boolean(saved.saved),
      devices: pushed,
      status,
    };
  }

  if (input.channels.includes("sms")) {
    const phone = await phoneFor(input.userId);
    if (!phone) {
      logAttempt({
        eventId: input.event.id,
        barnId: input.event.barnId,
        channel: "sms",
        recipientUserId: input.userId,
        providerId: null,
        status: "no_phone",
      });
      result.sms = { delivered: false, id: null, status: "no_phone" };
    } else {
      const sent = await sendTelnyxSms(phone, `${title} Reply SEEN or 1.`);
      if (sent.sent) rememberTextedPhone(input.event.id, phone, input.userId);
      logAttempt({
        eventId: input.event.id,
        barnId: input.event.barnId,
        channel: "sms",
        recipientUserId: input.userId,
        providerId: sent.id,
        status: sent.status,
      });
      result.sms = { delivered: sent.sent, id: sent.id, status: sent.status };
    }
  }

  if (input.channels.includes("call")) {
    const placed = await placeOwnerTestCall({
      eventId: input.event.id,
      barnId: input.event.barnId,
      cameraId: input.event.cameraId,
      cameraName: input.cameraName,
      barnName: input.barnName,
      userId: input.userId,
    });
    logAttempt({
      eventId: input.event.id,
      barnId: input.event.barnId,
      channel: "call",
      recipientUserId: input.userId,
      providerId: placed.ok ? placed.callControlId : null,
      status: placed.ok ? "placed" : placed.reason,
    });
    result.call = {
      placed: placed.ok,
      reason: placed.ok ? null : placed.reason,
      callControlId: placed.ok ? placed.callControlId : null,
    };
  }

  return result;
}

export function isBarnWatchAckText(text: string) {
  const word = text.trim().toUpperCase().replace(/[^A-Z0-9 ]/g, "");
  return word === "SEEN" || word === "1" || word === "SEEN IT";
}

export async function notifyCameraBackOnline(barnId: string, cameraId: string, cameraName: string) {
  return runAsBarnWatch(() => notifyCameraBackOnlineInner(barnId, cameraId, cameraName));
}

async function notifyCameraBackOnlineInner(barnId: string, cameraId: string, cameraName: string) {
  await hydrateBarnWatchMonitor();
  if (cameraName !== "the barn" && !cameraAutomaticAlertsAllowed(barnId, cameraId)) return;
  const barn = await barnName(barnId);
  const audience = await alertAudience(barnId);
  const message = `Barn Watch watching restored for ${cameraName} at ${barn}.`;
  for (const userId of audience) {
    if (!(await getAlertPrefs(barnId, userId)).inApp) continue;
    await sendNotice({
      kind: "reproduction",
      to: [userId],
      actor: null,
      title: `Barn Watch watching restored for ${cameraName}`,
      body: message,
      link: liveViewPath(barnId, cameraId),
      ref: `barn-watch-online:${barnId}:${cameraId}:${Date.now()}:${userId}`,
      push: false,
    });
    if (barnWatchVapid() && (await getAlertPrefs(barnId, userId)).push) {
      await sendBarnWatchPush(userId, {
        title: `Barn Watch watching restored for ${cameraName}`,
        body: message,
        tag: `barn-watch-online-${barnId}-${cameraId}`,
        url: liveViewPath(barnId, cameraId),
        kind: "alert",
      });
    }
  }
}

export function stagedSpeakPayload(state: { barnName: string; cameraName: string; test?: boolean; message?: string }) {
  if (state.test) return `${state.message || `TEST: Barn Watch daily check for ${state.barnName}. Reply SEEN`}. Press 1 to acknowledge.`;
  return `Foaling alert at ${state.barnName}, camera ${state.cameraName}. Press 1 to acknowledge.`;
}

export { siteOrigin };
