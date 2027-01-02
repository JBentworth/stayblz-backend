/**
 * Barn Watch sharing: invites, accepted viewers, alert prefs, and on-call order.
 * Reads and writes go to Postgres when migration 202701090008 is applied.
 * A short cache sits in front of those reads. Until the tables exist, process memory
 * is used so a deploy before apply does not 500; a restart then still loses that state.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { lookupAvatars } from "./avatarLookup";
import { siteOrigin } from "./site";
import { normalizePhoneE164 } from "./sms";

export const BARN_WATCH_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MS = 5_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BarnWatchInviteStatus = "pending" | "accepted" | "declined" | "revoked" | "expired";

export type BarnWatchInvite = {
  id: string;
  barnId: string;
  token: string;
  tokenHash: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  invitedUserId: string | null;
  invitedBy: string;
  createdAt: string;
  acceptedAt: string | null;
  acceptedUserId: string | null;
  declinedAt: string | null;
  declinedUserId: string | null;
  revokedAt: string | null;
  expiresAt: string;
  lastSentChannel: string | null;
  lastSentStatus: string | null;
  lastSentAt: string | null;
};

export type BarnWatchAlertPrefs = {
  inApp: boolean;
  push: boolean;
  sms: boolean;
  email: boolean;
  call: boolean;
};

export type BarnWatchViewerRow = {
  barnId: string;
  userId: string;
  role: "viewer";
  addedBy: string | null;
  createdAt: string;
  sourceInviteId: string | null;
};

type CacheSlot<T> = { at: number; value: T };

const memoryInvites = new Map<string, BarnWatchInvite>();
const memoryViewers = new Map<string, Map<string, BarnWatchViewerRow>>();
const memoryPrefs = new Map<string, BarnWatchAlertPrefs>();
const memoryOnCall = new Map<string, string[]>();

const inviteCache = new Map<string, CacheSlot<BarnWatchInvite[]>>();
const viewerCache = new Map<string, CacheSlot<BarnWatchViewerRow[]>>();
const prefsCache = new Map<string, CacheSlot<BarnWatchAlertPrefs>>();
const onCallCache = new Map<string, CacheSlot<string[]>>();

let tablesReady: boolean | null = null;
let tablesCheckedAt = 0;

export function defaultAlertPrefs(): BarnWatchAlertPrefs {
  return { inApp: true, push: true, sms: true, email: true, call: true };
}

export function hashInviteToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function inviteLink(token: string) {
  return `${siteOrigin()}/barn-watch/invite/${token}`;
}

export function memberInvitePath(inviteId: string) {
  return `/barn-watch/invite/member/${inviteId}`;
}

function prefsKey(barnId: string, userId: string) {
  return `${barnId}:${userId}`;
}

function fresh<T>(slot: CacheSlot<T> | undefined): T | null {
  if (!slot) return null;
  if (Date.now() - slot.at > CACHE_MS) return null;
  return slot.value;
}

function dropBarnCache(barnId: string) {
  inviteCache.delete(barnId);
  viewerCache.delete(barnId);
  onCallCache.delete(barnId);
  for (const key of [...prefsCache.keys()]) {
    if (key.startsWith(`${barnId}:`)) prefsCache.delete(key);
  }
}

export function resetBarnWatchAccessMemory() {
  memoryInvites.clear();
  memoryViewers.clear();
  memoryPrefs.clear();
  memoryOnCall.clear();
  inviteCache.clear();
  viewerCache.clear();
  prefsCache.clear();
  onCallCache.clear();
  tablesReady = null;
  tablesCheckedAt = 0;
}

export async function resetBarnWatchAccess() {
  resetBarnWatchAccessMemory();
  if (!(await barnWatchAccessTablesReady())) return;
  await supabase.from("barn_watch_on_call").delete().neq("barn_id", "00000000-0000-0000-0000-000000000000");
  await supabase.from("barn_watch_alert_prefs").delete().neq("barn_id", "00000000-0000-0000-0000-000000000000");
  await supabase.from("barn_watch_viewers").delete().neq("barn_id", "00000000-0000-0000-0000-000000000000");
  await supabase.from("barn_watch_invites").delete().neq("barn_id", "00000000-0000-0000-0000-000000000000");
  resetBarnWatchAccessMemory();
  tablesReady = true;
}

export async function barnWatchAccessTablesReady() {
  if (tablesReady === true) return true;
  if (tablesReady === false && Date.now() - tablesCheckedAt < 15_000) return false;
  const probe = await supabase.from("barn_watch_invites").select("id").limit(1);
  tablesCheckedAt = Date.now();
  if (probe.error) {
    if (schemaMissing(probe.error)) {
      tablesReady = false;
      warnOnce("barn-watch-access", "[barn-watch] sharing tables missing (migration 202701090008 not applied); using process memory");
      return false;
    }
    throw probe.error;
  }
  tablesReady = true;
  return true;
}

function inviteFromRow(row: Record<string, unknown>, token = ""): BarnWatchInvite {
  return {
    id: String(row.id),
    barnId: String(row.barn_id),
    token,
    tokenHash: String(row.token_hash ?? ""),
    email: typeof row.email === "string" ? row.email : null,
    phone: typeof row.phone === "string" ? row.phone : null,
    name: typeof row.name === "string" ? row.name : null,
    invitedUserId: row.invited_user_id ? String(row.invited_user_id) : null,
    invitedBy: String(row.created_by),
    createdAt: String(row.created_at),
    acceptedAt: row.accepted_at ? String(row.accepted_at) : null,
    acceptedUserId: row.accepted_by ? String(row.accepted_by) : null,
    declinedAt: row.declined_at ? String(row.declined_at) : null,
    declinedUserId: row.declined_by ? String(row.declined_by) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    expiresAt: String(row.expires_at),
    lastSentChannel: typeof row.last_sent_channel === "string" ? row.last_sent_channel : null,
    lastSentStatus: typeof row.last_sent_status === "string" ? row.last_sent_status : null,
    lastSentAt: row.last_sent_at ? String(row.last_sent_at) : null,
  };
}

function inviteToRow(invite: BarnWatchInvite) {
  return {
    id: invite.id,
    barn_id: invite.barnId,
    token_hash: invite.tokenHash,
    name: invite.name,
    email: invite.email,
    phone: invite.phone,
    invited_user_id: invite.invitedUserId,
    created_by: invite.invitedBy,
    created_at: invite.createdAt,
    expires_at: invite.expiresAt,
    accepted_at: invite.acceptedAt,
    accepted_by: invite.acceptedUserId,
    declined_at: invite.declinedAt,
    declined_by: invite.declinedUserId,
    revoked_at: invite.revokedAt,
    last_sent_channel: invite.lastSentChannel,
    last_sent_status: invite.lastSentStatus,
    last_sent_at: invite.lastSentAt,
  };
}

export function watchInviteStatus(invite: BarnWatchInvite, now = Date.now()): BarnWatchInviteStatus {
  if (invite.revokedAt) return "revoked";
  if (invite.acceptedAt) return "accepted";
  if (invite.declinedAt) return "declined";
  if (Date.parse(invite.expiresAt) <= now) return "expired";
  return "pending";
}

async function loadInvites(barnId: string) {
  const cached = fresh(inviteCache.get(barnId));
  if (cached) return cached.map((row) => ({ ...row }));
  if (!(await barnWatchAccessTablesReady())) {
    return [...memoryInvites.values()].filter((invite) => invite.barnId === barnId).map((row) => ({ ...row }));
  }
  const { data, error } = await supabase.from("barn_watch_invites").select("*").eq("barn_id", barnId);
  if (error) throw error;
  const rows = (data ?? []).map((row) => inviteFromRow(row as Record<string, unknown>));
  inviteCache.set(barnId, { at: Date.now(), value: rows });
  return rows.map((row) => ({ ...row }));
}

async function saveInvite(invite: BarnWatchInvite) {
  dropBarnCache(invite.barnId);
  if (!(await barnWatchAccessTablesReady())) {
    memoryInvites.set(invite.tokenHash, { ...invite, token: "" });
    return invite;
  }
  const { error } = await supabase.from("barn_watch_invites").upsert(inviteToRow(invite), { onConflict: "id" });
  if (error) throw error;
  return invite;
}

export async function createWatchInvite(input: {
  barnId: string;
  invitedBy: string;
  email?: string | null;
  phone?: string | null;
  name?: string | null;
  invitedUserId?: string | null;
}) {
  const token = randomBytes(24).toString("hex");
  const invite: BarnWatchInvite = {
    id: randomUUID(),
    barnId: input.barnId,
    token,
    tokenHash: hashInviteToken(token),
    email: input.email ?? null,
    phone: input.phone ?? null,
    name: input.name ?? null,
    invitedUserId: input.invitedUserId ?? null,
    invitedBy: input.invitedBy,
    createdAt: new Date().toISOString(),
    acceptedAt: null,
    acceptedUserId: null,
    declinedAt: null,
    declinedUserId: null,
    revokedAt: null,
    expiresAt: new Date(Date.now() + BARN_WATCH_INVITE_TTL_MS).toISOString(),
    lastSentChannel: null,
    lastSentStatus: null,
    lastSentAt: null,
  };
  await saveInvite(invite);
  return invite;
}

export async function markInviteSent(invite: BarnWatchInvite, channel: string, status: string) {
  invite.lastSentChannel = channel;
  invite.lastSentStatus = status;
  invite.lastSentAt = new Date().toISOString();
  await saveInvite({ ...invite, token: "" });
  return invite;
}

export async function rotateInviteToken(invite: BarnWatchInvite) {
  const token = randomBytes(24).toString("hex");
  const previousHash = invite.tokenHash;
  invite.token = token;
  invite.tokenHash = hashInviteToken(token);
  dropBarnCache(invite.barnId);
  if (!(await barnWatchAccessTablesReady())) {
    memoryInvites.delete(previousHash);
    memoryInvites.set(invite.tokenHash, { ...invite, token: "" });
    return invite;
  }
  const { error } = await supabase.from("barn_watch_invites").update({ token_hash: invite.tokenHash }).eq("id", invite.id);
  if (error) throw error;
  return invite;
}

export async function listWatchInvites(barnId: string) {
  return loadInvites(barnId);
}

export async function watchInviteByToken(token: string) {
  if (!token) return null;
  const tokenHash = hashInviteToken(token);
  if (!(await barnWatchAccessTablesReady())) {
    const invite = memoryInvites.get(tokenHash);
    return invite ? { ...invite, token } : null;
  }
  const { data, error } = await supabase.from("barn_watch_invites").select("*").eq("token_hash", tokenHash).maybeSingle();
  if (error) throw error;
  return data ? inviteFromRow(data as Record<string, unknown>, token) : null;
}

export async function watchInviteById(barnId: string, inviteId: string) {
  const rows = await loadInvites(barnId);
  return rows.find((invite) => invite.id === inviteId) ?? null;
}

export async function watchInviteByIdOnly(inviteId: string) {
  if (!UUID.test(inviteId)) return null;
  if (!(await barnWatchAccessTablesReady())) {
    return [...memoryInvites.values()].find((invite) => invite.id === inviteId) ?? null;
  }
  const { data, error } = await supabase.from("barn_watch_invites").select("*").eq("id", inviteId).maybeSingle();
  if (error) throw error;
  return data ? inviteFromRow(data as Record<string, unknown>) : null;
}

export async function pendingInvitesForUser(userId: string) {
  if (!(await barnWatchAccessTablesReady())) {
    return [...memoryInvites.values()].filter(
      (invite) => invite.invitedUserId === userId && watchInviteStatus(invite) === "pending",
    );
  }
  const { data, error } = await supabase
    .from("barn_watch_invites")
    .select("*")
    .eq("invited_user_id", userId)
    .is("accepted_at", null)
    .is("declined_at", null)
    .is("revoked_at", null);
  if (error) throw error;
  return (data ?? [])
    .map((row) => inviteFromRow(row as Record<string, unknown>))
    .filter((invite) => watchInviteStatus(invite) === "pending");
}

async function loadViewers(barnId: string) {
  const cached = fresh(viewerCache.get(barnId));
  if (cached) return cached.map((row) => ({ ...row }));
  if (!(await barnWatchAccessTablesReady())) {
    const rows = [...(memoryViewers.get(barnId)?.values() ?? [])];
    viewerCache.set(barnId, { at: Date.now(), value: rows });
    return rows.map((row) => ({ ...row }));
  }
  const { data, error } = await supabase.from("barn_watch_viewers").select("*").eq("barn_id", barnId);
  if (error) throw error;
  const rows: BarnWatchViewerRow[] = (data ?? []).map((row) => ({
    barnId: String(row.barn_id),
    userId: String(row.user_id),
    role: "viewer" as const,
    addedBy: row.added_by ? String(row.added_by) : null,
    createdAt: String(row.created_at),
    sourceInviteId: row.source_invite_id ? String(row.source_invite_id) : null,
  }));
  viewerCache.set(barnId, { at: Date.now(), value: rows });
  return rows.map((row) => ({ ...row }));
}

export async function barnWatchGrantedViewerRows(barnId: string) {
  return loadViewers(barnId);
}

export async function barnWatchGrantedViewerIds(barnId: string) {
  return new Set((await loadViewers(barnId)).map((row) => row.userId));
}

export async function grantBarnWatchViewer(
  barnId: string,
  userId: string,
  addedBy: string | null = null,
  sourceInviteId: string | null = null,
) {
  dropBarnCache(barnId);
  const row: BarnWatchViewerRow = {
    barnId,
    userId,
    role: "viewer",
    addedBy,
    createdAt: new Date().toISOString(),
    sourceInviteId,
  };
  if (!(await barnWatchAccessTablesReady())) {
    const set = memoryViewers.get(barnId) ?? new Map<string, BarnWatchViewerRow>();
    if (!set.has(userId)) set.set(userId, row);
    memoryViewers.set(barnId, set);
    return;
  }
  const { error } = await supabase.from("barn_watch_viewers").upsert({
    barn_id: barnId,
    user_id: userId,
    role: "viewer",
    added_by: addedBy,
    source_invite_id: sourceInviteId,
  }, { onConflict: "barn_id,user_id" });
  if (error) throw error;
}

export async function revokeBarnWatchViewer(barnId: string, userId: string) {
  dropBarnCache(barnId);
  if (!(await barnWatchAccessTablesReady())) {
    memoryViewers.get(barnId)?.delete(userId);
    return;
  }
  const { error } = await supabase.from("barn_watch_viewers").delete().eq("barn_id", barnId).eq("user_id", userId);
  if (error) throw error;
}

export async function acceptWatchInvite(token: string, userId: string) {
  const invite = await watchInviteByToken(token);
  return acceptInviteRecord(invite, userId);
}

export async function acceptWatchInviteById(inviteId: string, userId: string) {
  const invite = await watchInviteByIdOnly(inviteId);
  return acceptInviteRecord(invite, userId);
}

async function acceptInviteRecord(invite: BarnWatchInvite | null, userId: string) {
  if (!invite || invite.revokedAt || invite.declinedAt) return null;
  if (watchInviteStatus(invite) === "expired") return null;
  if (invite.invitedUserId && invite.invitedUserId !== userId) return "wrong_user" as const;
  if (invite.acceptedUserId && invite.acceptedUserId !== userId) return "taken" as const;
  invite.acceptedAt = invite.acceptedAt ?? new Date().toISOString();
  invite.acceptedUserId = userId;
  await saveInvite({ ...invite, token: "" });
  await grantBarnWatchViewer(invite.barnId, userId, invite.invitedBy, invite.id);
  return invite;
}

export async function declineWatchInvite(inviteId: string, userId: string) {
  const invite = await watchInviteByIdOnly(inviteId);
  if (!invite || invite.revokedAt) return null;
  if (watchInviteStatus(invite) !== "pending") return null;
  if (invite.invitedUserId && invite.invitedUserId !== userId) return "wrong_user" as const;
  invite.declinedAt = new Date().toISOString();
  invite.declinedUserId = userId;
  await saveInvite({ ...invite, token: "" });
  return invite;
}

export async function revokeWatchInvite(barnId: string, inviteId: string) {
  const invite = await watchInviteById(barnId, inviteId);
  if (!invite || invite.revokedAt) return null;
  invite.revokedAt = new Date().toISOString();
  await saveInvite({ ...invite, token: "" });
  if (invite.acceptedUserId) await revokeBarnWatchViewer(barnId, invite.acceptedUserId);
  return invite;
}

export async function getAlertPrefs(barnId: string, userId: string): Promise<BarnWatchAlertPrefs> {
  const key = prefsKey(barnId, userId);
  const cached = fresh(prefsCache.get(key));
  if (cached) return { ...cached };
  if (!(await barnWatchAccessTablesReady())) {
    return { ...(memoryPrefs.get(key) ?? defaultAlertPrefs()) };
  }
  const { data, error } = await supabase
    .from("barn_watch_alert_prefs")
    .select("in_app,push,sms,email,call")
    .eq("barn_id", barnId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  const prefs = data
    ? {
        inApp: data.in_app !== false,
        push: data.push !== false,
        sms: data.sms !== false,
        email: data.email !== false,
        call: data.call !== false,
      }
    : defaultAlertPrefs();
  prefsCache.set(key, { at: Date.now(), value: prefs });
  return { ...prefs };
}

export async function setAlertPrefs(barnId: string, userId: string, next: BarnWatchAlertPrefs) {
  const key = prefsKey(barnId, userId);
  prefsCache.delete(key);
  if (!(await barnWatchAccessTablesReady())) {
    memoryPrefs.set(key, next);
    return next;
  }
  const { error } = await supabase.from("barn_watch_alert_prefs").upsert({
    barn_id: barnId,
    user_id: userId,
    in_app: next.inApp,
    push: next.push,
    sms: next.sms,
    email: next.email,
    call: next.call,
    updated_at: new Date().toISOString(),
  }, { onConflict: "barn_id,user_id" });
  if (error) throw error;
  prefsCache.set(key, { at: Date.now(), value: next });
  return next;
}

export function parseAlertPrefs(body: unknown, current = defaultAlertPrefs()): BarnWatchAlertPrefs | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const row = body as Record<string, unknown>;
  const read = (key: keyof BarnWatchAlertPrefs) => {
    if (row[key] === undefined) return current[key];
    return typeof row[key] === "boolean" ? row[key] : null;
  };
  const inApp = read("inApp");
  const push = read("push");
  const sms = read("sms");
  const email = read("email");
  const call = read("call");
  if (inApp === null || push === null || sms === null || email === null || call === null) return null;
  return { inApp, push, sms, email, call };
}

export async function getOnCallList(barnId: string) {
  const cached = fresh(onCallCache.get(barnId));
  if (cached) return cached.slice();
  if (!(await barnWatchAccessTablesReady())) {
    return (memoryOnCall.get(barnId) ?? []).slice();
  }
  const { data, error } = await supabase
    .from("barn_watch_on_call")
    .select("user_id,position")
    .eq("barn_id", barnId)
    .order("position", { ascending: true });
  if (error) throw error;
  const ids = (data ?? []).map((row) => String(row.user_id));
  onCallCache.set(barnId, { at: Date.now(), value: ids });
  return ids.slice();
}

export async function setOnCallList(barnId: string, userIds: string[]) {
  const clean = [...new Set(userIds.filter((id) => UUID.test(id)))];
  onCallCache.delete(barnId);
  if (!(await barnWatchAccessTablesReady())) {
    memoryOnCall.set(barnId, clean);
    return clean;
  }
  const { error: clearError } = await supabase.from("barn_watch_on_call").delete().eq("barn_id", barnId);
  if (clearError) throw clearError;
  if (clean.length) {
    const { error } = await supabase.from("barn_watch_on_call").insert(
      clean.map((userId, position) => ({ barn_id: barnId, user_id: userId, position })),
    );
    if (error) throw error;
  }
  onCallCache.set(barnId, { at: Date.now(), value: clean });
  return clean;
}

function displayName(row: { first_name?: string | null; last_name?: string | null; email?: string | null } | null) {
  const name = `${row?.first_name ?? ""} ${row?.last_name ?? ""}`.trim();
  return name || "Stayblz member";
}

export type BarnWatchInvitePersonStatus = "none" | "invited" | "viewer" | "member";

export type BarnWatchSearchPerson = {
  id: string;
  displayName: string;
  username: null;
  handle: null;
  avatarUrl: string | null;
  avatar: string | null;
  status: BarnWatchInvitePersonStatus;
  canInvite: boolean;
  inOwnBarn: boolean;
  inOwnerBarn: boolean;
  rank: number;
};

export type BarnWatchInviteTargetBarn = {
  barnId: string;
  barnName: string;
  role: "owner" | "manager";
  status: BarnWatchInvitePersonStatus;
  canInvite: boolean;
  inviteId: string | null;
};

const SEARCH_LIMIT = 10;

function looksLikeExactEmail(value: string) {
  if (value.length < 3 || value.length > 254 || /\s/.test(value)) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  const domain = value.slice(at + 1);
  return domain.includes(".") && !domain.startsWith(".") && !domain.endsWith(".");
}

function looksLikeExactPhone(value: string) {
  if (!normalizePhoneE164(value)) return false;
  return /^[+]?[\d\s().-]+$/.test(value) && value.replace(/\D/g, "").length >= 8;
}

function likeTerm(value: string) {
  return `%${value.replace(/[%_]/g, "")}%`;
}

function nameMatches(row: { first_name?: string | null; last_name?: string | null }, query: string) {
  const hay = `${row.first_name ?? ""} ${row.last_name ?? ""}`.replace(/\s+/g, " ").trim().toLowerCase();
  const needle = query.toLowerCase();
  if (!hay) return false;
  if (hay.includes(needle)) return true;
  return needle.split(" ").every((part) => part && hay.includes(part));
}

export async function barnWatchBlockedBetween(viewerId: string, otherId: string) {
  if (!UUID.test(viewerId) || !UUID.test(otherId) || viewerId === otherId) return false;
  const [mine, theirs] = await Promise.all([
    supabase.from("chat_blocks").select("blocked_id").eq("user_id", viewerId).eq("blocked_id", otherId).maybeSingle(),
    supabase.from("chat_blocks").select("blocked_id").eq("user_id", otherId).eq("blocked_id", viewerId).maybeSingle(),
  ]);
  if (mine.error) throw mine.error;
  if (theirs.error) throw theirs.error;
  return Boolean(mine.data || theirs.data);
}

async function blockedIdsFor(viewerId: string) {
  const [mine, theirs] = await Promise.all([
    supabase.from("chat_blocks").select("blocked_id").eq("user_id", viewerId),
    supabase.from("chat_blocks").select("user_id").eq("blocked_id", viewerId),
  ]);
  if (mine.error) throw mine.error;
  if (theirs.error) throw theirs.error;
  return new Set<string>([
    ...(mine.data ?? []).map((row) => String(row.blocked_id)),
    ...(theirs.data ?? []).map((row) => String(row.user_id)),
  ]);
}

async function hiddenFromSearch(ids: string[]) {
  const hidden = new Set<string>();
  if (!ids.length) return hidden;
  const [chat, community] = await Promise.all([
    supabase.from("chat_profiles").select("user_id,discoverable").in("user_id", ids),
    supabase.from("community_profiles").select("user_id,listed").in("user_id", ids),
  ]);
  if (chat.error) throw chat.error;
  if (community.error) throw community.error;
  for (const row of chat.data ?? []) {
    if (row.discoverable === false) hidden.add(String(row.user_id));
  }
  for (const row of community.data ?? []) {
    if (row.listed === false) hidden.add(String(row.user_id));
  }
  return hidden;
}

async function barnInviteStatusMap(barnId: string) {
  const [{ data: memberships, error: memberError }, viewers, invites] = await Promise.all([
    supabase.from("stable_memberships").select("user_id,role").eq("stable_id", barnId),
    loadViewers(barnId),
    loadInvites(barnId),
  ]);
  if (memberError) throw memberError;
  const members = new Set((memberships ?? []).map((row) => String(row.user_id)));
  const viewerIds = new Set(viewers.map((row) => row.userId));
  const pending = new Map<string, string>();
  for (const invite of invites) {
    if (invite.invitedUserId && watchInviteStatus(invite) === "pending") pending.set(invite.invitedUserId, invite.id);
  }
  return { members, viewerIds, pending };
}

function statusForUser(
  userId: string,
  maps: { members: Set<string>; viewerIds: Set<string>; pending: Map<string, string> },
): { status: BarnWatchInvitePersonStatus; inviteId: string | null; canInvite: boolean } {
  if (maps.members.has(userId)) return { status: "member", inviteId: null, canInvite: false };
  if (maps.viewerIds.has(userId)) return { status: "viewer", inviteId: null, canInvite: false };
  const inviteId = maps.pending.get(userId) ?? null;
  if (inviteId) return { status: "invited", inviteId, canInvite: false };
  return { status: "none", inviteId: null, canInvite: true };
}

async function publicPeople(ids: string[]) {
  const avatars = ids.length ? await lookupAvatars(ids) : {};
  return ids.map((id) => {
    const version = avatars[id];
    const avatarUrl = version ? `/api/avatars/${id}/${version}` : null;
    return { id, avatarUrl };
  });
}

async function ownedBarnIds(ownerId: string) {
  const { data, error } = await supabase.from("stable_memberships").select("stable_id").eq("user_id", ownerId).eq("role", "owner");
  if (error) throw error;
  return [...new Set((data ?? []).map((row) => String(row.stable_id)).filter((id) => UUID.test(id)))];
}

async function addIds(target: Set<string>, rows: Array<{ user_id?: unknown; linked_user_id?: unknown; id?: unknown }> | null, key: "user_id" | "linked_user_id" | "id") {
  for (const row of rows ?? []) {
    const id = String(row[key] ?? "");
    if (UUID.test(id)) target.add(id);
  }
}

async function connectedUserIdsForOwner(ownerId: string) {
  const barnIds = await ownedBarnIds(ownerId);
  const ids = new Set<string>();
  if (!barnIds.length) return ids;
  const memberships = await supabase.from("stable_memberships").select("user_id").in("stable_id", barnIds);
  if (memberships.error) throw memberships.error;
  await addIds(ids, memberships.data, "user_id");

  if (await barnWatchAccessTablesReady()) {
    const viewers = await supabase.from("barn_watch_viewers").select("user_id").in("barn_id", barnIds);
    if (viewers.error) throw viewers.error;
    await addIds(ids, viewers.data, "user_id");
  } else {
    for (const barnId of barnIds) {
      for (const row of await loadViewers(barnId)) ids.add(row.userId);
    }
  }

  const clients = await supabase.from("billing_clients").select("linked_user_id,email,archived").in("stable_id", barnIds);
  if (clients.error) {
    if (!schemaMissing(clients.error)) throw clients.error;
    const fallback = await supabase.from("billing_clients").select("email,archived").in("stable_id", barnIds);
    if (fallback.error) {
      if (!schemaMissing(fallback.error)) throw fallback.error;
    } else {
      await addClientEmails(ids, fallback.data);
    }
  } else {
    const emails: string[] = [];
    for (const row of clients.data ?? []) {
      if (row.archived === true) continue;
      const linked = String(row.linked_user_id ?? "");
      if (UUID.test(linked)) ids.add(linked);
      const email = typeof row.email === "string" ? row.email.trim().toLowerCase() : "";
      if (email) emails.push(email);
    }
    await addAccountIdsForEmails(ids, emails);
  }
  ids.delete(ownerId);
  return ids;
}

async function addClientEmails(ids: Set<string>, rows: Array<{ email?: unknown; archived?: unknown }> | null) {
  const emails: string[] = [];
  for (const row of rows ?? []) {
    if (row.archived === true) continue;
    const email = typeof row.email === "string" ? row.email.trim().toLowerCase() : "";
    if (email) emails.push(email);
  }
  await addAccountIdsForEmails(ids, emails);
}

async function addAccountIdsForEmails(ids: Set<string>, emails: string[]) {
  const unique = [...new Set(emails)].slice(0, 200);
  if (!unique.length) return;
  const { data, error } = await supabase.from("accounts").select("id,email,status").eq("status", "active").in("email", unique);
  if (error) throw error;
  await addIds(ids, data, "id");
}

async function loadConnectedNameMatches(connected: Set<string>, query: string) {
  const ids = [...connected];
  if (!ids.length) return [];
  const rows: Array<{ id: string; first_name: string | null; last_name: string | null; status: string | null }> = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const { data, error } = await supabase
      .from("accounts")
      .select("id,first_name,last_name,status")
      .eq("status", "active")
      .in("id", chunk);
    if (error) throw error;
    rows.push(...(data ?? []));
  }
  return rows.filter((row) => nameMatches(row, query));
}

async function loadSearchCandidates(query: string) {
  if (looksLikeExactEmail(query)) {
    const { data, error } = await supabase
      .from("accounts")
      .select("id,first_name,last_name,email,status")
      .eq("status", "active")
      .eq("email", query.toLowerCase())
      .limit(1);
    if (error) throw error;
    return data ?? [];
  }
  const phone = looksLikeExactPhone(query) ? normalizePhoneE164(query) : null;
  if (phone) {
    const { data, error } = await supabase
      .from("accounts")
      .select("id,first_name,last_name,status")
      .eq("status", "active")
      .eq("phone_e164", phone)
      .limit(1);
    if (error) {
      if (schemaMissing(error)) return [];
      throw error;
    }
    return data ?? [];
  }
  const like = likeTerm(query);
  const { data, error } = await supabase
    .from("accounts")
    .select("id,first_name,last_name,status")
    .eq("status", "active")
    .or(`first_name.ilike.${like},last_name.ilike.${like}`)
    .limit(40);
  if (error) throw error;
  const rows = [...(data ?? [])];
  const tokens = query.split(" ").filter(Boolean);
  if (tokens.length > 1) {
    const first = likeTerm(tokens[0]);
    const last = likeTerm(tokens[tokens.length - 1]);
    const extra = await supabase
      .from("accounts")
      .select("id,first_name,last_name,status")
      .eq("status", "active")
      .or(`first_name.ilike.${first},last_name.ilike.${last}`)
      .limit(40);
    if (extra.error) throw extra.error;
    const seen = new Set(rows.map((row) => String(row.id)));
    for (const row of extra.data ?? []) {
      if (!seen.has(String(row.id))) rows.push(row);
    }
  }
  return rows.filter((row) => nameMatches(row, query));
}

export async function searchBarnWatchMembers(viewerId: string, query: string, barnId?: string) {
  const q = query.replace(/\s+/g, " ").trim().slice(0, 80);
  if (q.replace(/\\/g, "").length < 2) return [];
  const exactContact = looksLikeExactEmail(q) || looksLikeExactPhone(q);
  const lookup = exactContact && looksLikeExactEmail(q) ? q.toLowerCase() : q;
  const [candidates, blocked, connected] = await Promise.all([
    loadSearchCandidates(lookup),
    blockedIdsFor(viewerId),
    connectedUserIdsForOwner(viewerId),
  ]);
  const merged = [...candidates];
  if (!exactContact) {
    const seen = new Set(merged.map((row) => String(row.id)));
    for (const row of await loadConnectedNameMatches(connected, q)) {
      if (!seen.has(String(row.id))) {
        seen.add(String(row.id));
        merged.push(row);
      }
    }
  }
  const visible = merged.filter((row) => {
    const id = String(row.id);
    return id !== viewerId && !blocked.has(id);
  });
  const hidden = await hiddenFromSearch(visible.map((row) => String(row.id)));
  const ranked = visible
    .filter((row) => !hidden.has(String(row.id)))
    .sort((left, right) => Number(connected.has(String(right.id))) - Number(connected.has(String(left.id))));
  const rows = ranked.slice(0, exactContact ? 1 : SEARCH_LIMIT);
  const ids = rows.map((row) => String(row.id));
  const avatars = await publicPeople(ids);
  const avatarById = new Map(avatars.map((row) => [row.id, row.avatarUrl]));
  const maps = barnId ? await barnInviteStatusMap(barnId) : null;
  return rows.map((row) => {
    const id = String(row.id);
    const flags = maps ? statusForUser(id, maps) : { status: "none" as const, canInvite: true };
    const avatarUrl = avatarById.get(id) ?? null;
    const inOwnBarn = connected.has(id);
    return {
      id,
      displayName: displayName(row),
      username: null,
      handle: null,
      avatarUrl,
      avatar: avatarUrl,
      status: flags.status,
      canInvite: flags.canInvite,
      inOwnBarn,
      inOwnerBarn: inOwnBarn,
      rank: inOwnBarn ? 0 : 1,
    } satisfies BarnWatchSearchPerson;
  });
}

export async function barnWatchInviteAccount(userId: string) {
  if (!UUID.test(userId)) return null;
  const { data, error } = await supabase
    .from("accounts")
    .select("id,first_name,last_name,status,push_enabled")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!data || data.status !== "active") return null;
  return {
    id: String(data.id),
    displayName: displayName(data),
    pushEnabled: data.push_enabled === true,
  };
}

export async function barnWatchInviteTargets(viewer: { id: string }, targetUserId: string) {
  if (!UUID.test(targetUserId) || targetUserId === viewer.id) {
    return { user: null, barns: [] as BarnWatchInviteTargetBarn[] };
  }
  if (await barnWatchBlockedBetween(viewer.id, targetUserId)) {
    return { user: null, barns: [] as BarnWatchInviteTargetBarn[] };
  }
  const account = await barnWatchInviteAccount(targetUserId);
  if (!account) return { user: null, barns: [] as BarnWatchInviteTargetBarn[] };

  const { data: memberships, error } = await supabase
    .from("stable_memberships")
    .select("stable_id,role")
    .eq("user_id", viewer.id)
    .eq("role", "owner");
  if (error) throw error;
  const barns: BarnWatchInviteTargetBarn[] = [];
  for (const row of memberships ?? []) {
    const barnId = String(row.stable_id);
    const role = "owner" as const;
    const { data: stable } = await supabase.from("member_stables").select("name").eq("id", barnId).maybeSingle();
    const maps = await barnInviteStatusMap(barnId);
    const flags = statusForUser(targetUserId, maps);
    barns.push({
      barnId,
      barnName: typeof stable?.name === "string" && stable.name.trim() ? stable.name.trim() : "the barn",
      role,
      status: flags.status,
      canInvite: flags.canInvite,
      inviteId: flags.inviteId,
    });
  }
  if (!barns.length) return { user: null, barns };
  const avatars = await lookupAvatars([targetUserId]);
  const version = avatars[targetUserId];
  return {
    user: {
      id: account.id,
      displayName: account.displayName,
      username: null,
      handle: null,
      avatarUrl: version ? `/api/avatars/${account.id}/${version}` : null,
    },
    barns,
  };
}

export async function accountPublic(userId: string) {
  const { data } = await supabase.from("accounts").select("id,first_name,last_name,email,status").eq("id", userId).maybeSingle();
  if (!data) return { id: userId, displayName: "Stayblz member", email: null as string | null };
  return {
    id: userId,
    displayName: displayName(data),
    email: typeof data.email === "string" ? data.email : null,
  };
}
