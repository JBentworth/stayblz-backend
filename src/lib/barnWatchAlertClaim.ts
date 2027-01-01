/**
 * Cross-process Barn Watch send claims. Postgres is the lock when 016 is applied.
 * Memory is only a same-process fallback until that table exists.
 */
import { supabase } from "./supabase";

const NIL_USER = "00000000-0000-4000-8000-000000000000";
const memoryClaims = new Map<string, { status: string; claimedAt: number }>();
const STALE_MS = 2 * 60 * 1000;

export type AlertClaimChannel = "in_app" | "push" | "sms" | "call" | "delivery";

function claimKey(barnId: string, eventId: string, channel: string, userId: string) {
  return `${barnId}:${eventId}:${channel}:${userId}`;
}

function memoryClaim(barnId: string, eventId: string, channel: AlertClaimChannel, userId: string) {
  const key = claimKey(barnId, eventId, channel, userId);
  const current = memoryClaims.get(key);
  const now = Date.now();
  if (!current || current.status === "failed" || (current.status === "sending" && now - current.claimedAt > STALE_MS)) {
    memoryClaims.set(key, { status: "sending", claimedAt: now });
    return true;
  }
  return false;
}

function memoryFinish(barnId: string, eventId: string, channel: AlertClaimChannel, userId: string, status: "sent" | "placed" | "failed") {
  const key = claimKey(barnId, eventId, channel, userId);
  const current = memoryClaims.get(key);
  if (!current || current.status !== "sending") return false;
  memoryClaims.set(key, { status, claimedAt: current.claimedAt });
  return true;
}

export function resetBarnWatchAlertClaims() {
  memoryClaims.clear();
}

export async function claimBarnWatchAlertPair(
  barnId: string,
  eventId: string,
  channel: AlertClaimChannel,
  userId: string | null,
) {
  const recipient = userId || NIL_USER;
  try {
    const { data, error } = await supabase.rpc("barn_watch_claim_alert_pair", {
      p_stable: barnId,
      p_event: eventId,
      p_channel: channel,
      p_user: recipient,
    });
    if (!error) return data === true;
  } catch {
    // Fall through to the same-process claim.
  }
  return memoryClaim(barnId, eventId, channel, recipient);
}

export async function finishBarnWatchAlertPair(
  barnId: string,
  eventId: string,
  channel: AlertClaimChannel,
  userId: string | null,
  status: "sent" | "placed" | "failed",
) {
  const recipient = userId || NIL_USER;
  try {
    const { data, error } = await supabase.rpc("barn_watch_finish_alert_pair", {
      p_stable: barnId,
      p_event: eventId,
      p_channel: channel,
      p_user: recipient,
      p_status: status,
    });
    if (!error) return data === true;
  } catch {
    // Fall through to the same-process claim.
  }
  return memoryFinish(barnId, eventId, channel, recipient, status);
}

export async function claimBarnWatchDelivery(barnId: string, eventId: string) {
  return claimBarnWatchAlertPair(barnId, eventId, "delivery", null);
}

export async function finishBarnWatchDelivery(barnId: string, eventId: string, ok: boolean) {
  return finishBarnWatchAlertPair(barnId, eventId, "delivery", null, ok ? "sent" : "failed");
}
