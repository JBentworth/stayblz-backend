/**
 * Cross-process Barn Watch send claims. Postgres is the lock when 016 is applied.
 * Memory is only a same-process fallback until that table exists.
 */
import { supabase } from "./supabase";

const NIL_USER = "00000000-0000-4000-8000-000000000000";
const memoryClaims = new Map<string, { status: string; claimedAt: number }>();
const STALE_MS = 2 * 60 * 1000;

export type AlertClaimChannel = "in_app" | "push" | "sms" | "call" | "delivery";

export type AlertClaimResult = {
  claimed: boolean;
  error: boolean;
  code: string | null;
};

function claimKey(barnId: string, eventId: string, channel: string, userId: string, round: number, attempt: number) {
  return `${barnId}:${eventId}:${channel}:${userId}:${round}:${attempt}`;
}

function memoryClaim(barnId: string, eventId: string, channel: AlertClaimChannel, userId: string, round: number, attempt: number) {
  const key = claimKey(barnId, eventId, channel, userId, round, attempt);
  const current = memoryClaims.get(key);
  const now = Date.now();
  if (!current || current.status === "failed" || (current.status === "sending" && now - current.claimedAt > STALE_MS)) {
    memoryClaims.set(key, { status: "sending", claimedAt: now });
    return true;
  }
  return false;
}

function memoryFinish(barnId: string, eventId: string, channel: AlertClaimChannel, userId: string, status: "sent" | "placed" | "failed", round: number, attempt: number) {
  const key = claimKey(barnId, eventId, channel, userId, round, attempt);
  const current = memoryClaims.get(key);
  if (!current || current.status !== "sending") return false;
  memoryClaims.set(key, { status, claimedAt: current.claimedAt });
  return true;
}

function errorCode(error: unknown) {
  if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code) {
    return String((error as { code?: unknown }).code);
  }
  if (error instanceof Error && error.message) return error.message;
  return "claim_rpc_failed";
}

function logClaimError(kind: "claim" | "finish", channel: string, error: unknown) {
  const code = errorCode(error);
  console.error("[barn-watch] alert claim rpc failed", {
    kind,
    channel,
    code,
    error: error instanceof Error ? error.message : code,
  });
  return code;
}

export function resetBarnWatchAlertClaims() {
  memoryClaims.clear();
}

export async function claimBarnWatchAlertPairResult(
  barnId: string,
  eventId: string,
  channel: AlertClaimChannel,
  userId: string | null,
  round = 0,
  attempt = 0,
): Promise<AlertClaimResult> {
  const recipient = userId || NIL_USER;
  try {
    const { data, error } = await supabase.rpc("barn_watch_claim_alert_pair", {
      p_stable: barnId,
      p_event: eventId,
      p_channel: channel,
      p_user: recipient,
      p_round: round,
      p_attempt: attempt,
    });
    if (!error) return { claimed: data === true, error: false, code: null };
    const code = logClaimError("claim", channel, error);
    return { claimed: memoryClaim(barnId, eventId, channel, recipient, round, attempt), error: true, code };
  } catch (error) {
    const code = logClaimError("claim", channel, error);
    return { claimed: memoryClaim(barnId, eventId, channel, recipient, round, attempt), error: true, code };
  }
}

export async function claimBarnWatchAlertPair(
  barnId: string,
  eventId: string,
  channel: AlertClaimChannel,
  userId: string | null,
  round = 0,
  attempt = 0,
) {
  return (await claimBarnWatchAlertPairResult(barnId, eventId, channel, userId, round, attempt)).claimed;
}

export async function finishBarnWatchAlertPair(
  barnId: string,
  eventId: string,
  channel: AlertClaimChannel,
  userId: string | null,
  status: "sent" | "placed" | "failed",
  round = 0,
  attempt = 0,
) {
  const recipient = userId || NIL_USER;
  try {
    const { data, error } = await supabase.rpc("barn_watch_finish_alert_pair", {
      p_stable: barnId,
      p_event: eventId,
      p_channel: channel,
      p_user: recipient,
      p_status: status,
      p_round: round,
      p_attempt: attempt,
    });
    if (!error) return data === true;
    logClaimError("finish", channel, error);
  } catch (error) {
    logClaimError("finish", channel, error);
  }
  return memoryFinish(barnId, eventId, channel, recipient, status, round, attempt);
}

export async function readBarnWatchAlertClaimStatus(
  barnId: string,
  eventId: string,
  channel: AlertClaimChannel,
  userId: string | null,
  round = 0,
  attempt = 0,
) {
  const recipient = userId || NIL_USER;
  try {
    const { data, error } = await supabase
      .from("barn_watch_alert_claims")
      .select("status")
      .eq("stable_id", barnId)
      .eq("event_id", eventId)
      .eq("channel", channel)
      .eq("recipient_user_id", recipient)
      .eq("round", round)
      .eq("attempt", attempt)
      .maybeSingle();
    if (!error && data?.status) return String(data.status);
  } catch {
    // Fall through to the same-process claim.
  }
  return memoryClaims.get(claimKey(barnId, eventId, channel, recipient, round, attempt))?.status ?? null;
}

export async function claimBarnWatchDelivery(barnId: string, eventId: string) {
  return claimBarnWatchAlertPair(barnId, eventId, "delivery", null);
}

export async function finishBarnWatchDelivery(barnId: string, eventId: string, ok: boolean) {
  return finishBarnWatchAlertPair(barnId, eventId, "delivery", null, ok ? "sent" : "failed");
}
