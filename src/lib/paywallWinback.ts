import { alertTypeOn } from "./alertFlags";
import { notify, notifySettled } from "./notify";
import { hasPushSubscription, emailUnsubscribed } from "./alertStore";
import { sendAlertSms } from "./alertSms";
import { supabase } from "./supabase";
import { hipAiCard, promisedHipAiFreeLookups } from "./hipAiPaywall";

const DAY = 24 * 60 * 60 * 1000;

type Lapse = {
  userId: string;
  reason: "paywall_shown_no_purchase" | "save_card_dismissed" | "inactive_after_limit";
  hipLabel: string;
  limitHitAt: number | null;
  lastSeenAt: number;
  sent: number;
  lastSentAt: number | null;
  bonusGrantedAt: number | null;
  bonusUntil: number | null;
  purchased: boolean;
  returned: boolean;
};

const memory = {
  lapses: new Map<string, Lapse>(),
  events: [] as { userId: string; event: string; channel?: string }[],
  smsDay: "",
  smsSent: 0,
};

export function paywallWinbackOn() {
  return (process.env.FEATURE_PAYWALL_WINBACK ?? "").trim() === "on";
}

export function winbackSmsDailyCap() {
  const raw = Number((process.env.WINBACK_SMS_DAILY_CAP ?? "25").trim());
  return Number.isInteger(raw) && raw >= 0 ? raw : 25;
}

export function resetPaywallWinbackMemory() {
  memory.lapses.clear();
  memory.events.length = 0;
  memory.smsDay = "";
  memory.smsSent = 0;
}

function lapse(userId: string): Lapse {
  const existing = memory.lapses.get(userId);
  if (existing) return existing;
  const created: Lapse = {
    userId,
    reason: "paywall_shown_no_purchase",
    hipLabel: "a hip you viewed",
    limitHitAt: null,
    lastSeenAt: Date.now(),
    sent: 0,
    lastSentAt: null,
    bonusGrantedAt: null,
    bonusUntil: null,
    purchased: false,
    returned: false,
  };
  memory.lapses.set(userId, created);
  return created;
}

export function notePaywallWinbackEvent(userId: string, event: Lapse["reason"] | "winback_opened" | "winback_returned" | "winback_purchased", hipLabel?: string) {
  const row = lapse(userId);
  if (event === "winback_opened" || event === "winback_returned" || event === "winback_purchased") {
    if (event === "winback_returned") row.returned = true;
    if (event === "winback_purchased") row.purchased = true;
    memory.events.push({ userId, event });
    return;
  }
  row.reason = event;
  row.lastSeenAt = Date.now();
  if (hipLabel) row.hipLabel = hipLabel;
  if (event === "inactive_after_limit" && !row.limitHitAt) row.limitHitAt = Date.now();
  memory.events.push({ userId, event });
}

export function hipAiBonusLookOpen(userId: string, now = Date.now()) {
  const row = memory.lapses.get(userId);
  return !!row?.bonusUntil && row.bonusUntil > now;
}

export function paywallWinbackReport() {
  const count = (event: string) => memory.events.filter((row) => row.event === event).length;
  return {
    paywallShownNoPurchase: count("paywall_shown_no_purchase"),
    saveCardDismissed: count("save_card_dismissed"),
    inactiveAfterLimit: count("inactive_after_limit"),
    sent: count("winback_sent"),
    opened: count("winback_opened"),
    returned: count("winback_returned"),
    purchased: count("winback_purchased"),
    smsSent: memory.smsSent,
  };
}

function messageFor(row: Lapse, now: number) {
  if (row.bonusGrantedAt == null) {
    row.bonusGrantedAt = now;
    row.bonusUntil = now + 2 * DAY;
    return {
      title: "One more free hip analysis",
      body: `A fresh look is waiting on ${row.hipLabel}. This bonus analysis is free for 48 hours.`,
    };
  }
  if (hipAiCard(row.userId)?.paymentMethodId) {
    return {
      title: "Your saved card is ready",
      body: `${row.hipLabel} still has the analysis you opened. Your saved card makes the next unlock one tap.`,
    };
  }
  return {
    title: "A new result on a hip you viewed",
    body: `${row.hipLabel} just got a new sibling result. Open the hip to see what changed.`,
  };
}

function canSend(row: Lapse, now: number) {
  if (row.purchased || row.sent >= 3) return false;
  if (row.lastSentAt && now - row.lastSentAt < 3 * DAY) return false;
  return true;
}

async function maybeSms(userId: string, title: string, body: string, now: number) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (memory.smsDay !== day) {
    memory.smsDay = day;
    memory.smsSent = 0;
  }
  if (memory.smsSent >= winbackSmsDailyCap()) return false;
  if (await hasPushSubscription(userId)) return false;
  if (!(await emailUnsubscribed(userId, "win_back"))) return false;
  const { data } = await supabase
    .from("accounts")
    .select("phone_e164,phone_verified_at,sms_opt_in_at,sms_opt_out_at,status")
    .eq("id", userId)
    .maybeSingle();
  if (!data || data.status !== "active" || !data.phone_e164 || !data.phone_verified_at || !data.sms_opt_in_at || data.sms_opt_out_at) return false;
  const result = await sendAlertSms({ to: String(data.phone_e164), text: `${title}. ${body} Reply STOP to opt out.` });
  if (result.sent || result.reason === "off" || result.reason === "test") {
    memory.smsSent += 1;
    memory.events.push({ userId, event: "winback_sent", channel: "sms" });
    return true;
  }
  return false;
}

export async function runPaywallWinback(now = Date.now()) {
  if (!paywallWinbackOn() || !alertTypeOn("win_back")) return 0;
  let sent = 0;
  for (const row of memory.lapses.values()) {
    if (row.limitHitAt) {
      const idleDays = (now - row.lastSeenAt) / DAY;
      if (idleDays >= 3) notePaywallWinbackEvent(row.userId, "inactive_after_limit");
    }
    const inactive3 = row.limitHitAt != null && now - row.lastSeenAt >= 3 * DAY;
    const inactive7 = row.limitHitAt != null && now - row.lastSeenAt >= 7 * DAY;
    const due = row.reason === "paywall_shown_no_purchase" || row.reason === "save_card_dismissed" || inactive3 || inactive7;
    if (!due || !canSend(row, now)) continue;
    const copy = messageFor(row, now);
    notify({
      kind: "win_back",
      to: [row.userId],
      title: copy.title,
      body: copy.body,
      link: "/auctions",
      ref: `paywall-winback:${row.userId}:${row.sent + 1}`,
    });
    await notifySettled();
    await maybeSms(row.userId, copy.title, copy.body, now);
    row.sent += 1;
    row.lastSentAt = now;
    memory.events.push({ userId: row.userId, event: "winback_sent", channel: "in_app" });
    sent += 1;
  }
  return sent;
}

export async function notePaywallLimitIfReached(userId: string, freeUsed: number) {
  const limit = await promisedHipAiFreeLookups(userId);
  if (freeUsed >= limit) {
    const row = lapse(userId);
    row.limitHitAt = row.limitHitAt ?? Date.now();
  }
}
