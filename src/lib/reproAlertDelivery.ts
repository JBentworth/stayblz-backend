/**
 * Independent foaling-alert channels: bell/push, email, and SMS.
 * A failed or missing push subscription never blocks email or SMS.
 * Reuses notify() / sendNotice, Resend transactional mail, and Telnyx alert SMS.
 */
import { supabase } from "./supabase";
import { sendNotice } from "./notify";
import { sendTransactionalEmail, stayblzEmailHtml, escapeHtml, transactionalEmailConfigured } from "./transactionalEmail";
import { alertSmsConfigured, sendAlertSms } from "./alertSms";
import { normalizePhoneE164 } from "./sms";
import { schemaMissing, warnOnce } from "./schemaGap";
import { siteOrigin } from "./site";

export type AlertKind = "reminder" | "daily_summary" | "test";
export type ChannelName = "push" | "dm" | "email" | "sms";
export type ChannelStatus = "sent" | "skipped" | "failed";
export type ChannelResult = { ok: boolean; status: ChannelStatus; detail: string };

export type DeliveryRecipient = {
  id: string;
  stable_id: string;
  user_id: string;
  email_backup?: boolean;
  sms_backup?: boolean;
  backup_email?: string | null;
  backup_phone?: string | null;
  push_reminders?: boolean;
};

export type DeliveryPayload = {
  alertKind: AlertKind;
  refId: string;
  title: string;
  body: string;
  link: string;
};

const clip = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

export function channelResult(status: ChannelStatus, detail: string): ChannelResult {
  return { ok: status === "sent", status, detail };
}

export async function recordDelivery(
  recipient: Pick<DeliveryRecipient, "id" | "stable_id" | "user_id">,
  payload: Pick<DeliveryPayload, "alertKind" | "refId">,
  channel: ChannelName,
  result: ChannelResult,
) {
  const { error } = await supabase.from("repro_alert_deliveries").insert({
    stable_id: recipient.stable_id,
    recipient_id: recipient.id,
    user_id: recipient.user_id,
    alert_kind: payload.alertKind,
    ref_id: payload.refId.slice(0, 160),
    channel,
    status: result.status,
    error_message: result.status === "sent" ? "" : clip(result.detail, 300),
  });
  if (error && schemaMissing(error)) {
    warnOnce("repro-alert-deliveries", "[repro] alert delivery tables are not on this database yet.");
  }
}

async function accountContact(userId: string) {
  const full = await supabase
    .from("accounts")
    .select("id,email,phone_e164,sms_opt_out_at,status")
    .eq("id", userId)
    .maybeSingle();
  if (!full.error && full.data) return full.data as Record<string, unknown>;
  const basic = await supabase.from("accounts").select("id,email,status").eq("id", userId).maybeSingle();
  return (basic.data as Record<string, unknown> | null) ?? null;
}

export async function resolveBackupEmail(recipient: DeliveryRecipient) {
  const override = typeof recipient.backup_email === "string" ? recipient.backup_email.trim().toLowerCase() : "";
  if (override) return override;
  const account = await accountContact(recipient.user_id);
  return typeof account?.email === "string" ? account.email.trim().toLowerCase() : "";
}

export async function resolveBackupPhone(recipient: DeliveryRecipient) {
  const override = normalizePhoneE164(recipient.backup_phone ?? "");
  if (override) return { phone: override, optedOut: false };
  const account = await accountContact(recipient.user_id);
  const phone = normalizePhoneE164(account?.phone_e164 ?? "");
  return { phone, optedOut: !!account?.sms_opt_out_at };
}

export async function sendPushBell(recipient: DeliveryRecipient, payload: DeliveryPayload): Promise<ChannelResult> {
  try {
    const devices = await supabase.from("push_subscriptions").select("endpoint").eq("user_id", recipient.user_id).limit(1);
    const result = await sendNotice({
      kind: "reproduction",
      to: [recipient.user_id],
      actor: null,
      title: payload.title,
      body: payload.body,
      link: payload.link,
      ref: payload.refId,
    });
    let saved = result.saved;
    if (!saved) {
      const existing = await supabase
        .from("chat_alerts")
        .select("id")
        .eq("user_id", recipient.user_id)
        .eq("kind", "reproduction")
        .eq("ref", payload.refId)
        .limit(1);
      if ((existing.data ?? []).length) saved = 1;
    }
    if (saved > 0 && result.pushed > 0) return channelResult("sent", "Bell and device push saved.");
    if (saved > 0 && !(devices.data ?? []).length) return channelResult("skipped", "Bell saved. No push subscription is on file.");
    if (saved > 0) return channelResult("skipped", "Bell saved. Device push did not reach a subscription.");
    if (!(devices.data ?? []).length) return channelResult("skipped", "No push subscription is on file.");
    return channelResult("failed", "The bell alert was not saved.");
  } catch (error) {
    return channelResult("failed", error instanceof Error ? error.message : "Push failed.");
  }
}

export async function sendBackupEmail(recipient: DeliveryRecipient, payload: DeliveryPayload): Promise<ChannelResult> {
  if (recipient.email_backup === false) return channelResult("skipped", "Email backup is off for this recipient.");
  const to = await resolveBackupEmail(recipient);
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return channelResult("skipped", "No backup email is on file.");
  if (!transactionalEmailConfigured()) return channelResult("skipped", "Email delivery is not configured.");
  try {
    const url = `${siteOrigin()}${payload.link.startsWith("/") ? payload.link : "/reproduction"}`;
    const sent = await sendTransactionalEmail({
      to,
      subject: payload.title,
      text: `${payload.body}\n\nOpen Stayblz: ${url}`,
      html: stayblzEmailHtml({
        preview: payload.title,
        kicker: payload.alertKind === "test" ? "Foaling alert test" : "Foaling watch",
        title: payload.title,
        bodyHtml: `<p>${escapeHtml(payload.body).replace(/\n/g, "<br>")}</p>`,
        buttonLabel: "Open foaling watch",
        buttonUrl: url,
        footer: "This is a barn foaling alert from Stayblz.",
      }),
    });
    if (sent.sent) return channelResult("sent", "Email sent.");
    if (sent.reason === "off" || sent.reason === "test") return channelResult("skipped", "Email delivery is not live in this environment.");
    return channelResult("failed", sent.reason === "provider" ? "The email provider refused the message." : "Email send failed.");
  } catch (error) {
    return channelResult("failed", error instanceof Error ? error.message : "Email send failed.");
  }
}

export async function sendBackupSms(recipient: DeliveryRecipient, payload: DeliveryPayload): Promise<ChannelResult> {
  if (recipient.sms_backup === false) return channelResult("skipped", "SMS backup is off for this recipient.");
  const { phone, optedOut } = await resolveBackupPhone(recipient);
  if (!phone) return channelResult("skipped", "No backup phone number is on file.");
  if (optedOut) return channelResult("skipped", "This phone number opted out of Stayblz texts.");
  if (!alertSmsConfigured()) return channelResult("skipped", "SMS delivery is not configured.");
  try {
    const text = `${payload.title}. ${payload.body}`.slice(0, 300);
    const sent = await sendAlertSms({ to: phone, text });
    if (sent.sent) return channelResult("sent", "SMS sent.");
    if (sent.reason === "off" || sent.reason === "test") return channelResult("skipped", "SMS delivery is not live in this environment.");
    if (sent.reason === "phone") return channelResult("skipped", "The phone number is not a valid SMS destination.");
    return channelResult("failed", "SMS send failed.");
  } catch (error) {
    return channelResult("failed", error instanceof Error ? error.message : "SMS send failed.");
  }
}

async function runChannel(
  recipient: DeliveryRecipient,
  payload: DeliveryPayload,
  channel: ChannelName,
  work: () => Promise<ChannelResult>,
) {
  let result: ChannelResult;
  try {
    result = await work();
  } catch (error) {
    result = channelResult("failed", error instanceof Error ? error.message : `${channel} failed.`);
  }
  await recordDelivery(recipient, payload, channel, result);
  return result;
}

/** Push, email, and SMS run independently. One failure does not cancel the others. */
export async function fanOutRecipientChannels(
  recipient: DeliveryRecipient,
  payload: DeliveryPayload,
  options: { push?: boolean; email?: boolean; sms?: boolean } = {},
) {
  const jobs: Promise<ChannelResult>[] = [];
  const names: ChannelName[] = [];
  if (options.push !== false) {
    names.push("push");
    jobs.push(runChannel(recipient, payload, "push", () => sendPushBell(recipient, payload)));
  }
  if (options.email !== false) {
    names.push("email");
    jobs.push(runChannel(recipient, payload, "email", () => sendBackupEmail(recipient, payload)));
  }
  if (options.sms !== false) {
    names.push("sms");
    jobs.push(runChannel(recipient, payload, "sms", () => sendBackupSms(recipient, payload)));
  }
  const settled = await Promise.allSettled(jobs);
  const out: Partial<Record<ChannelName, ChannelResult>> = {};
  settled.forEach((item, index) => {
    const name = names[index];
    out[name] = item.status === "fulfilled" ? item.value : channelResult("failed", `${name} failed.`);
  });
  return out;
}

export async function logDmDelivery(recipient: DeliveryRecipient, payload: DeliveryPayload, result: ChannelResult) {
  await recordDelivery(recipient, payload, "dm", result);
  return result;
}
