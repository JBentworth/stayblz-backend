/**
 * Co-owner invites by email. Used only while FEATURE_INVITES_BY_EMAIL is exactly "on".
 * An active account with that email takes the existing member-invite path. Anyone else
 * gets a pending horse_owner_invitations row and a /join?horseInvite=<token> link.
 */
import { createHash, randomBytes } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { forgetUserKey } from "./userCache";
import { horseAlert } from "./horseAlerts";
import {
  deliverInviteChannels,
  emailHorseOwnerInvite,
  emailHorseOwnerMemberInvite,
  horseInvitePhotoUrl,
  horseInviteText,
  horseInviteUrl,
  INVITE_TOKEN_RE,
  invitesByEmailOn,
  normalizeInviteEmail,
  normalizeInvitePhone,
  verifiedAccountPhone,
} from "./invitesByEmail";
import { siteOrigin } from "./site";

const MAX_COOWNERS = 20;
const INVITE_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export class InviteError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export const schemaPendingBody = {
  error: "Email invites are not available until the invites migration is applied.",
  code: "schema_pending",
};

export function inviteSchemaMissing(error: unknown) {
  const pending = schemaMissing(error as { code?: string; message?: string } | null);
  if (pending) warnOnce("invites-by-email", "[invites] horse_owner_invitations is not available yet (migration 202701100001 not applied)");
  return pending;
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const clipName = (name: string) => (name.length > 80 ? name.slice(0, 77) + "…" : name);

async function inviterName(userId: string) {
  const { data } = await supabase.from("accounts").select("first_name,last_name").eq("id", userId).maybeSingle();
  const name = `${data?.first_name ?? ""} ${data?.last_name ?? ""}`.trim();
  return name || "A Stayblz member";
}

async function activeAccountByEmail(email: string) {
  const { data, error } = await supabase.from("accounts").select("id,email,status").eq("email", email).eq("status", "active").maybeSingle();
  if (error) throw error;
  return data?.id ? { id: data.id as string } : null;
}

async function activeAccountByPhone(phone: string | null) {
  if (!phone) return null;
  const { data, error } = await supabase
    .from("accounts")
    .select("id,status,phone_verified_at")
    .eq("phone_e164", phone)
    .eq("status", "active")
    .maybeSingle();
  if (error) throw error;
  return data?.id && data.phone_verified_at ? { id: data.id as string } : null;
}

async function coOwnerCount(horseId: string) {
  const [{ count: members, error: memberError }, pending] = await Promise.all([
    supabase.from("owner_horse_members").select("account_id", { count: "exact", head: true }).eq("horse_id", horseId),
    supabase.from("horse_owner_invitations").select("id", { count: "exact", head: true }).eq("horse_id", horseId).eq("status", "pending").gt("expires_at", new Date().toISOString()),
  ]);
  if (memberError) throw memberError;
  if (pending.error) {
    if (inviteSchemaMissing(pending.error)) throw new InviteError(503, "schema_pending", schemaPendingBody.error);
    throw pending.error;
  }
  return (members ?? 0) + (pending.count ?? 0);
}

export type EmailOwnerInvite = {
  id: string;
  email: string;
  phone: string | null;
  shareBps: number | null;
  invitedAt: string;
  expiresAt: string;
};

export async function listPendingEmailInvites(horseId: string): Promise<EmailOwnerInvite[]> {
  if (!invitesByEmailOn()) return [];
  const { data, error } = await supabase
    .from("horse_owner_invitations")
    .select("id,email,phone,share_bps,created_at,expires_at")
    .eq("horse_id", horseId)
    .eq("status", "pending")
    .gt("expires_at", new Date().toISOString())
    .order("created_at");
  if (error) {
    if (inviteSchemaMissing(error)) return [];
    throw error;
  }
  return (data ?? []).map((row) => ({
    id: row.id as string,
    email: (row.email as string | null) ?? "",
    phone: (row.phone as string | null) ?? null,
    shareBps: (row.share_bps as number | null) ?? null,
    invitedAt: row.created_at as string,
    expiresAt: row.expires_at as string,
  }));
}

async function inviteMember(input: {
  horse: { id: string; name: string; owner_id: string };
  accountId: string;
  invitedBy: string;
  shareBps: number | null;
}) {
  if (input.accountId === input.invitedBy) throw new InviteError(400, "already_owner", "You already own this horse.");
  if (input.accountId === input.horse.owner_id) throw new InviteError(400, "already_owner", "That person already owns this horse.");
  const { error } = await supabase.from("owner_horse_members").insert({
    horse_id: input.horse.id,
    account_id: input.accountId,
    status: "pending",
    share_bps: input.shareBps,
    invited_by: input.invitedBy,
  });
  if (error) {
    if (error.code === "23505") throw new InviteError(409, "already_invited", "That person already owns this horse or has been invited.");
    throw error;
  }
  forgetUserKey(input.accountId, "horse-invites");
  horseAlert([input.accountId], input.invitedBy, input.horse.id, {
    title: `Co-own ${clipName(input.horse.name)}?`,
    body: "You've been invited to co-own this horse. Accept or decline in My horses.",
    link: "/account/horses#invites",
  });
}

async function horsePhotoUrl(horseId: string, token: string) {
  const { data } = await supabase.from("owner_horses").select("cover_image_id").eq("id", horseId).maybeSingle();
  return data?.cover_image_id ? horseInvitePhotoUrl(token) : null;
}

async function sendHorseInviteMail(input: {
  email: string | null;
  phone: string | null;
  inviterId: string;
  horseId: string;
  horseName: string;
  token: string;
  memberLink?: boolean;
}) {
  const inviter = await inviterName(input.inviterId);
  const url = input.memberLink ? `${siteOrigin()}/account/horses#invites` : horseInviteUrl(input.token);
  const photoUrl = await horsePhotoUrl(input.horseId, input.token);
  return deliverInviteChannels({
    email: input.email,
    phone: input.phone,
    sendEmail: () =>
      input.memberLink
        ? emailHorseOwnerMemberInvite({ to: input.email!, inviter, horse: clipName(input.horseName), photoUrl })
        : emailHorseOwnerInvite({ to: input.email!, inviter, horse: clipName(input.horseName), token: input.token, photoUrl }),
    textBody: horseInviteText({ horse: clipName(input.horseName), inviter, url }),
  });
}

/** Same answer whether or not the email already has a Stayblz account. */
export async function inviteCoOwnerByEmail(input: {
  horse: { id: string; name: string; owner_id: string };
  invitedBy: string;
  email: unknown;
  phone?: unknown;
  shareBps: number | null;
}) {
  const email = input.email === undefined || input.email === null || input.email === "" ? null : normalizeInviteEmail(input.email);
  if (input.email && !email) throw new InviteError(400, "invalid_email", "Enter a valid email address.");
  const phone = normalizeInvitePhone(input.phone);
  if (!phone.ok) throw new InviteError(400, "invalid_phone", "Enter a valid US phone number, or leave phone blank.");
  if (!email && !phone.phone) throw new InviteError(400, "invalid_email", "Enter an email address or a US phone number.");

  const member = email ? await activeAccountByEmail(email) : await activeAccountByPhone(phone.phone);
  if (member) {
    if ((await coOwnerCount(input.horse.id)) >= MAX_COOWNERS)
      throw new InviteError(409, "coowner_limit", `A horse can have up to ${MAX_COOWNERS} co-owners.`);
    await inviteMember({ horse: input.horse, accountId: member.id, invitedBy: input.invitedBy, shareBps: input.shareBps });
    const token = randomBytes(32).toString("hex");
    const delivery = await sendHorseInviteMail({
      email,
      phone: phone.phone,
      inviterId: input.invitedBy,
      horseId: input.horse.id,
      horseName: input.horse.name,
      token,
      memberLink: true,
    });
    return { invited: true as const, delivery };
  }

  if ((await coOwnerCount(input.horse.id)) >= MAX_COOWNERS)
    throw new InviteError(409, "coowner_limit", `A horse can have up to ${MAX_COOWNERS} co-owners.`);

  const token = randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + INVITE_DAYS_MS).toISOString();
  const { error } = await supabase.from("horse_owner_invitations").insert({
    horse_id: input.horse.id,
    email,
    phone: phone.phone,
    share_bps: input.shareBps,
    invited_by: input.invitedBy,
    token_hash: hashToken(token),
    expires_at: expires,
    status: "pending",
  });
  if (error) {
    if (inviteSchemaMissing(error)) throw new InviteError(503, "schema_pending", schemaPendingBody.error);
    if (error.code === "23505") throw new InviteError(409, "already_invited", "That person already owns this horse or has been invited.");
    throw error;
  }
  const delivery = await sendHorseInviteMail({
    email,
    phone: phone.phone,
    inviterId: input.invitedBy,
    horseId: input.horse.id,
    horseName: input.horse.name,
    token,
  });
  return { invited: true as const, delivery };
}

async function loadPendingInvite(inviteId: string, horseId: string) {
  const { data, error } = await supabase
    .from("horse_owner_invitations")
    .select("id,horse_id,email,phone,share_bps,invited_by,status,expires_at")
    .eq("id", inviteId)
    .eq("horse_id", horseId)
    .maybeSingle();
  if (error) {
    if (inviteSchemaMissing(error)) throw new InviteError(503, "schema_pending", schemaPendingBody.error);
    throw error;
  }
  return data;
}

export async function cancelEmailInvite(horseId: string, inviteId: string) {
  const row = await loadPendingInvite(inviteId, horseId);
  if (!row || row.status !== "pending") throw new InviteError(404, "not_found", "That invitation was not found.");
  const { error } = await supabase
    .from("horse_owner_invitations")
    .update({ status: "cancelled" })
    .eq("id", inviteId)
    .eq("horse_id", horseId)
    .eq("status", "pending");
  if (error) throw error;
}

export async function resendEmailInvite(input: { horse: { id: string; name: string }; inviteId: string; invitedBy: string }) {
  const row = await loadPendingInvite(input.inviteId, input.horse.id);
  if (!row || row.status !== "pending") throw new InviteError(404, "not_found", "That invitation was not found.");
  const token = randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + INVITE_DAYS_MS).toISOString();
  const { error } = await supabase
    .from("horse_owner_invitations")
    .update({ token_hash: hashToken(token), expires_at: expires })
    .eq("id", input.inviteId)
    .eq("status", "pending");
  if (error) throw error;
  const delivery = await sendHorseInviteMail({
    email: (row.email as string | null) ?? null,
    phone: (row.phone as string | null) ?? null,
    inviterId: input.invitedBy,
    horseId: input.horse.id,
    horseName: input.horse.name,
    token,
  });
  return { invited: true as const, delivery };
}

async function attachPendingMember(input: {
  horseId: string;
  accountId: string;
  invitedBy: string | null;
  shareBps: number | null;
}) {
  const { data: existing } = await supabase
    .from("owner_horse_members")
    .select("status")
    .eq("horse_id", input.horseId)
    .eq("account_id", input.accountId)
    .maybeSingle();
  if (existing) return existing.status as string;
  const { error } = await supabase.from("owner_horse_members").insert({
    horse_id: input.horseId,
    account_id: input.accountId,
    status: "pending",
    share_bps: input.shareBps,
    invited_by: input.invitedBy,
  });
  if (error && error.code !== "23505") throw error;
  forgetUserKey(input.accountId, "horse-invites");
  return "pending";
}

async function markInviteAccepted(inviteId: string, accountId: string) {
  await supabase
    .from("horse_owner_invitations")
    .update({ status: "accepted", accepted_at: new Date().toISOString(), accepted_by: accountId })
    .eq("id", inviteId)
    .eq("status", "pending");
}

/**
 * After signup or login with a verified email, turn matching pending email invites
 * into the same pending co-owner rows the member-invite path uses.
 */
export async function claimHorseOwnerInvitesForAccount(accountId: string, email: string | null | undefined) {
  if (!invitesByEmailOn()) return;
  const normalized = normalizeInviteEmail(email ?? "");
  const phone = await verifiedAccountPhone(accountId);
  if (!normalized && !phone) return;
  try {
    const queries = [];
    if (normalized) {
      queries.push(
        supabase
          .from("horse_owner_invitations")
          .select("id,horse_id,share_bps,invited_by,expires_at,status")
          .eq("email", normalized)
          .eq("status", "pending"),
      );
    }
    if (phone) {
      queries.push(
        supabase
          .from("horse_owner_invitations")
          .select("id,horse_id,share_bps,invited_by,expires_at,status")
          .eq("phone", phone)
          .eq("status", "pending"),
      );
    }
    const results = await Promise.all(queries);
    const rows = [];
    const seen = new Set<string>();
    for (const result of results) {
      if (result.error) {
        if (inviteSchemaMissing(result.error)) return;
        throw result.error;
      }
      for (const row of result.data ?? []) {
        if (seen.has(row.id as string)) continue;
        seen.add(row.id as string);
        rows.push(row);
      }
    }
    const now = Date.now();
    for (const row of rows) {
      if (Date.parse(row.expires_at as string) <= now) continue;
      const { data: horse } = await supabase.from("owner_horses").select("id,owner_id,name").eq("id", row.horse_id).maybeSingle();
      if (!horse || horse.owner_id === accountId) {
        await markInviteAccepted(row.id as string, accountId);
        continue;
      }
      await attachPendingMember({
        horseId: horse.id as string,
        accountId,
        invitedBy: (row.invited_by as string | null) ?? null,
        shareBps: (row.share_bps as number | null) ?? null,
      });
      await markInviteAccepted(row.id as string, accountId);
      if (row.invited_by) {
        horseAlert([accountId], row.invited_by as string, horse.id as string, {
          title: `Co-own ${clipName(String(horse.name ?? "this horse"))}?`,
          body: "You've been invited to co-own this horse. Accept or decline in My horses.",
          link: "/account/horses#invites",
        });
      }
    }
  } catch (error) {
    console.warn("[invites] could not claim horse owner invitations");
  }
}

export async function previewHorseOwnerInvite(token: unknown) {
  if (!invitesByEmailOn()) return { valid: false as const };
  if (typeof token !== "string" || !INVITE_TOKEN_RE.test(token)) return { valid: false as const };
  const { data, error } = await supabase
    .from("horse_owner_invitations")
    .select("id,horse_id,invited_by,status,expires_at,share_bps")
    .eq("token_hash", hashToken(token))
    .maybeSingle();
  if (error || !data || data.status !== "pending" || Date.parse(data.expires_at as string) <= Date.now()) return { valid: false as const };
  const [{ data: horse }, inviter] = await Promise.all([
    supabase.from("owner_horses").select("id,name,breed,cover_image_id").eq("id", data.horse_id).maybeSingle(),
    inviterName(data.invited_by as string),
  ]);
  if (!horse) return { valid: false as const };
  return {
    valid: true as const,
    horse: {
      id: horse.id,
      name: horse.name,
      breed: horse.breed,
      photoUrl: horse.cover_image_id && typeof token === "string" ? horseInvitePhotoUrl(token) : null,
    },
    invitedBy: inviter,
    shareBps: (data.share_bps as number | null) ?? null,
    cta: "Join this horse",
    joinUrl: typeof token === "string" ? horseInviteUrl(token) : null,
  };
}

export async function horseInviteCover(token: unknown) {
  if (!invitesByEmailOn() || typeof token !== "string" || !INVITE_TOKEN_RE.test(token)) return null;
  const { data } = await supabase
    .from("horse_owner_invitations")
    .select("horse_id,status,expires_at")
    .eq("token_hash", hashToken(token))
    .maybeSingle();
  if (!data || data.status !== "pending" || Date.parse(data.expires_at as string) <= Date.now()) return null;
  const { data: horse } = await supabase.from("owner_horses").select("id,cover_image_id").eq("id", data.horse_id).maybeSingle();
  if (!horse?.cover_image_id) return null;
  return { horseId: horse.id as string, imageId: horse.cover_image_id as string };
}

/** Signed-in accept by token. Email or verified phone must match. Becomes an accepted co-owner with the stored share. */
export async function acceptHorseOwnerInviteByToken(input: { token: unknown; accountId: string; email: string | null | undefined }) {
  if (typeof input.token !== "string" || !INVITE_TOKEN_RE.test(input.token))
    throw new InviteError(400, "invalid_invitation", "This invitation cannot be accepted.");
  const email = normalizeInviteEmail(input.email ?? "");
  const phone = await verifiedAccountPhone(input.accountId);
  const { data, error } = await supabase
    .from("horse_owner_invitations")
    .select("id,horse_id,email,phone,share_bps,invited_by,status,expires_at")
    .eq("token_hash", hashToken(input.token))
    .maybeSingle();
  if (error) {
    if (inviteSchemaMissing(error)) throw new InviteError(503, "schema_pending", schemaPendingBody.error);
    throw error;
  }
  if (!data || data.status !== "pending" || Date.parse(data.expires_at as string) <= Date.now())
    throw new InviteError(400, "invalid_invitation", "This invitation is expired, already used, revoked, or addressed to a different email.");
  const emailMatch = !!email && normalizeInviteEmail(data.email) === email;
  const phoneMatch = !!phone && data.phone === phone;
  if (!emailMatch && !phoneMatch)
    throw new InviteError(400, "invalid_invitation", "This invitation is expired, already used, revoked, or addressed to a different email.");

  const { data: horse } = await supabase.from("owner_horses").select("id,owner_id,name").eq("id", data.horse_id).maybeSingle();
  if (!horse) throw new InviteError(400, "invalid_invitation", "This invitation cannot be accepted.");
  if (horse.owner_id === input.accountId) throw new InviteError(400, "already_owner", "You already own this horse.");

  const status = await attachPendingMember({
    horseId: horse.id as string,
    accountId: input.accountId,
    invitedBy: (data.invited_by as string | null) ?? null,
    shareBps: (data.share_bps as number | null) ?? null,
  });
  if (status !== "accepted") {
    const { error: acceptError } = await supabase
      .from("owner_horse_members")
      .update({ status: "accepted", accepted_at: new Date().toISOString() })
      .eq("horse_id", horse.id)
      .eq("account_id", input.accountId)
      .eq("status", "pending");
    if (acceptError) throw acceptError;
  }
  await markInviteAccepted(data.id as string, input.accountId);
  forgetUserKey(input.accountId, "horse-invites");
  return { horseId: horse.id as string, shareBps: (data.share_bps as number | null) ?? null };
}
