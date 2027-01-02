/**
 * Low-balance and provider-failure alerts for Jason.
 * Channels: Web Push, Resend email, Telnyx SMS. A channel with missing config is skipped.
 * SMS goes only to AI_SPEND_ALERT_PHONE. Email goes only to AI_SPEND_ALERT_EMAIL.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { deliver, pushConfig, type Target } from "./push";
import { normalizePhoneE164 } from "./sms";
import { aiSpendMeteringOn, loadAiSpendEvents } from "./aiSpendMeter";
import { burnRates, currentPrepaidBalances, hoursUntilEmpty } from "./aiSpendBalances";
import type { AiPriceProvider } from "./aiProviderPrices";

const PCT_25 = "pct_25";
const PCT_10 = "pct_10";
const BURN_48H = "burn_48h";
const HTTP_402 = "http_402";
const HTTP_429 = "http_429";
const BURN_THROTTLE_MS = 6 * 60 * 60 * 1000;
const HTTP_THROTTLE_MS = 15 * 60 * 1000;

type AlertState = { lastSentAt: number; lastRemainingUsd: number | null };
const memoryAlerts = new Map<string, AlertState>();
let scheduler: NodeJS.Timeout | null = null;
let alertFetch: typeof fetch = globalThis.fetch.bind(globalThis);
const sentLog: { channel: string; to: string; text: string }[] = [];

export function useAiSpendAlertFetch(next: typeof fetch | null) {
  alertFetch = next ?? globalThis.fetch.bind(globalThis);
}

export function aiSpendAlertLogForTests() {
  return sentLog.slice();
}

export function aiSpendAlertFiredForTests(provider: AiPriceProvider, threshold: string) {
  return memoryAlerts.has(alertKey(provider, threshold));
}

export function resetAiSpendAlertsForTests() {
  if (process.env.NODE_ENV !== "test") return;
  memoryAlerts.clear();
  sentLog.length = 0;
  alertFetch = globalThis.fetch.bind(globalThis);
  if (scheduler) clearInterval(scheduler);
  scheduler = null;
}

function alertKey(provider: AiPriceProvider, threshold: string) {
  return `${provider}:${threshold}`;
}

function adminEmail() {
  const value = (process.env.AI_SPEND_ALERT_EMAIL ?? "").trim();
  return value.includes("@") ? value : null;
}

function adminPhone() {
  return normalizePhoneE164(process.env.AI_SPEND_ALERT_PHONE ?? "");
}

function adminUserId() {
  const value = (process.env.AI_SPEND_ALERT_USER_ID ?? "").trim();
  return /^[0-9a-f-]{36}$/i.test(value) ? value : null;
}

async function readState(provider: AiPriceProvider, threshold: string): Promise<AlertState | null> {
  const key = alertKey(provider, threshold);
  const memory = memoryAlerts.get(key) ?? null;
  try {
    const { data, error } = await supabase
      .from("ai_provider_spend_alerts")
      .select("last_sent_at,last_remaining_usd")
      .eq("provider", provider)
      .eq("threshold_key", threshold)
      .maybeSingle();
    if (error || !data) return memory;
    const lastSentAt = Date.parse(String(data.last_sent_at));
    if (memory && memory.lastSentAt > lastSentAt) return memory;
    return { lastSentAt, lastRemainingUsd: data.last_remaining_usd == null ? null : Number(data.last_remaining_usd) };
  } catch {
    return memory;
  }
}

async function writeState(provider: AiPriceProvider, threshold: string, remainingUsd: number | null) {
  const lastSentAt = Date.now();
  memoryAlerts.set(alertKey(provider, threshold), { lastSentAt, lastRemainingUsd: remainingUsd });
  try {
    const { error } = await supabase.from("ai_provider_spend_alerts").upsert({
      provider,
      threshold_key: threshold,
      last_sent_at: new Date(lastSentAt).toISOString(),
      last_remaining_usd: remainingUsd,
    }, { onConflict: "provider,threshold_key" });
    if (error && !schemaMissing(error)) console.warn("[ai-spend] alert state could not be saved");
  } catch {
    // Memory still dedupes inside this process.
  }
}

export async function clearAiSpendAlertState(provider: AiPriceProvider) {
  for (const threshold of [PCT_25, PCT_10, BURN_48H, HTTP_402, HTTP_429]) {
    memoryAlerts.delete(alertKey(provider, threshold));
  }
  try {
    await supabase.from("ai_provider_spend_alerts").delete().eq("provider", provider);
  } catch {
    // Next evaluation can send again from memory.
  }
}

async function lookupAdminUserId() {
  const named = adminUserId();
  if (named) return named;
  const email = adminEmail();
  if (!email) return null;
  try {
    const { data } = await supabase.from("accounts").select("id").eq("email", email).maybeSingle();
    return data?.id ? String(data.id) : null;
  } catch {
    return null;
  }
}

async function sendPush(title: string, body: string) {
  if (!pushConfig()) return { sent: false, reason: "off" as const };
  const userId = await lookupAdminUserId();
  if (!userId) return { sent: false, reason: "no_admin" as const };
  try {
    const { data } = await supabase.from("push_subscriptions").select("endpoint,p256dh,auth").eq("user_id", userId).limit(10);
    const targets = (data ?? [])
      .filter((row) => row.endpoint && row.p256dh && row.auth)
      .map((row) => ({ userId, endpoint: String(row.endpoint), p256dh: String(row.p256dh), auth: String(row.auth) })) as Target[];
    if (!targets.length) return { sent: false, reason: "no_device" as const };
    const pushed = await deliver(targets, () => ({
      kind: "alert",
      alert: "ai_spend",
      tag: "ai-spend",
      url: "/admin",
      title,
      body,
    }));
    if (pushed) sentLog.push({ channel: "push", to: userId, text: body });
    return { sent: pushed > 0, reason: pushed ? undefined : "push" };
  } catch {
    return { sent: false, reason: "error" as const };
  }
}

async function sendEmail(subject: string, text: string) {
  const to = adminEmail();
  if (!to) return { sent: false, reason: "unset" as const };
  const ready =
    (process.env.EMAIL_PROVIDER ?? "").trim().toLowerCase() === "resend" &&
    !!(process.env.RESEND_API_KEY ?? "").trim() &&
    !!(process.env.EMAIL_FROM ?? "").trim();
  if (!ready) return { sent: false, reason: "off" as const };
  if (process.env.NODE_ENV === "test" && process.env.AI_SPEND_ALERT_LIVE !== "on") {
    sentLog.push({ channel: "email", to, text });
    return { sent: true };
  }
  try {
    const response = await alertFetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY!.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM!.trim(),
        to: [to],
        subject,
        text,
      }),
    });
    if (!response.ok) return { sent: false, reason: "provider" as const };
    sentLog.push({ channel: "email", to, text });
    return { sent: true };
  } catch {
    return { sent: false, reason: "error" as const };
  }
}

async function sendSms(text: string) {
  const to = adminPhone();
  if (!to) return { sent: false, reason: "unset" as const };
  const key = (process.env.TELNYX_API_KEY ?? "").trim();
  const from = normalizePhoneE164(process.env.TELNYX_FROM_NUMBER ?? "") ?? (process.env.TELNYX_FROM_NUMBER ?? "").trim();
  const profile = (process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim();
  if (!key || !from || !profile) return { sent: false, reason: "off" as const };
  if (process.env.NODE_ENV === "test" && process.env.AI_SPEND_ALERT_LIVE !== "on") {
    sentLog.push({ channel: "sms", to, text });
    return { sent: true };
  }
  try {
    const response = await alertFetch("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to,
        from,
        text,
        messaging_profile_id: profile,
      }),
    });
    if (!response.ok) return { sent: false, reason: "provider" as const };
    sentLog.push({ channel: "sms", to, text });
    return { sent: true };
  } catch {
    return { sent: false, reason: "error" as const };
  }
}

export async function sendAiSpendAlert(input: { title: string; body: string }) {
  const [push, email, sms] = await Promise.all([
    sendPush(input.title, input.body),
    sendEmail(input.title, input.body),
    sendSms(`${input.title}. ${input.body}`.slice(0, 300)),
  ]);
  return { push, email, sms };
}

async function maybeSend(provider: AiPriceProvider, threshold: string, remainingUsd: number | null, title: string, body: string, throttleMs: number | null) {
  const state = await readState(provider, threshold);
  if (state) {
    if (throttleMs == null) return false;
    if (Date.now() - state.lastSentAt < throttleMs) return false;
  }
  await sendAiSpendAlert({ title, body });
  await writeState(provider, threshold, remainingUsd);
  return true;
}

export async function alertProviderHttp(provider: AiPriceProvider, status: number) {
  if (!aiSpendMeteringOn()) return false;
  if (status !== 402 && status !== 429) return false;
  const threshold = status === 402 ? HTTP_402 : HTTP_429;
  const title = status === 402 ? `${provider} prepaid balance refused a call` : `${provider} rate-limited a call`;
  const body = `${provider} returned HTTP ${status}. Customer requests still fail over as they do today. Check the prepaid balance.`;
  return maybeSend(provider, threshold, null, title, body, HTTP_THROTTLE_MS);
}

export async function evaluateAiSpendAlerts(now = Date.now()) {
  if (!aiSpendMeteringOn()) return { sent: [] as string[] };
  const sent: string[] = [];
  const balances = await currentPrepaidBalances();
  const events = await loadAiSpendEvents(new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString());
  for (const provider of ["gemini", "xai"] as const) {
    const balance = balances[provider];
    if (!balance || balance.remainingRatio == null) continue;
    const remaining = balance.remainingUsd;
    const ratio = balance.remainingRatio;
    if (ratio <= 0.1) {
      const fired = await maybeSend(
        provider,
        PCT_10,
        remaining,
        `${provider} prepaid balance is at 10%`,
        `${provider} has about $${remaining.toFixed(2)} left of the $${balance.setUsd.toFixed(2)} set at ${balance.setAt}.`,
        null,
      );
      if (fired) sent.push(`${provider}:${PCT_10}`);
    } else if (ratio <= 0.25) {
      const fired = await maybeSend(
        provider,
        PCT_25,
        remaining,
        `${provider} prepaid balance is at 25%`,
        `${provider} has about $${remaining.toFixed(2)} left of the $${balance.setUsd.toFixed(2)} set at ${balance.setAt}.`,
        null,
      );
      if (fired) sent.push(`${provider}:${PCT_25}`);
    } else {
      memoryAlerts.delete(alertKey(provider, PCT_25));
      memoryAlerts.delete(alertKey(provider, PCT_10));
    }
    const burn = burnRates(events, provider, now);
    const hours24 = hoursUntilEmpty(remaining, burn.usdPerDay24h);
    const hours7 = hoursUntilEmpty(remaining, burn.usdPerDay7d);
    const soon = [hours24, hours7].some((hours) => hours != null && hours <= 48);
    if (soon) {
      const fired = await maybeSend(
        provider,
        BURN_48H,
        remaining,
        `${provider} prepaid balance may run out within 48 hours`,
        `${provider} has about $${remaining.toFixed(2)} left. Trailing burn is $${burn.usdPerDay24h.toFixed(2)}/day over 24h and $${burn.usdPerDay7d.toFixed(2)}/day over 7d.`,
        BURN_THROTTLE_MS,
      );
      if (fired) sent.push(`${provider}:${BURN_48H}`);
    }
  }
  return { sent };
}

export function startAiSpendAlertScheduler() {
  if (!aiSpendMeteringOn() || process.env.NODE_ENV === "test") return false;
  if (scheduler) return true;
  scheduler = setInterval(() => {
    void evaluateAiSpendAlerts().catch(() => undefined);
  }, 5 * 60_000);
  scheduler.unref?.();
  return true;
}
