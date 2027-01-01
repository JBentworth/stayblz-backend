/**
 * Private shared horse watch groups. Members only. Reads stay on stored rows.
 * Entry and sale checks run in lib/horseWatchAlerts.ts, never on the request path.
 */
import { randomBytes } from "node:crypto";
import { isUuid } from "../middleware/stable";
import { schemaMissing } from "./schemaGap";
import { supabase } from "./supabase";
import { notify } from "./notify";
import { sendTransactionalEmail, stayblzEmailHtml, escapeHtml, transactionalEmailConfigured } from "./transactionalEmail";
import { siteOrigin } from "./site";
import { horseWatchGroupsOn } from "./features";
import { normalizePhoneE164 } from "./sms";
import { sendAlertSms, alertSmsConfigured } from "./alertSms";
import { ensureGroupChat, removeGroupChatMember, syncGroupChatMember } from "./horseWatchChat";

export class WatchGroupError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const schemaPendingBody = {
  error: "Horse watch groups are not on this server yet.",
  code: "schema_pending",
};

export function isSchemaPending(error: unknown) {
  if (error instanceof WatchGroupError && error.code === "schema_pending") return true;
  return schemaMissing(error as { code?: string; message?: string });
}

function pending() {
  return new WatchGroupError(503, "schema_pending", schemaPendingBody.error);
}

function token() {
  return randomBytes(24).toString("hex");
}

function clip(value: unknown, max: number) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function personName(row: { first_name?: string | null; last_name?: string | null } | null | undefined) {
  const name = `${row?.first_name ?? ""} ${row?.last_name ?? ""}`.trim();
  return name || "A Stayblz member";
}

export function foldHorseName(name: string) {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function horseKeyFromInput(input: { horseKey?: unknown; horseName?: unknown; code?: unknown }) {
  const raw = clip(input.horseKey, 480);
  if (raw) return raw;
  const name = clip(input.horseName, 120);
  const code = clip(input.code, 20) || "gallops";
  if (!name) return "";
  return `${code}|${foldHorseName(name)}`;
}

async function requireTables() {
  if (!horseWatchGroupsOn()) throw new WatchGroupError(404, "feature_off", "Horse watch groups are off.");
  const probe = await supabase.from("horse_watch_groups").select("id").limit(1);
  if (probe.error) {
    if (schemaMissing(probe.error)) throw pending();
    throw probe.error;
  }
}

async function membership(groupId: string, userId: string) {
  const { data, error } = await supabase
    .from("horse_watch_group_members")
    .select("group_id,user_id,role,joined_at")
    .eq("group_id", groupId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    if (schemaMissing(error)) throw pending();
    throw error;
  }
  return data;
}

async function loadGroup(groupId: string) {
  if (!isUuid(groupId)) throw new WatchGroupError(404, "not_found", "That group was not found.");
  const { data, error } = await supabase
    .from("horse_watch_groups")
    .select("id,name,owner_id,invite_token,created_at,updated_at,deleted_at")
    .eq("id", groupId)
    .maybeSingle();
  if (error) {
    if (schemaMissing(error)) throw pending();
    throw error;
  }
  if (!data || data.deleted_at) throw new WatchGroupError(404, "not_found", "That group was not found.");
  return data;
}

async function requireMember(groupId: string, userId: string) {
  await requireTables();
  const group = await loadGroup(groupId);
  const member = await membership(groupId, userId);
  if (!member) throw new WatchGroupError(404, "not_found", "That group was not found.");
  return { group, member };
}

async function requireOwner(groupId: string, userId: string) {
  const row = await requireMember(groupId, userId);
  if (row.member.role !== "owner" && row.group.owner_id !== userId) {
    throw new WatchGroupError(403, "owner_only", "Only the group owner can do that.");
  }
  return row;
}

async function namesFor(ids: string[]) {
  const unique = [...new Set(ids.filter((id) => isUuid(id)))];
  if (!unique.length) return new Map<string, string>();
  const { data } = await supabase.from("accounts").select("id,first_name,last_name").in("id", unique);
  return new Map((data ?? []).map((row: { id: string; first_name?: string; last_name?: string }) => [row.id, personName(row)]));
}

export async function listGroups(userId: string) {
  await requireTables();
  const { data: memberships, error } = await supabase
    .from("horse_watch_group_members")
    .select("group_id,role,joined_at")
    .eq("user_id", userId);
  if (error) {
    if (schemaMissing(error)) throw pending();
    throw error;
  }
  const ids = (memberships ?? []).map((row: { group_id: string }) => row.group_id);
  if (!ids.length) return [];
  const { data: groups, error: groupError } = await supabase
    .from("horse_watch_groups")
    .select("id,name,owner_id,created_at,updated_at")
    .in("id", ids)
    .is("deleted_at", null)
    .order("updated_at", { ascending: false });
  if (groupError) throw groupError;
  const { data: horses } = await supabase.from("horse_watch_group_horses").select("group_id,next_entry,target_claim_usd").in("group_id", ids);
  const counts = new Map<string, { horses: number; tags: number }>();
  for (const horse of horses ?? []) {
    const current = counts.get(horse.group_id) ?? { horses: 0, tags: 0 };
    current.horses += 1;
    const entry = horse.next_entry as { atOrBelowTarget?: boolean } | null;
    if (entry?.atOrBelowTarget) current.tags += 1;
    counts.set(horse.group_id, current);
  }
  const roleByGroup = new Map((memberships ?? []).map((row: { group_id: string; role: string }) => [row.group_id, row.role]));
  return (groups ?? []).map((group: { id: string; name: string; owner_id: string; created_at: string; updated_at: string }) => ({
    id: group.id,
    name: group.name,
    ownerId: group.owner_id,
    role: roleByGroup.get(group.id) ?? "member",
    horseCount: counts.get(group.id)?.horses ?? 0,
    tagCount: counts.get(group.id)?.tags ?? 0,
    createdAt: group.created_at,
    updatedAt: group.updated_at,
  }));
}

export async function createGroup(userId: string, nameRaw: unknown) {
  await requireTables();
  const name = clip(nameRaw, 80);
  if (!name) throw new WatchGroupError(400, "invalid_name", "Give the group a name.");
  const invite = token();
  const { data, error } = await supabase
    .from("horse_watch_groups")
    .insert({ name, owner_id: userId, invite_token: invite })
    .select("id,name,owner_id,invite_token,created_at")
    .single();
  if (error || !data) {
    if (schemaMissing(error)) throw pending();
    throw error ?? new Error("create_failed");
  }
  const member = await supabase.from("horse_watch_group_members").insert({ group_id: data.id, user_id: userId, role: "owner" });
  if (member.error) throw member.error;
  return {
    id: data.id,
    name: data.name,
    ownerId: data.owner_id,
    inviteToken: data.invite_token,
    inviteUrl: `${siteOrigin()}/watch-groups/join/${data.invite_token}`,
    createdAt: data.created_at,
  };
}

export async function renameGroup(userId: string, groupId: string, nameRaw: unknown) {
  const { group } = await requireOwner(groupId, userId);
  const name = clip(nameRaw, 80);
  if (!name) throw new WatchGroupError(400, "invalid_name", "Give the group a name.");
  const { error } = await supabase.from("horse_watch_groups").update({ name, updated_at: new Date().toISOString() }).eq("id", group.id);
  if (error) throw error;
  return { id: group.id, name };
}

export async function deleteGroup(userId: string, groupId: string) {
  const { group } = await requireOwner(groupId, userId);
  const { error } = await supabase
    .from("horse_watch_groups")
    .update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", group.id);
  if (error) throw error;
  return { ok: true };
}

export async function rotateInvite(userId: string, groupId: string) {
  const { group } = await requireOwner(groupId, userId);
  const invite = token();
  const { error } = await supabase.from("horse_watch_groups").update({ invite_token: invite, updated_at: new Date().toISOString() }).eq("id", group.id);
  if (error) throw error;
  return { inviteToken: invite, inviteUrl: `${siteOrigin()}/watch-groups/join/${invite}` };
}

async function findAccount(query: string) {
  const value = clip(query, 254);
  if (!value) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    const { data } = await supabase.from("accounts").select("id,email,first_name,last_name,status,phone_e164").eq("id", value).eq("status", "active").maybeSingle();
    return data ?? null;
  }
  const phone = normalizePhoneE164(value);
  if (phone && !value.includes("@") && /^[+\d\s().-]+$/.test(value)) {
    const { data, error } = await supabase.from("accounts").select("id,email,first_name,last_name,status,phone_e164").eq("phone_e164", phone).eq("status", "active").limit(2);
    if (error && !schemaMissing(error)) throw error;
    if (data?.length === 1) return data[0];
    if ((data ?? []).length > 1) throw new WatchGroupError(409, "ambiguous_member", "More than one member uses that phone. Invite by email.");
    return null;
  }
  if (value.includes("@")) {
    const { data } = await supabase.from("accounts").select("id,email,first_name,last_name,status").ilike("email", value).eq("status", "active").limit(2);
    return data?.length === 1 ? data[0] : data?.[0] ?? null;
  }
  const parts = value.split(" ").filter(Boolean);
  let lookup = supabase.from("accounts").select("id,email,first_name,last_name,status").eq("status", "active").limit(5);
  if (parts.length >= 2) lookup = lookup.ilike("first_name", parts[0]).ilike("last_name", parts.slice(1).join(" "));
  else lookup = lookup.or(`first_name.ilike.${value},last_name.ilike.${value}`);
  const { data } = await lookup;
  if ((data ?? []).length === 1) return data![0];
  if ((data ?? []).length > 1) throw new WatchGroupError(409, "ambiguous_member", "More than one member matches that name. Invite by email.");
  return null;
}

function inviteFields(body: unknown) {
  if (typeof body === "string") return { query: clip(body, 254), userId: "", email: "", phone: "" };
  const row = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  return {
    query: clip(row.query ?? row.name, 254),
    userId: clip(row.userId, 40),
    email: clip(row.email, 254).toLowerCase(),
    phone: clip(row.phone, 40),
  };
}

function presentInvite(row: {
  id: string | null;
  userId: string | null;
  status: string;
  inviteUrl: string;
  pendingSignup: boolean;
  sent: { email: boolean; sms: boolean };
}) {
  return {
    id: row.id,
    userId: row.userId,
    status: row.status,
    inviteUrl: row.inviteUrl,
    pendingSignup: row.pendingSignup,
    sent: row.sent,
  };
}

export async function inviteMember(userId: string, groupId: string, body: unknown) {
  const { group } = await requireOwner(groupId, userId);
  const input = inviteFields(body);
  const phone = input.phone ? normalizePhoneE164(input.phone) : input.query && /^[+\d\s().-]+$/.test(input.query) ? normalizePhoneE164(input.query) : null;
  if (input.phone && !phone) throw new WatchGroupError(400, "invalid_phone", "Enter a valid phone number.");
  const lookup = input.userId || input.email || phone || input.query;
  if (!lookup) throw new WatchGroupError(400, "invalid_invite", "Choose a Stayblz member, or enter an email or phone.");
  const account = await findAccount(lookup);
  if (account) {
    if (account.id === userId) throw new WatchGroupError(400, "self_invite", "You are already in this group.");
    const existing = await membership(group.id, account.id);
    if (existing) throw new WatchGroupError(409, "already_member", "That person is already in this group.");
  }
  const inviteToken = token();
  const email = account?.email ?? (input.email || (lookup.includes("@") ? lookup.toLowerCase() : null));
  const insert: Record<string, unknown> = {
    group_id: group.id,
    invited_by: userId,
    email,
    user_id: account?.id ?? null,
    token: inviteToken,
  };
  if (phone) insert.phone = phone;
  let { data, error } = await supabase
    .from("horse_watch_group_invites")
    .insert(insert)
    .select("id,token,email,user_id,status,created_at")
    .single();
  if (error && phone && schemaMissing(error)) {
    delete insert.phone;
    if (!insert.email && !insert.user_id) {
      const inviteUrl = `${siteOrigin()}/watch-groups/join/${group.invite_token}`;
      let smsSent = false;
      if (alertSmsConfigured()) {
        const inviter = (await namesFor([userId])).get(userId) ?? "A Stayblz member";
        const sent = await sendAlertSms({
          to: phone,
          text: `${inviter} invited you to the ${group.name} horse group on Stayblz. Open ${inviteUrl} to join.`,
        });
        smsSent = !!sent.sent;
      }
      return presentInvite({
        id: null,
        userId: null,
        status: "pending",
        inviteUrl,
        pendingSignup: true,
        sent: { email: false, sms: smsSent },
      });
    }
    ({ data, error } = await supabase
      .from("horse_watch_group_invites")
      .insert(insert)
      .select("id,token,email,user_id,status,created_at")
      .single());
  }
  if (error || !data) {
    if (String(error?.code) === "23514") throw new WatchGroupError(400, "invalid_invite", "Enter an email, phone, or Stayblz member.");
    throw error ?? new Error("invite_failed");
  }
  const inviteUrl = `${siteOrigin()}/watch-groups/join/${inviteToken}`;
  let emailSent = false;
  let smsSent = false;
  if (account?.id) {
    notify({
      kind: "watch_group_invite",
      to: [account.id],
      actor: userId,
      title: `Join ${group.name}`,
      body: `{actor} invited you to the ${group.name} horse group.`,
      link: `/watch-groups/join/${inviteToken}`,
      ref: `watch-invite:${data.id}`,
    });
  } else if (email && transactionalEmailConfigured()) {
    const inviter = (await namesFor([userId])).get(userId) ?? "A Stayblz member";
    void sendTransactionalEmail({
      to: email,
      subject: `${inviter} invited you to ${group.name} on Stayblz`,
      text: `${inviter} invited you to the private horse group ${group.name}. Open ${inviteUrl} to join.`,
      html: stayblzEmailHtml({
        preview: `Join ${group.name} on Stayblz`,
        kicker: "Horse watch group",
        title: `Join ${group.name}`,
        bodyHtml: `<p>${escapeHtml(inviter)} invited you to a private horse group on Stayblz.</p>`,
        buttonLabel: "Open the invite",
        buttonUrl: inviteUrl,
        footer: "Stayblz",
      }),
    });
    emailSent = true;
  }
  if (!account && phone && alertSmsConfigured()) {
    const inviter = (await namesFor([userId])).get(userId) ?? "A Stayblz member";
    const sent = await sendAlertSms({
      to: phone,
      text: `${inviter} invited you to the ${group.name} horse group on Stayblz. Open ${inviteUrl} to join.`,
    });
    smsSent = !!sent.sent;
  }
  return presentInvite({
    id: data.id,
    userId: data.user_id,
    status: data.status,
    inviteUrl,
    pendingSignup: !account,
    sent: { email: emailSent, sms: smsSent },
  });
}

export async function revokeInvite(userId: string, groupId: string, inviteId: string) {
  const { group } = await requireOwner(groupId, userId);
  if (!isUuid(inviteId)) throw new WatchGroupError(404, "not_found", "That invite was not found.");
  const { data, error } = await supabase
    .from("horse_watch_group_invites")
    .update({ status: "canceled" })
    .eq("id", inviteId)
    .eq("group_id", group.id)
    .eq("status", "pending")
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new WatchGroupError(404, "not_found", "That invite was not found.");
  return { ok: true };
}

export async function getGroupChat(userId: string, groupId: string) {
  const { group } = await requireMember(groupId, userId);
  const chat = await ensureGroupChat(group, userId);
  if (!chat) throw new WatchGroupError(503, "chat_unavailable", "Group chat is not available right now.");
  return chat;
}

export async function previewInvite(rawToken: string) {
  await requireTables();
  const value = clip(rawToken, 48);
  if (!/^[0-9a-f]{48}$/.test(value)) return { valid: false };
  const byGroup = await supabase
    .from("horse_watch_groups")
    .select("id,name,owner_id,deleted_at")
    .eq("invite_token", value)
    .maybeSingle();
  if (byGroup.data && !byGroup.data.deleted_at) {
    const names = await namesFor([byGroup.data.owner_id]);
    return { valid: true, groupId: byGroup.data.id, groupName: byGroup.data.name, invitedBy: names.get(byGroup.data.owner_id) ?? "A Stayblz member" };
  }
  const byInvite = await supabase
    .from("horse_watch_group_invites")
    .select("id,group_id,invited_by,status")
    .eq("token", value)
    .maybeSingle();
  if (!byInvite.data || byInvite.data.status !== "pending") return { valid: false };
  const group = await loadGroup(byInvite.data.group_id).catch(() => null);
  if (!group) return { valid: false };
  const names = await namesFor([byInvite.data.invited_by]);
  return { valid: true, groupId: group.id, groupName: group.name, invitedBy: names.get(byInvite.data.invited_by) ?? "A Stayblz member" };
}

export async function acceptInvite(userId: string, rawToken: string) {
  await requireTables();
  const preview = await previewInvite(rawToken);
  if (!preview.valid || !preview.groupId) throw new WatchGroupError(404, "invite_invalid", "That invite is not valid.");
  const existing = await membership(preview.groupId, userId);
  if (!existing) {
    const inserted = await supabase.from("horse_watch_group_members").insert({ group_id: preview.groupId, user_id: userId, role: "member" });
    if (inserted.error) throw inserted.error;
  }
  await supabase
    .from("horse_watch_group_invites")
    .update({ status: "accepted", accepted_at: new Date().toISOString(), user_id: userId })
    .eq("token", clip(rawToken, 48))
    .eq("status", "pending");
  const group = await loadGroup(preview.groupId);
  void syncGroupChatMember(group, userId);
  return { groupId: preview.groupId, groupName: preview.groupName };
}

export async function removeMember(userId: string, groupId: string, memberId: string) {
  const { group } = await requireOwner(groupId, userId);
  if (!isUuid(memberId)) throw new WatchGroupError(400, "invalid_member", "Choose a member.");
  if (memberId === group.owner_id) throw new WatchGroupError(400, "owner_stays", "The owner cannot be removed.");
  await removeGroupChatMember(group, memberId);
  const { error } = await supabase.from("horse_watch_group_members").delete().eq("group_id", group.id).eq("user_id", memberId);
  if (error) throw error;
  return { ok: true };
}

export async function leaveGroup(userId: string, groupId: string) {
  const { group, member } = await requireMember(groupId, userId);
  if (member.role === "owner" || group.owner_id === userId) {
    throw new WatchGroupError(400, "owner_cannot_leave", "The owner can delete the group instead of leaving.");
  }
  await removeGroupChatMember(group, userId);
  const { error } = await supabase.from("horse_watch_group_members").delete().eq("group_id", group.id).eq("user_id", userId);
  if (error) throw error;
  return { ok: true };
}

function money(value: unknown) {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(/[$,]/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000) return null;
  return Math.round(n);
}

export async function addHorse(userId: string, groupId: string, body: Record<string, unknown>) {
  const { group } = await requireMember(groupId, userId);
  const horseName = clip(body.horseName ?? body.name, 120);
  const horseKey = horseKeyFromInput({ horseKey: body.horseKey ?? body.id, horseName, code: body.code });
  if (!horseName || !horseKey) throw new WatchGroupError(400, "invalid_horse", "Choose a horse to add.");
  const target = money(body.targetClaimUsd ?? body.targetPrice);
  const { data, error } = await supabase
    .from("horse_watch_group_horses")
    .insert({
      group_id: group.id,
      horse_key: horseKey,
      horse_name: horseName,
      code: clip(body.code, 20) || null,
      sire: clip(body.sire, 120) || null,
      dam: clip(body.dam, 120) || null,
      added_by: userId,
      target_claim_usd: target,
    })
    .select("*")
    .single();
  if (error) {
    if (String(error.code) === "23505") throw new WatchGroupError(409, "already_added", "That horse is already in this group.");
    throw error;
  }
  await supabase.from("horse_watch_groups").update({ updated_at: new Date().toISOString() }).eq("id", group.id);
  const comment = clip(body.comment ?? body.reasoning, 2000);
  if (comment) {
    await supabase.from("horse_watch_group_comments").insert({
      group_id: group.id,
      horse_row_id: data.id,
      author_id: userId,
      body: comment,
    });
  }
  return presentHorse(data, await namesFor([userId]));
}

export async function updateHorse(userId: string, groupId: string, horseRowId: string, body: Record<string, unknown>) {
  await requireMember(groupId, userId);
  if (!isUuid(horseRowId)) throw new WatchGroupError(404, "not_found", "That horse is not in this group.");
  const patch: Record<string, unknown> = {};
  if ("targetClaimUsd" in body || "targetPrice" in body) patch.target_claim_usd = money(body.targetClaimUsd ?? body.targetPrice);
  if (!Object.keys(patch).length) throw new WatchGroupError(400, "nothing_to_save", "Set a target claim price.");
  const { data, error } = await supabase
    .from("horse_watch_group_horses")
    .update(patch)
    .eq("id", horseRowId)
    .eq("group_id", groupId)
    .select("*")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new WatchGroupError(404, "not_found", "That horse is not in this group.");
  return presentHorse(data, await namesFor([data.added_by]));
}

export async function removeHorse(userId: string, groupId: string, horseRowId: string) {
  await requireMember(groupId, userId);
  if (!isUuid(horseRowId)) throw new WatchGroupError(404, "not_found", "That horse is not in this group.");
  const { error } = await supabase.from("horse_watch_group_horses").delete().eq("id", horseRowId).eq("group_id", groupId);
  if (error) throw error;
  return { ok: true };
}

function presentHorse(row: any, names: Map<string, string>) {
  const entry = row.next_entry && typeof row.next_entry === "object" ? row.next_entry : null;
  return {
    id: row.id,
    horseKey: row.horse_key,
    horseName: row.horse_name,
    code: row.code,
    sire: row.sire,
    dam: row.dam,
    horsePath: `/h/${encodeURIComponent(row.horse_key)}`,
    addedBy: names.get(row.added_by) ?? "A Stayblz member",
    addedById: row.added_by,
    addedAt: row.added_at,
    targetClaimUsd: row.target_claim_usd,
    lastClaimingUsd: row.last_claiming_usd,
    lastRaceKind: row.last_race_kind,
    nextEntry: entry,
    saleHit: row.sale_hit,
    atOrBelowTarget: !!entry?.atOrBelowTarget,
    checkedAt: row.checked_at,
  };
}

export async function getGroup(userId: string, groupId: string, sort = "priority") {
  const { group, member } = await requireMember(groupId, userId);
  const inviteSelect = member.role === "owner"
    ? supabase.from("horse_watch_group_invites").select("id,email,phone,user_id,status,created_at,token").eq("group_id", group.id).eq("status", "pending")
    : Promise.resolve({ data: [] as any[], error: null });
  const [{ data: members }, { data: horses }, inviteResult] = await Promise.all([
    supabase.from("horse_watch_group_members").select("user_id,role,joined_at").eq("group_id", group.id),
    supabase.from("horse_watch_group_horses").select("*").eq("group_id", group.id).limit(300),
    inviteSelect,
  ]);
  let invites = inviteResult.data;
  if (member.role === "owner" && inviteResult.error && schemaMissing(inviteResult.error)) {
    const fallback = await supabase.from("horse_watch_group_invites").select("id,email,user_id,status,created_at,token").eq("group_id", group.id).eq("status", "pending");
    invites = fallback.data;
  } else if (inviteResult.error) {
    throw inviteResult.error;
  }
  const names = await namesFor([
    group.owner_id,
    ...(members ?? []).map((row: { user_id: string }) => row.user_id),
    ...(horses ?? []).map((row: { added_by: string }) => row.added_by),
    ...(invites ?? []).map((row: { user_id?: string | null }) => row.user_id).filter((id): id is string => !!id),
  ]);
  const presented = (horses ?? []).map((row: any) => presentHorse(row, names));
  presented.sort((a, b) => compareHorses(a, b, sort));
  return {
    id: group.id,
    name: group.name,
    ownerId: group.owner_id,
    role: member.role,
    inviteToken: member.role === "owner" ? group.invite_token : null,
    inviteUrl: member.role === "owner" ? `${siteOrigin()}/watch-groups/join/${group.invite_token}` : null,
    members: (members ?? []).map((row: { user_id: string; role: string; joined_at: string }) => ({
      userId: row.user_id,
      name: names.get(row.user_id) ?? "A Stayblz member",
      role: row.role,
      joinedAt: row.joined_at,
    })),
    pendingInvites: (invites ?? []).map((row: any) => ({
      id: row.id,
      userId: row.user_id,
      name: row.user_id ? names.get(row.user_id) ?? "A Stayblz member" : "Invite",
      inviteUrl: `${siteOrigin()}/watch-groups/join/${row.token}`,
      createdAt: row.created_at,
    })),
    horses: presented,
    salesData: true,
    salesNote: "Sale alerts use stored Stayblz auction catalog rows. A horse is matched by name.",
  };
}

function compareHorses(a: ReturnType<typeof presentHorse>, b: ReturnType<typeof presentHorse>, sort: string) {
  if (sort === "name") return a.horseName.localeCompare(b.horseName);
  if (sort === "target") return (a.targetClaimUsd ?? 1e12) - (b.targetClaimUsd ?? 1e12);
  if (sort === "claim") return (a.nextEntry?.claimingPrice ?? 1e12) - (b.nextEntry?.claimingPrice ?? 1e12);
  if (sort === "date") return String(a.nextEntry?.raceDate ?? "9999").localeCompare(String(b.nextEntry?.raceDate ?? "9999"));
  const score = (row: typeof a) => (row.atOrBelowTarget ? 0 : row.nextEntry ? 1 : 2);
  return score(a) - score(b) || String(a.nextEntry?.raceDate ?? "9999").localeCompare(String(b.nextEntry?.raceDate ?? "9999")) || a.horseName.localeCompare(b.horseName);
}

export async function listComments(userId: string, groupId: string, horseRowId: string) {
  await requireMember(groupId, userId);
  if (!isUuid(horseRowId)) throw new WatchGroupError(404, "not_found", "That horse is not in this group.");
  const { data, error } = await supabase
    .from("horse_watch_group_comments")
    .select("id,parent_id,author_id,body,created_at")
    .eq("group_id", groupId)
    .eq("horse_row_id", horseRowId)
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) throw error;
  const names = await namesFor((data ?? []).map((row: { author_id: string }) => row.author_id));
  return (data ?? []).map((row: any) => ({
    id: row.id,
    parentId: row.parent_id,
    authorId: row.author_id,
    authorName: names.get(row.author_id) ?? "A Stayblz member",
    body: row.body,
    createdAt: row.created_at,
  }));
}

export async function addComment(userId: string, groupId: string, horseRowId: string, bodyRaw: unknown, parentId?: unknown) {
  const { group } = await requireMember(groupId, userId);
  if (!isUuid(horseRowId)) throw new WatchGroupError(404, "not_found", "That horse is not in this group.");
  const body = clip(bodyRaw, 2000);
  if (!body) throw new WatchGroupError(400, "empty_comment", "Write a comment.");
  const parent = typeof parentId === "string" && isUuid(parentId) ? parentId : null;
  const horse = await supabase.from("horse_watch_group_horses").select("id,horse_name").eq("id", horseRowId).eq("group_id", groupId).maybeSingle();
  if (!horse.data) throw new WatchGroupError(404, "not_found", "That horse is not in this group.");
  const { data, error } = await supabase
    .from("horse_watch_group_comments")
    .insert({ group_id: groupId, horse_row_id: horseRowId, parent_id: parent, author_id: userId, body })
    .select("id,parent_id,author_id,body,created_at")
    .single();
  if (error || !data) throw error ?? new Error("comment_failed");
  const { data: members } = await supabase.from("horse_watch_group_members").select("user_id").eq("group_id", groupId);
  notify({
    kind: "watch_group_comment",
    to: (members ?? []).map((row: { user_id: string }) => row.user_id),
    actor: userId,
    title: `${horse.data.horse_name} in ${group.name}`,
    body: `{actor}: ${body}`,
    link: `/watch-groups/${groupId}?horse=${horseRowId}`,
    ref: `watch-comment:${data.id}`,
  });
  const names = await namesFor([userId]);
  return {
    id: data.id,
    parentId: data.parent_id,
    authorId: data.author_id,
    authorName: names.get(userId) ?? "A Stayblz member",
    body: data.body,
    createdAt: data.created_at,
  };
}

export async function memberIds(groupId: string) {
  const { data } = await supabase.from("horse_watch_group_members").select("user_id").eq("group_id", groupId);
  return (data ?? []).map((row: { user_id: string }) => row.user_id);
}
