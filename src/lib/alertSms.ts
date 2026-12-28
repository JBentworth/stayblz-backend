/**
 * SMS fallback adapter for high-value engagement alerts.
 * Provider interface is generic; the only implementation is Telnyx.
 * Sends only when SMS_PROVIDER=telnyx and TELNYX_API_KEY, TELNYX_MESSAGING_PROFILE_ID,
 * and TELNYX_FROM_NUMBER are set. Otherwise it logs and returns sent: false.
 * This file does not sign up for Telnyx. Tests never set those keys, so nothing is sent.
 * Barn texting stays on the existing FEATURE_SMS path in lib/sms.ts.
 */
import { normalizePhoneE164, verifyTelnyxSignature } from "./sms";

export interface SmsSendResult {
  sent: boolean;
  id?: string | null;
  reason?: string;
}

export interface SmsProvider {
  name: string;
  configured(): boolean;
  send(input: { to: string; text: string }): Promise<SmsSendResult>;
}

let fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis);
export function useAlertSmsFetch(next: typeof fetch | null) {
  fetchImpl = next ?? globalThis.fetch.bind(globalThis);
}

export function alertSmsConfigured() {
  return telnyxProvider.configured();
}

const telnyxProvider: SmsProvider = {
  name: "telnyx",
  configured() {
    return (
      (process.env.SMS_PROVIDER ?? "").trim().toLowerCase() === "telnyx" &&
      !!(process.env.TELNYX_API_KEY ?? "").trim() &&
      !!(process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim() &&
      !!normalizePhoneE164(process.env.TELNYX_FROM_NUMBER ?? "")
    );
  },
  async send(input) {
    const to = normalizePhoneE164(input.to);
    const from = normalizePhoneE164(process.env.TELNYX_FROM_NUMBER ?? "");
    if (!to || !from) return { sent: false, reason: "phone" };
    const response = await fetchImpl("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.TELNYX_API_KEY!.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to,
        from,
        text: input.text.slice(0, 320),
        messaging_profile_id: process.env.TELNYX_MESSAGING_PROFILE_ID!.trim(),
      }),
    });
    if (!response.ok) {
      console.warn(`[alert-sms] provider refused the message (${response.status})`);
      return { sent: false, reason: "provider" };
    }
    const payload = (await response.json().catch(() => null)) as { data?: { id?: string } } | null;
    return { sent: true, id: payload?.data?.id ?? null };
  },
};

export function smsProvider(): SmsProvider | null {
  const name = (process.env.SMS_PROVIDER ?? "").trim().toLowerCase();
  if (name === "telnyx") return telnyxProvider;
  return null;
}

export async function sendAlertSms(input: { to: string; text: string }): Promise<SmsSendResult> {
  const to = normalizePhoneE164(input.to);
  if (!to) return { sent: false, reason: "phone" };
  const provider = smsProvider();
  if (!provider || !provider.configured()) {
    console.info("[alert-sms] skipped (SMS_PROVIDER / Telnyx settings not set)");
    return { sent: false, reason: "off" };
  }
  if (process.env.NODE_ENV === "test" && process.env.ALERT_SMS_LIVE !== "on") {
    console.info("[alert-sms] skipped in tests");
    return { sent: false, reason: "test" };
  }
  try {
    return await provider.send({ to, text: input.text });
  } catch {
    console.warn("[alert-sms] send failed");
    return { sent: false, reason: "error" };
  }
}

export function inboundKeyword(body: string): "stop" | "help" | "start" | null {
  const word = body.trim().toUpperCase().split(/\s+/)[0] ?? "";
  if (["STOP", "UNSUBSCRIBE", "CANCEL", "QUIT", "END"].includes(word)) return "stop";
  if (["HELP", "INFO"].includes(word)) return "help";
  if (["START", "UNSTOP", "YES"].includes(word)) return "start";
  return null;
}

export function verifyAlertTelnyxWebhook(body: Buffer, signature: string, timestamp: string) {
  return verifyTelnyxSignature(body, signature, timestamp, process.env.TELNYX_PUBLIC_KEY ?? "");
}

export function phoneFromTelnyx(value: unknown): string | null {
  if (typeof value === "string") return normalizePhoneE164(value);
  if (value && typeof value === "object" && "phone_number" in value) {
    return normalizePhoneE164((value as { phone_number?: string }).phone_number);
  }
  return null;
}

/** Mirror Telnyx inbound keywords and delivery status into engagement-alert SMS consent. Missing tables are ignored. */
export async function applyAlertSmsEvent(type: string, payload: Record<string, unknown>) {
  const { supabase } = await import("./supabase.js");
  const { recordAppEvent } = await import("./alertStore.js");
  if (type === "message.sent" || type === "message.finalized") {
    const errors = Array.isArray(payload.errors) ? payload.errors : [];
    await recordAppEvent(null, "alert_sms_status", {
      provider: "telnyx",
      event: type,
      id: typeof payload.id === "string" ? payload.id : null,
      failed: errors.length > 0,
    });
    const autoresponse = String(payload.autoresponse_type ?? payload.autoresponseType ?? "").toUpperCase();
    const from = phoneFromTelnyx(payload.from);
    if (autoresponse === "STOP" && from) await supabase.rpc("alert_sms_stop", { p_phone: from });
    if ((autoresponse === "START" || autoresponse === "UNSTOP") && from) await supabase.rpc("alert_sms_start", { p_phone: from });
    return { keyword: null as "stop" | "help" | "start" | null };
  }
  if (type !== "message.received" && type !== "") return { keyword: null as "stop" | "help" | "start" | null };
  const from = phoneFromTelnyx(payload.from);
  const text = typeof payload.text === "string" ? payload.text : "";
  const keyword = inboundKeyword(text);
  if (keyword === "stop" && from) await supabase.rpc("alert_sms_stop", { p_phone: from });
  if (keyword === "start" && from) await supabase.rpc("alert_sms_start", { p_phone: from });
  return { keyword };
}
