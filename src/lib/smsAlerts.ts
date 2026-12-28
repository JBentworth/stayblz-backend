/**
 * Stayblz alert texts. Sent by Stayblz from the staff-assigned Stayblz number, never from a barn.
 * Quiet when FEATURE_SMS is not exactly "on", Telnyx is missing, the new tables are missing, or no
 * Stayblz sending number is assigned. Nothing here invents a phone number or stores a secret.
 */
import { supabase } from "./supabase";
import { siteOrigin } from "./site";
import { schemaMissing, warnOnce } from "./schemaGap";
import { normalizePhoneE164, sendSms, smsAvailable } from "./sms";
import { smsOn } from "./features";
import { SmsError } from "./smsDelivery";

export const ALERT_SMS_CONSENT =
  "I agree to receive Stayblz alert texts at this mobile number, including racing alerts. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, START to opt back in.";

export type SavedAlertText = {
  id: string;
  userId: string;
  kind?: string | null;
  title?: string | null;
  body?: string | null;
  link?: string | null;
};

type SettingsRow = {
  account_id: string;
  phone_e164: string | null;
  alerts_opted_in: boolean;
  consent_accepted_at: string | null;
  consent_text: string;
  carrier_opted_out: boolean;
};

type SenderRow = { from_e164: string; messaging_profile_id: string | null; status: string };

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + "..." : flat;
};

function missing(error: { code?: string; message?: string } | null | undefined) {
  if (!schemaMissing(error)) return false;
  warnOnce("member-sms-alerts", "[sms] member alert tables are not on the database yet");
  return true;
}

/** Absolute Stayblz URL so a text opens the right place in the app. */
export function alertAppUrl(link: string | null | undefined) {
  const origin = siteOrigin();
  const raw = (link ?? "").trim();
  if (!raw) return `${origin}/my-racing`;
  if (/^https:\/\/stayblz-app\.com\//i.test(raw) || raw.startsWith(`${origin}/`)) return raw;
  const path = raw.startsWith("/") ? raw : `/${raw}`;
  return `${origin}${path}`;
}

/**
 * One alert text. Always includes a Stayblz link. `race_tune_in` is the 10-minutes-before-post
 * alert a later change can save; the same builder already carries it.
 */
export function alertSmsText(alert: { kind?: string | null; title?: string | null; body?: string | null; link?: string | null }) {
  const title = clip(alert.title || (alert.kind === "race_tune_in" ? "A horse you follow is about to run" : "Stayblz alert"), 80);
  const body = clip(alert.body || "", 90);
  const lines = [`Stayblz: ${title}`];
  if (body) lines.push(body);
  lines.push(`Open: ${alertAppUrl(alert.link)}`);
  lines.push("Reply STOP to opt out.");
  return lines.join(" ");
}

/** Words for a followed horse about to run. The in-app tune-in notice is a separate change. */
export function tuneInSmsText(input: { horse: string; race?: string | null; track?: string | null; post?: string | null; link: string }) {
  const details = [input.race, input.track, input.post ? `post ${input.post}` : ""].filter(Boolean).join(" · ");
  return alertSmsText({
    kind: "race_tune_in",
    title: `${input.horse} is about to run`,
    body: details,
    link: input.link,
  });
}

export async function stayblzSender(): Promise<SenderRow | null> {
  const { data, error } = await supabase
    .from("stayblz_sms_sender")
    .select("from_e164,messaging_profile_id,status")
    .eq("status", "active")
    .maybeSingle();
  if (error) {
    if (missing(error)) return null;
    return null;
  }
  if (data?.from_e164) return data as SenderRow;
  const fromEnv = normalizePhoneE164(process.env.TELNYX_FROM_NUMBER ?? "");
  if (!fromEnv) return null;
  return { from_e164: fromEnv, messaging_profile_id: null, status: "active" };
}

export async function assignStayblzSender(from: string, telnyxPhoneNumberId: string | null, messagingProfileId: string | null) {
  const phone = normalizePhoneE164(from);
  if (!phone) throw new SmsError(400, "bad_phone", "Enter the Stayblz texting number in international form.");
  const { data: barn } = await supabase.from("stable_sms_numbers").select("stable_id").eq("from_e164", phone).maybeSingle();
  if (barn) throw new SmsError(409, "number_taken", "That texting number is already assigned to a barn.");
  const { data: current, error: readError } = await supabase.from("stayblz_sms_sender").select("id").eq("status", "active").maybeSingle();
  if (readError && missing(readError)) throw new SmsError(503, "sms_unavailable", "Stayblz text alerts are not set up yet.");
  const row = {
    from_e164: phone,
    telnyx_phone_number_id: telnyxPhoneNumberId || null,
    messaging_profile_id: messagingProfileId || null,
    status: "active",
    updated_at: new Date().toISOString(),
  };
  const written = current?.id
    ? await supabase.from("stayblz_sms_sender").update(row).eq("id", current.id)
    : await supabase.from("stayblz_sms_sender").insert(row);
  if (written.error) {
    if (missing(written.error)) throw new SmsError(503, "sms_unavailable", "Stayblz text alerts are not set up yet.");
    throw new SmsError(503, "sms_unavailable", "The Stayblz texting number could not be saved.");
  }
  return { from: phone };
}

async function settingsFor(accountId: string): Promise<SettingsRow | null | "missing"> {
  const { data, error } = await supabase
    .from("member_sms_settings")
    .select("account_id,phone_e164,alerts_opted_in,consent_accepted_at,consent_text,carrier_opted_out")
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    if (missing(error)) return "missing";
    throw new SmsError(503, "sms_unavailable", "Text alert settings are unavailable right now.");
  }
  return (data as SettingsRow | null) ?? null;
}

function publicSettings(row: SettingsRow | null, sendingReady: boolean) {
  return {
    sms: smsOn(),
    phone: row?.phone_e164 ?? null,
    alertsOptedIn: row?.alerts_opted_in === true,
    carrierOptedOut: row?.carrier_opted_out === true,
    consentText: ALERT_SMS_CONSENT,
    consentAcceptedAt: row?.consent_accepted_at ?? null,
    sendingReady,
  };
}

export async function readMemberSmsSettings(accountId: string) {
  const row = await settingsFor(accountId);
  if (row === "missing") throw new SmsError(503, "sms_unavailable", "Stayblz text alerts are not set up yet.");
  const sender = await stayblzSender();
  return publicSettings(row, smsAvailable() && !!sender);
}

export async function saveMemberSmsSettings(
  accountId: string,
  input: { phone?: unknown; alertsOptedIn?: unknown; consentAccepted?: unknown },
) {
  const current = await settingsFor(accountId);
  if (current === "missing") throw new SmsError(503, "sms_unavailable", "Stayblz text alerts are not set up yet.");
  const nextPhone = input.phone === undefined ? current?.phone_e164 ?? null : input.phone === null || input.phone === "" ? null : normalizePhoneE164(input.phone);
  if (input.phone !== undefined && input.phone !== null && input.phone !== "" && !nextPhone) {
    throw new SmsError(400, "bad_phone", "Enter a valid mobile number.");
  }
  if (input.alertsOptedIn !== undefined && typeof input.alertsOptedIn !== "boolean") {
    throw new SmsError(400, "bad_settings", "Choose whether Stayblz may send text alerts.");
  }
  const wantsOn = input.alertsOptedIn === undefined ? current?.alerts_opted_in === true : input.alertsOptedIn === true;
  if (wantsOn && !nextPhone) throw new SmsError(400, "phone_required", "Save a mobile number before turning text alerts on.");
  const phoneChanged = (nextPhone ?? null) !== (current?.phone_e164 ?? null);
  const turningOn = wantsOn && current?.alerts_opted_in !== true;
  const needsConsent = wantsOn && (turningOn || phoneChanged || current?.carrier_opted_out === true || !current?.consent_accepted_at);
  if (needsConsent && input.consentAccepted !== true) {
    throw new SmsError(400, "consent_required", "Accept the text-alert consent line to turn Stayblz texts on.");
  }
  if (nextPhone) {
    const { data: taken, error } = await supabase.from("member_sms_settings").select("account_id").eq("phone_e164", nextPhone).maybeSingle();
    if (error && missing(error)) throw new SmsError(503, "sms_unavailable", "Stayblz text alerts are not set up yet.");
    if (taken && taken.account_id !== accountId) throw new SmsError(409, "phone_taken", "That mobile number is already saved on another Stayblz account.");
  }
  const now = new Date().toISOString();
  const acceptedNow = wantsOn && input.consentAccepted === true;
  const row = {
    account_id: accountId,
    phone_e164: nextPhone,
    alerts_opted_in: wantsOn && !!nextPhone,
    consent_accepted_at: acceptedNow ? now : current?.consent_accepted_at ?? null,
    consent_text: acceptedNow ? ALERT_SMS_CONSENT : current?.consent_text ?? "",
    carrier_opted_out: acceptedNow ? false : current?.carrier_opted_out === true,
    updated_at: now,
  };
  if (!nextPhone || !wantsOn) row.alerts_opted_in = false;
  const { error } = await supabase.from("member_sms_settings").upsert(row, { onConflict: "account_id" });
  if (error) {
    if (missing(error)) throw new SmsError(503, "sms_unavailable", "Stayblz text alerts are not set up yet.");
    throw new SmsError(503, "sms_unavailable", "Text alert settings could not be saved.");
  }
  return readMemberSmsSettings(accountId);
}

export async function optOutMemberSms(accountId: string) {
  return saveMemberSmsSettings(accountId, { alertsOptedIn: false });
}

/** STOP or START on the Stayblz sending number. Barn STOP stays on that barn. */
export async function applyStayblzOptKeyword(phone: string, word: "stop" | "start") {
  const e164 = normalizePhoneE164(phone);
  if (!e164) return;
  const { data, error } = await supabase.from("member_sms_settings").select("account_id,consent_accepted_at,phone_e164").eq("phone_e164", e164).maybeSingle();
  if (error || !data) return;
  const now = new Date().toISOString();
  if (word === "stop") {
    await supabase
      .from("member_sms_settings")
      .update({ alerts_opted_in: false, carrier_opted_out: true, updated_at: now })
      .eq("account_id", data.account_id);
    return;
  }
  if (!data.consent_accepted_at || !data.phone_e164) return;
  await supabase
    .from("member_sms_settings")
    .update({ alerts_opted_in: true, carrier_opted_out: false, updated_at: now })
    .eq("account_id", data.account_id);
}

async function alreadySent(accountId: string, alertId: string) {
  const { data } = await supabase.from("sms_alert_sends").select("alert_id").eq("account_id", accountId).eq("alert_id", alertId).maybeSingle();
  return !!data;
}

async function sendOne(alert: SavedAlertText, sender: SenderRow) {
  if (!alert.id || !alert.userId) return false;
  const row = await settingsFor(alert.userId);
  if (!row || row === "missing" || !row.alerts_opted_in || !row.phone_e164 || row.carrier_opted_out) return false;
  if (await alreadySent(alert.userId, alert.id)) return false;
  const text = alertSmsText(alert);
  const sent = await sendSms({ to: row.phone_e164, from: sender.from_e164, text, profileId: sender.messaging_profile_id });
  if (!sent.sent) return false;
  const message = {
    stable_id: null,
    account_id: alert.userId,
    direction: "outbound",
    to_e164: row.phone_e164,
    from_e164: sender.from_e164,
    body: text,
    provider: "telnyx",
    provider_message_id: sent.id,
    status: "queued",
    segment_count: sent.segments,
    billed_cents: 0,
  };
  const { data } = await supabase.from("sms_messages").insert(message).select("id").single();
  await supabase.from("sms_alert_sends").insert({ account_id: alert.userId, alert_id: alert.id, message_id: data?.id ?? null });
  return true;
}

/** Fire-and-forget texts for alerts already saved to the bell. Never throws. */
export async function textSavedAlerts(alerts: SavedAlertText[]) {
  try {
    if (!smsOn() || !smsAvailable() || !alerts.length) return 0;
    const sender = await stayblzSender();
    if (!sender) return 0;
    let sent = 0;
    for (const alert of alerts) {
      try {
        if (await sendOne(alert, sender)) sent++;
      } catch {
        /* One failed text must not stop the rest. */
      }
    }
    return sent;
  } catch {
    return 0;
  }
}

export async function recordStayblzInbound(input: { from: string; to: string; body: string; providerId: string | null }) {
  await supabase.from("sms_messages").insert({
    stable_id: null,
    direction: "inbound",
    to_e164: input.to,
    from_e164: input.from,
    body: input.body.slice(0, 1600),
    provider: "telnyx",
    provider_message_id: input.providerId,
    status: "received",
    segment_count: 1,
    billed_cents: 0,
  });
}
