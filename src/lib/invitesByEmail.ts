/**
 * Email and later text for barn-team and horse co-owner invites.
 * Hidden unless FEATURE_INVITES_BY_EMAIL is exactly "on". Reuses Resend through
 * sendTransactionalEmail. Texts stay unavailable until backend PR #503's pool
 * sender is on main.
 */
import { escapeHtml, sendTransactionalEmail, stayblzEmailHtml } from "./transactionalEmail";
import { siteOrigin } from "./site";
import { normalizeUsPhoneE164 } from "./sms";
import { invitesByEmailOn } from "./features";

export { invitesByEmailOn };

export const INVITE_TOKEN_RE = /^[a-f0-9]{64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeInviteEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return null;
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

export type InviteDelivery = {
  email: "sent" | "off" | "failed" | "skipped";
  text: "texting_unavailable" | "skipped" | "sent" | "failed";
};

/**
 * TODO: send SMS only when FEATURE_SMS_SELF_SERVE_NUMBERS is exactly "on" AND
 * the Stayblz pool sender from backend PR #503 is on main. That PR is not merged,
 * so this hook never imports pool-sender code and never texts.
 */
export async function sendInviteText(_input: {
  phone: string;
  body: string;
}): Promise<"texting_unavailable"> {
  if ((process.env.FEATURE_SMS_SELF_SERVE_NUMBERS ?? "").trim() === "on") {
    console.info("[invite-text] skipped (pool sender from backend PR #503 is not on this build)");
  }
  return "texting_unavailable";
}

function inviteHtml(input: { preview: string; kicker: string; title: string; body: string; buttonUrl: string; buttonLabel: string }) {
  return stayblzEmailHtml({
    preview: input.preview,
    kicker: input.kicker,
    title: input.title,
    bodyHtml: `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">${escapeHtml(input.body)}</p>`,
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
}): Promise<InviteDelivery["email"]> {
  const url = horseInviteUrl(input.token);
  const title = `${input.inviter} invited you to co-own ${input.horse} on Stayblz`;
  const body = `${input.inviter} invited you to co-own ${input.horse} on Stayblz. Open the invite to join.`;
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
      buttonLabel: "Open the invite",
    }),
  });
}

export async function emailHorseOwnerMemberInvite(input: {
  to: string;
  inviter: string;
  horse: string;
}): Promise<InviteDelivery["email"]> {
  const url = `${siteOrigin()}/account/horses#invites`;
  const title = `${input.inviter} invited you to co-own ${input.horse} on Stayblz`;
  const body = `${input.inviter} invited you to co-own ${input.horse} on Stayblz. Open Stayblz to accept.`;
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
      buttonLabel: "Open the invite",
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
      buttonLabel: "Open the invite",
    }),
  });
}

export async function deliverInviteChannels(input: {
  email: string;
  phone: string | null;
  sendEmail: () => Promise<InviteDelivery["email"]>;
  textBody: string;
}): Promise<InviteDelivery> {
  const email = await input.sendEmail();
  const text = input.phone ? await sendInviteText({ phone: input.phone, body: input.textBody }) : "skipped";
  return { email, text };
}
