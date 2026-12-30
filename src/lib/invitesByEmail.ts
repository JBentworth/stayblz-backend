/**
 * Email and text for barn-team and horse co-owner invites.
 * Hidden unless FEATURE_INVITES_BY_EMAIL is exactly "on". Email reuses Resend.
 * Texts go out from the Stayblz SMS pool only while FEATURE_SMS and
 * FEATURE_SMS_SELF_SERVE_NUMBERS are both exactly "on".
 */
import { escapeHtml, sendTransactionalEmail, stayblzEmailHtml } from "./transactionalEmail";
import { siteOrigin } from "./site";
import { normalizeUsPhoneE164, sendSms, smsAvailable } from "./sms";
import { invitesByEmailOn } from "./features";
import { poolOptedOut, routePoolNumber, seedSmsPool, smsSelfServeNumbersOn } from "./smsPool";
import { supabase } from "./supabase";

export { invitesByEmailOn };

export const INVITE_TOKEN_RE = /^[a-f0-9]{64}$/;

/** Linear email check. Avoids a backtracking regex on the raw invite address. */
function looksLikeInviteEmail(email: string) {
  if (email.length < 3 || email.length > 254) return false;
  const at = email.indexOf("@");
  if (at < 1 || at !== email.lastIndexOf("@")) return false;
  const domain = email.slice(at + 1);
  const dot = domain.indexOf(".");
  if (dot < 1 || dot === domain.length - 1) return false;
  for (let i = 0; i < email.length; i++) {
    const code = email.charCodeAt(i);
    if (code <= 32 || code === 127) return false;
  }
  return true;
}

export function normalizeInviteEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (!looksLikeInviteEmail(email)) return null;
  return email;
}

/** Optional US phone. Empty stays null. Invalid input is rejected by the caller. */
export function normalizeInvitePhone(value: unknown): { ok: true; phone: string | null } | { ok: false } {
  if (value === undefined || value === null || value === "") return { ok: true, phone: null };
  const phone = normalizeUsPhoneE164(value);
  return phone ? { ok: true, phone } : { ok: false };
}

export function horseInviteUrl(token: string) {
  return `${siteOrigin()}/join?horseInvite=${token}`;
}

export function barnInviteUrl(token: string) {
  return `${siteOrigin()}/join?stableInvite=${token}`;
}

export function horseInvitePhotoUrl(token: string) {
  return `${siteOrigin()}/api/public/horse-owner-invites/${token}/photo`;
}

export type InviteDelivery = {
  email: "sent" | "off" | "failed" | "skipped";
  text: "texting_unavailable" | "skipped" | "sent" | "failed" | "opted_out";
};

export async function verifiedAccountPhone(accountId: string): Promise<string | null> {
  const { data } = await supabase
    .from("accounts")
    .select("phone_e164,phone_verified_at")
    .eq("id", accountId)
    .maybeSingle();
  if (!data?.phone_verified_at || typeof data.phone_e164 !== "string") return null;
  return normalizeUsPhoneE164(data.phone_e164);
}

function inviteText(input: { lead: string; body: string; url: string }) {
  const lead = input.lead.trim() || "Stayblz";
  return `${lead}: ${input.body} Open: ${input.url} Msg and data rates may apply. Reply STOP to opt out.`;
}

export function barnInviteText(input: { barn: string; inviter: string; url: string }) {
  return inviteText({
    lead: input.barn,
    body: `${input.inviter} invited you to join ${input.barn} on Stayblz.`,
    url: input.url,
  });
}

export function horseInviteText(input: { horse: string; inviter: string; url: string }) {
  return inviteText({
    lead: "Stayblz",
    body: `${input.inviter} invited you to co-own ${input.horse} on Stayblz.`,
    url: input.url,
  });
}

/**
 * Send an invite text from the Stayblz pool. Quiet when the invite flag or the
 * pool flags are off. Tests stub Telnyx; this never sends a real text in NODE_ENV=test
 * unless the test turns SMS on and stubs fetch.
 */
export async function sendInviteText(input: {
  phone: string;
  body: string;
  stableId?: string | null;
}): Promise<InviteDelivery["text"]> {
  if (!invitesByEmailOn() || !smsSelfServeNumbersOn() || !smsAvailable()) return "texting_unavailable";
  const phone = normalizeUsPhoneE164(input.phone);
  if (!phone) return "failed";
  try {
    let from = "";
    let profileId: string | null = null;
    let poolNumberId = "";
    if (input.stableId) {
      const route = await routePoolNumber(input.stableId, phone);
      from = route.from;
      profileId = route.messagingProfileId;
      poolNumberId = route.poolNumberId;
    } else {
      await seedSmsPool();
      const { data } = await supabase
        .from("sms_pool_numbers")
        .select("id,from_e164,messaging_profile_id")
        .eq("status", "active")
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (!data?.from_e164) return "texting_unavailable";
      from = data.from_e164 as string;
      profileId = (data.messaging_profile_id as string | null) ?? null;
      poolNumberId = data.id as string;
    }
    if (await poolOptedOut(poolNumberId, phone)) return "opted_out";
    const sent = await sendSms({
      to: phone,
      from,
      text: input.body.includes("Reply STOP") ? input.body : `${input.body} Reply STOP to opt out.`,
      profileId,
    });
    return sent.sent ? "sent" : sent.reason === "off" ? "texting_unavailable" : "failed";
  } catch {
    console.warn("[invite-text] pool send failed");
    return "failed";
  }
}

function inviteHtml(input: {
  preview: string;
  kicker: string;
  title: string;
  body: string;
  buttonUrl: string;
  buttonLabel: string;
  photoUrl?: string | null;
}) {
  const photo = input.photoUrl
    ? `<p style="margin:0 0 16px;"><img src="${escapeHtml(input.photoUrl)}" alt="" width="120" height="120" style="display:block;border:0;border-radius:12px;object-fit:cover;"></p>`
    : "";
  return stayblzEmailHtml({
    preview: input.preview,
    kicker: input.kicker,
    title: input.title,
    bodyHtml:
      photo +
      `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">${escapeHtml(input.body)}</p>`,
    buttonLabel: input.buttonLabel,
    buttonUrl: input.buttonUrl,
    footer: "If you were not expecting this, you can ignore the email. No account is created until you join.",
  });
}

async function sendInviteEmail(input: { to: string; subject: string; text: string; html: string }): Promise<InviteDelivery["email"]> {
  const result = await sendTransactionalEmail({
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
  });
  if (result.sent) return "sent";
  if (result.reason === "off" || result.reason === "test") {
    if (result.reason === "off") console.warn("[invite-email] skipped (email provider settings are not set)");
    return "off";
  }
  return "failed";
}

export async function emailHorseOwnerInvite(input: {
  to: string;
  inviter: string;
  horse: string;
  token: string;
  photoUrl?: string | null;
}): Promise<InviteDelivery["email"]> {
  const url = horseInviteUrl(input.token);
  const title = `${input.inviter} invited you to co-own ${input.horse} on Stayblz`;
  const body = `${input.inviter} invited you to co-own ${input.horse}. Open the invite to join this horse.`;
  return sendInviteEmail({
    to: input.to,
    subject: title,
    text: `${body}\n\nOpen the invite: ${url}\n\nIf you were not expecting this, you can ignore the email.`,
    html: inviteHtml({
      preview: title,
      kicker: "Co-owner invitation",
      title,
      body,
      buttonUrl: url,
      buttonLabel: "Join this horse",
      photoUrl: input.photoUrl,
    }),
  });
}

export async function emailHorseOwnerMemberInvite(input: {
  to: string;
  inviter: string;
  horse: string;
  photoUrl?: string | null;
}): Promise<InviteDelivery["email"]> {
  const url = `${siteOrigin()}/account/horses#invites`;
  const title = `${input.inviter} invited you to co-own ${input.horse} on Stayblz`;
  const body = `${input.inviter} invited you to co-own ${input.horse}. Open Stayblz to accept.`;
  return sendInviteEmail({
    to: input.to,
    subject: title,
    text: `${body}\n\nOpen the invite: ${url}\n\nIf you were not expecting this, you can ignore the email.`,
    html: inviteHtml({
      preview: title,
      kicker: "Co-owner invitation",
      title,
      body,
      buttonUrl: url,
      buttonLabel: "Join this horse",
      photoUrl: input.photoUrl,
    }),
  });
}

export async function emailBarnInvite(input: {
  to: string;
  inviter: string;
  barn: string;
  token: string;
}): Promise<InviteDelivery["email"]> {
  const url = barnInviteUrl(input.token);
  const title = `${input.inviter} invited you to join ${input.barn} on Stayblz`;
  const body = `${input.inviter} invited you to join ${input.barn} on Stayblz. Open the invite to join the team.`;
  return sendInviteEmail({
    to: input.to,
    subject: title,
    text: `${body}\n\nOpen the invite: ${url}\n\nIf you were not expecting this, you can ignore the email.`,
    html: inviteHtml({
      preview: title,
      kicker: "Barn invitation",
      title,
      body,
      buttonUrl: url,
      buttonLabel: "Join this barn",
    }),
  });
}

export async function deliverInviteChannels(input: {
  email: string | null;
  phone: string | null;
  sendEmail: () => Promise<InviteDelivery["email"]>;
  textBody: string;
  stableId?: string | null;
}): Promise<InviteDelivery> {
  const email = input.email ? await input.sendEmail() : "skipped";
  const text = input.phone ? await sendInviteText({ phone: input.phone, body: input.textBody, stableId: input.stableId }) : "skipped";
  return { email, text };
}
