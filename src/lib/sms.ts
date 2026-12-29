/**
 * Telnyx SMS. Quiet when FEATURE_SMS is not exactly "on" or the Telnyx settings are missing,
 * the same way push stays quiet without its keys. Nothing here stores a secret.
 */
import { createPublicKey, verify, type KeyObject } from "node:crypto";

const GSM = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà".split(""),
);

const ED_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

let fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis);

export function useSmsFetch(next: typeof fetch | null) {
  fetchImpl = next ?? globalThis.fetch.bind(globalThis);
}

/** Shared Telnyx HTTP so tests can mock sends and number orders together. */
export function smsFetch(input: string, init?: RequestInit) {
  return fetchImpl(input, init);
}

/** US 10-digit numbers become +1. Anything else must already look like E.164. */
export function normalizePhoneE164(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const plus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  const national = !plus && digits.length === 10 ? `1${digits}` : digits;
  if (national.length < 8 || national.length > 15) return null;
  if (national.startsWith("0")) return null;
  return `+${national}`;
}

/** Barn client texts go to US numbers only: +1 and a 10-digit national number. */
export function normalizeUsPhoneE164(value: unknown): string | null {
  const e164 = normalizePhoneE164(value);
  return e164 && /^\+1[2-9][0-9]{9}$/.test(e164) ? e164 : null;
}

export function segmentCount(text: string) {
  const chars = [...text];
  const unicode = chars.some((ch) => !GSM.has(ch));
  const single = unicode ? 70 : 160;
  const multi = unicode ? 67 : 153;
  if (chars.length <= single) return 1;
  return Math.ceil(chars.length / multi);
}

export function smsPriceCents() {
  const raw = Number(process.env.SMS_PRICE_CENTS_PER_SEGMENT ?? 5);
  return Number.isInteger(raw) && raw >= 0 && raw <= 500 ? raw : 5;
}

/** The shared Stayblz messaging profile. Each barn still sends from its own number. */
export function smsConfigured() {
  return !!(
    process.env.TELNYX_API_KEY?.trim() &&
    process.env.TELNYX_MESSAGING_PROFILE_ID?.trim() &&
    process.env.TELNYX_PUBLIC_KEY?.trim()
  );
}

/** On only when the flag is exactly "on" and Telnyx is configured. */
export function smsAvailable() {
  return (process.env.FEATURE_SMS ?? "").trim() === "on" && smsConfigured();
}

export function telnyxKey(publicKey: string): KeyObject | null {
  try {
    const raw = Buffer.from(publicKey.trim(), "base64");
    const der = raw.length === 32 ? Buffer.concat([ED_PREFIX, raw]) : raw;
    return createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    return null;
  }
}

/** Telnyx signs `${timestamp}|${rawBody}` with Ed25519. */
export function verifyTelnyxSignature(body: Buffer, signature: string, timestamp: string, publicKey: string) {
  if (!signature || !timestamp || !publicKey) return false;
  const when = Number(timestamp);
  if (!Number.isFinite(when) || Math.abs(Date.now() / 1000 - when) > 5 * 60) return false;
  const key = telnyxKey(publicKey);
  if (!key) return false;
  try {
    const signed = Buffer.concat([Buffer.from(timestamp), Buffer.from("|"), body]);
    return verify(null, signed, key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export const STOP_WORDS = new Set(["STOP", "UNSUBSCRIBE", "CANCEL", "QUIT", "END", "STOPALL"]);
export const START_WORDS = new Set(["START", "UNSTOP"]);
export const HELP_WORDS = new Set(["HELP", "INFO"]);

export function optKeyword(body: string): "stop" | "start" | null {
  const word = body.trim().toUpperCase().split(/\s+/)[0] ?? "";
  if (STOP_WORDS.has(word)) return "stop";
  if (START_WORDS.has(word)) return "start";
  return null;
}

export function helpKeyword(body: string) {
  const word = body.trim().toUpperCase().split(/\s+/)[0] ?? "";
  return HELP_WORDS.has(word);
}

export const HELP_REPLY =
  "Stayblz barn texts: invoice and invite messages from this barn. Reply STOP to opt out. Help: https://stayblz-app.com";

export async function sendSms(input: { to: string; from: string; text: string; profileId?: string | null }): Promise<{ sent: boolean; id: string | null; segments: number; billedCents: number; reason?: string }> {
  const segments = segmentCount(input.text);
  const billedCents = segments * smsPriceCents();
  const profile = (input.profileId || process.env.TELNYX_MESSAGING_PROFILE_ID || "").trim();
  if (!smsAvailable() || !input.from || !profile) return { sent: false, id: null, segments, billedCents: 0, reason: "off" };
  try {
    const response = await fetchImpl("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.TELNYX_API_KEY!.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to: input.to,
        text: input.text,
        from: input.from,
        messaging_profile_id: profile,
      }),
    });
    if (!response.ok) {
      console.error(`[sms] telnyx refused the message (${response.status})`);
      return { sent: false, id: null, segments, billedCents: 0, reason: "provider" };
    }
    const payload = (await response.json().catch(() => null)) as { data?: { id?: string } } | null;
    return { sent: true, id: payload?.data?.id ?? null, segments, billedCents };
  } catch {
    console.error("[sms] telnyx send failed");
    return { sent: false, id: null, segments, billedCents: 0, reason: "error" };
  }
}

/** Short public pay link for a text: https://stayblz-app.com/pay/<token>. */
export function invoiceSmsPayUrl(token: string) {
  return `https://stayblz-app.com/pay/${token}`;
}

/** "2026-12-29" becomes "Dec 29". Anything else is left as written. */
export function invoiceSmsDueLabel(due: string) {
  const day = due.trim().slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return due;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.getTime())) return due;
  return date.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export function invoiceSmsText(input: { barn: string; number: string; amount: string; due: string; payUrl: string | null; includeStop: boolean }) {
  const due = invoiceSmsDueLabel(input.due);
  const lines = [`${input.barn}: Invoice ${input.number} for ${input.amount} is due ${due}.`];
  if (input.payUrl) lines.push(`View and pay: ${input.payUrl}`);
  if (input.includeStop) lines.push("Reply STOP to opt out.");
  return lines.join(" ");
}
