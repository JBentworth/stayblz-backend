import { supabase } from "./supabase";
import { bumpPeople } from "./chatLive";
import { deliver, pushConfig, type Target } from "./push";
import { isUuid } from "../middleware/stable";
import { schemaMissing, warnOnce } from "./schemaGap";
import { isRealPersonName } from "./realPersonName";
import { hourInZone, safeZone } from "./alertRules";
import { APP_ZONE } from "./appTime";
import { newMemberNotificationsOn } from "./features";

/**
 * Community "someone just joined" alerts. Reuses the sign-up hook in memberJoined().
 * FEATURE_NEW_MEMBER_NOTIFICATIONS must be exactly "on". Joins wait about 10 minutes so
 * several become one alert. Each member gets at most one of these per hour. Push stays
 * quiet from 9 PM to 7 AM in the member's time zone (Mountain Time if unknown).
 */

const KIND = "new_member_join";
const LIST_LINK = "/community/new-members";
const HIDDEN_MEMBER_WORDS = /\b(admin|test|user)\b/i;
const RECENT_MS = 14 * 24 * 60 * 60_000;
const QUIET_START = 21;
const QUIET_END = 7;

type AccountRow = {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
  status?: string | null;
  created_at?: string | null;
};

type BatchRow = {
  id: string;
  status: string;
  closes_at: string;
  cursor_id: string | null;
};

type JoinRow = { account_id: string; display_name: string; queued_at: string };

let schemaGone = false;
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export function batchDelayMs() {
  const raw = Number(process.env.NEW_MEMBER_BATCH_MS ?? 10 * 60_000);
  return Number.isFinite(raw) && raw >= 0 && raw <= 60 * 60_000 ? raw : 10 * 60_000;
}

export function hourCapMs() {
  const raw = Number(process.env.NEW_MEMBER_HOUR_MS ?? 60 * 60_000);
  return Number.isFinite(raw) && raw >= 0 && raw <= 24 * 60 * 60_000 ? raw : 60 * 60_000;
}

export function fanoutChunk() {
  const raw = Number(process.env.NEW_MEMBER_FANOUT_CHUNK ?? 100);
  return Number.isInteger(raw) && raw >= 1 && raw <= 500 ? raw : 100;
}

export function displayNameOf(row: { first_name?: string | null; last_name?: string | null }) {
  return `${row.first_name ?? ""} ${row.last_name ?? ""}`.replace(/\s+/g, " ").trim();
}

export function isTestAccountName(name: string) {
  return HIDDEN_MEMBER_WORDS.test(name) || !isRealPersonName(name);
}

export function inNewMemberQuietHours(now: number, timeZone: string | null | undefined) {
  const hour = hourInZone(now, safeZone(timeZone || APP_ZONE));
  return hour >= QUIET_START || hour < QUIET_END;
}

function noteMissing(error: { code?: string; message?: string } | null | undefined) {
  if (!schemaMissing(error)) return false;
  schemaGone = true;
  warnOnce("new-member-notifications", "[new-members] skipped (migration 202701080003 not applied)");
  return true;
}

async function writeHealth(patch: {
  last_success_at?: string;
  last_error?: string | null;
  last_error_at?: string | null;
  last_batch_id?: string | null;
  pending_joins?: number;
}) {
  const { error } = await supabase.from("new_member_fanout_health").upsert(
    { id: true, ...patch, updated_at: new Date().toISOString() },
    { onConflict: "id" },
  );
  if (error) noteMissing(error);
}

async function pendingJoinCount() {
  const { data, error } = await supabase.from("new_member_batch_members").select("account_id").limit(1000);
  if (error) {
    noteMissing(error);
    return 0;
  }
  return (data ?? []).length;
}

async function loadPrivateIds(ids: string[]) {
  if (!ids.length) return new Set<string>();
  const { data, error } = await supabase.from("chat_profiles").select("user_id,discoverable").in("user_id", ids);
  if (error) return new Set<string>();
  return new Set((data ?? []).filter((row: { discoverable?: boolean }) => row.discoverable === false).map((row: { user_id: string }) => row.user_id));
}

async function blockedEitherWay(a: string, b: string) {
  const { data, error } = await supabase.rpc("chat_blocked_between", { a, b });
  if (!error) return data === true;
  const [mine, theirs] = await Promise.all([
    supabase.from("chat_blocks").select("blocked_id").eq("user_id", a).eq("blocked_id", b).maybeSingle(),
    supabase.from("chat_blocks").select("blocked_id").eq("user_id", b).eq("blocked_id", a).maybeSingle(),
  ]);
  return !!(mine.data || theirs.data);
}

async function blockedIdsFor(viewer: string) {
  const [mine, theirs] = await Promise.all([
    supabase.from("chat_blocks").select("blocked_id").eq("user_id", viewer),
    supabase.from("chat_blocks").select("user_id").eq("blocked_id", viewer),
  ]);
  return new Set<string>([
    ...((mine.data ?? []) as { blocked_id: string }[]).map((row) => row.blocked_id),
    ...((theirs.data ?? []) as { user_id: string }[]).map((row) => row.user_id),
  ]);
}

function eligibleAccount(row: AccountRow | null, now: number) {
  if (!row || row.status !== "active") return false;
  const name = displayNameOf(row);
  if (!name || isTestAccountName(name)) return false;
  const created = Date.parse(String(row.created_at ?? ""));
  if (!Number.isFinite(created) || now - created > RECENT_MS) return false;
  return true;
}

async function openBatch(now: number) {
  const { data, error } = await supabase
    .from("new_member_batches")
    .select("id,status,closes_at,cursor_id")
    .eq("status", "open")
    .order("opens_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (data && Date.parse(data.closes_at) > now) return data as BatchRow;
  if (data) {
    await supabase.from("new_member_batches").update({ status: "ready" }).eq("id", data.id).eq("status", "open");
  }
  const closes = new Date(now + batchDelayMs()).toISOString();
  const inserted = await supabase
    .from("new_member_batches")
    .insert({ status: "open", opens_at: new Date(now).toISOString(), closes_at: closes })
    .select("id,status,closes_at,cursor_id")
    .maybeSingle();
  if (inserted.error) throw inserted.error;
  return inserted.data as BatchRow;
}

/** Queue a finished sign-up once the account has a display name. Never throws. */
export async function queueNewMemberJoin(accountId: string, now = Date.now()) {
  if (!newMemberNotificationsOn() || !isUuid(accountId) || schemaGone) return false;
  try {
    const { data, error } = await supabase
      .from("accounts")
      .select("id,first_name,last_name,status,created_at")
      .eq("id", accountId)
      .maybeSingle();
    if (error) {
      if (noteMissing(error)) return false;
      throw error;
    }
    if (!eligibleAccount(data as AccountRow, now)) return false;
    const privateIds = await loadPrivateIds([accountId]);
    if (privateIds.has(accountId)) return false;
    const already = await supabase.from("new_member_batch_members").select("account_id").eq("account_id", accountId).maybeSingle();
    if (already.error) {
      if (noteMissing(already.error)) return false;
      throw already.error;
    }
    if (already.data) return false;
    const batch = await openBatch(now);
    const name = displayNameOf(data as AccountRow).slice(0, 120);
    const saved = await supabase.from("new_member_batch_members").insert({
      account_id: accountId,
      batch_id: batch.id,
      display_name: name,
      queued_at: new Date(now).toISOString(),
    });
    if (saved.error && saved.error.code !== "23505") {
      if (noteMissing(saved.error)) return false;
      throw saved.error;
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "queue failed";
    console.error("[new-members] could not queue a join:", message);
    return false;
  }
}

function copyFor(joins: JoinRow[]) {
  if (joins.length === 1) {
    const name = joins[0]!.display_name;
    return {
      title: "New member",
      body: `${name} just joined Stayblz`,
      link: `/community/people/${joins[0]!.account_id}`,
      actor: joins[0]!.account_id,
    };
  }
  return {
    title: "New members",
    body: `${joins.length} new members joined Stayblz`,
    link: LIST_LINK,
    actor: null as string | null,
  };
}

async function recipientPage(after: string | null, limit: number) {
  let query = supabase
    .from("accounts")
    .select("id,first_name,last_name,status")
    .eq("status", "active")
    .order("id")
    .limit(limit);
  if (after) query = query.gt("id", after);
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []) as AccountRow[];
}

async function lastSentAt(userId: string) {
  const { data, error } = await supabase.from("new_member_recipient_sends").select("last_sent_at").eq("user_id", userId).maybeSingle();
  if (error) throw error;
  return data?.last_sent_at ? Date.parse(data.last_sent_at) : 0;
}

async function markSent(userId: string, now: number) {
  const { error } = await supabase.from("new_member_recipient_sends").upsert(
    { user_id: userId, last_sent_at: new Date(now).toISOString() },
    { onConflict: "user_id" },
  );
  if (error) throw error;
}

async function timeZoneOf(userId: string) {
  const { data } = await supabase.from("alert_prefs").select("timezone").eq("user_id", userId).maybeSingle();
  return safeZone(data?.timezone ?? APP_ZONE);
}

async function pushAlerts(
  alerts: { id: string; userId: string; title: string | null; body: string; link: string | null }[],
  targets: (Target & { alertId?: string; userId?: string })[],
  now: number,
) {
  if (!alerts.length || !targets.length || !pushConfig()) return 0;
  const byId = new Map(alerts.map((alert) => [alert.id, alert]));
  const zones = new Map<string, string>();
  const allowed: (Target & { alertId?: string })[] = [];
  for (const target of targets) {
    const userId = target.userId;
    if (!userId || !target.alertId || !byId.has(target.alertId)) continue;
    if (!zones.has(userId)) zones.set(userId, await timeZoneOf(userId));
    if (inNewMemberQuietHours(now, zones.get(userId))) continue;
    allowed.push(target);
  }
  if (!allowed.length) return 0;
  const devices = new Map<string, Target & { alertId?: string }>();
  for (const target of allowed) devices.set(target.endpoint, target);
  return deliver([...devices.values()], (target) => {
    const alert = byId.get((target as Target & { alertId: string }).alertId)!;
    return {
      kind: "alert",
      alert: KIND,
      alertId: alert.id,
      tag: `${KIND}-${alert.id}`,
      url: alert.link ?? LIST_LINK,
      title: alert.title ?? "New members",
      body: alert.body,
    };
  });
}

async function visibleJoinsFor(viewer: AccountRow, joins: JoinRow[], blocked: Set<string>, privateIds: Set<string>) {
  const name = displayNameOf(viewer);
  if (!name || isTestAccountName(name) || privateIds.has(viewer.id)) return [];
  const visible: JoinRow[] = [];
  for (const join of joins) {
    if (join.account_id === viewer.id) continue;
    if (blocked.has(join.account_id) || privateIds.has(join.account_id)) continue;
    visible.push(join);
  }
  return visible;
}

async function notifyChunk(viewers: AccountRow[], joins: JoinRow[], batchId: string, now: number) {
  const ids = viewers.map((row) => row.id);
  const privateIds = await loadPrivateIds([...ids, ...joins.map((join) => join.account_id)]);
  let saved = 0;
  for (const viewer of viewers) {
    const blocked = await blockedIdsFor(viewer.id);
    const visible = await visibleJoinsFor(viewer, joins, blocked, privateIds);
    if (!visible.length) continue;
    const sentAt = await lastSentAt(viewer.id);
    if (sentAt && now - sentAt < hourCapMs()) {
      await supabase.from("new_member_deferred").upsert(
        { user_id: viewer.id, batch_id: batchId, send_after: new Date(sentAt + hourCapMs()).toISOString() },
        { onConflict: "user_id,batch_id" },
      );
      continue;
    }
    const copy = copyFor(visible);
    const { data, error } = await supabase.rpc("notify_people", {
      p_kind: KIND,
      p_users: [viewer.id],
      p_actor: copy.actor,
      p_title: copy.title,
      p_body: copy.body,
      p_link: copy.link,
      p_ref: `new-member-join:${batchId}`,
    });
    if (error) throw error;
    const alerts = Array.isArray(data?.alerts) ? data.alerts : [];
    if (!alerts.length) continue;
    bumpPeople(alerts.map((alert: { userId: string }) => alert.userId));
    await pushAlerts(alerts, Array.isArray(data?.targets) ? data.targets : [], now);
    await markSent(viewer.id, now);
    await supabase.from("new_member_deferred").delete().eq("user_id", viewer.id).eq("batch_id", batchId);
    saved += alerts.length;
  }
  return saved;
}

async function fanoutBatch(batch: BatchRow, now: number) {
  const members = await supabase
    .from("new_member_batch_members")
    .select("account_id,display_name,queued_at")
    .eq("batch_id", batch.id)
    .order("queued_at");
  if (members.error) throw members.error;
  const joins = ((members.data ?? []) as JoinRow[]).filter((join) => join.display_name);
  if (!joins.length) {
    await supabase.from("new_member_batches").update({ status: "done", finished_at: new Date(now).toISOString() }).eq("id", batch.id);
    return 0;
  }
  await supabase.from("new_member_batches").update({ status: "fanning" }).eq("id", batch.id);
  const chunk = fanoutChunk();
  let cursor = batch.cursor_id;
  let saved = 0;
  for (;;) {
    const page = await recipientPage(cursor, chunk);
    if (!page.length) break;
    saved += await notifyChunk(page, joins, batch.id, now);
    cursor = page[page.length - 1]!.id;
    await supabase.from("new_member_batches").update({ cursor_id: cursor }).eq("id", batch.id);
    if (page.length < chunk) break;
  }
  const deferred = await supabase.from("new_member_deferred").select("user_id").eq("batch_id", batch.id).limit(1);
  if (deferred.error) throw deferred.error;
  const next = (deferred.data ?? []).length ? "deferred" : "done";
  await supabase
    .from("new_member_batches")
    .update({ status: next, finished_at: next === "done" ? new Date(now).toISOString() : null, last_error: null })
    .eq("id", batch.id);
  return saved;
}

async function flushDeferred(now: number) {
  const due = await supabase
    .from("new_member_deferred")
    .select("user_id,batch_id,send_after")
    .lte("send_after", new Date(now).toISOString())
    .limit(fanoutChunk());
  if (due.error) throw due.error;
  let saved = 0;
  const byBatch = new Map<string, string[]>();
  for (const row of due.data ?? []) {
    const list = byBatch.get(row.batch_id) ?? [];
    list.push(row.user_id);
    byBatch.set(row.batch_id, list);
  }
  for (const [batchId, userIds] of byBatch) {
    const members = await supabase
      .from("new_member_batch_members")
      .select("account_id,display_name,queued_at")
      .eq("batch_id", batchId);
    if (members.error) throw members.error;
    const joins = (members.data ?? []) as JoinRow[];
    const accounts = await supabase.from("accounts").select("id,first_name,last_name,status").in("id", userIds).eq("status", "active");
    if (accounts.error) throw accounts.error;
    saved += await notifyChunk((accounts.data ?? []) as AccountRow[], joins, batchId, now);
    const left = await supabase.from("new_member_deferred").select("user_id").eq("batch_id", batchId).limit(1);
    if (!(left.data ?? []).length) {
      await supabase
        .from("new_member_batches")
        .update({ status: "done", finished_at: new Date(now).toISOString() })
        .eq("id", batchId)
        .eq("status", "deferred");
    }
  }
  return saved;
}

/** Close ready batches and fan out in chunks. Safe to call from tests. */
export async function runNewMemberFanout(now = Date.now()) {
  if (!newMemberNotificationsOn() || schemaGone) return { saved: 0, batches: 0 };
  if (running) return { saved: 0, batches: 0 };
  running = true;
  let saved = 0;
  let batches = 0;
  try {
    const open = await supabase.from("new_member_batches").select("id,closes_at").eq("status", "open");
    if (open.error) {
      if (noteMissing(open.error)) return { saved: 0, batches: 0 };
      throw open.error;
    }
    for (const row of open.data ?? []) {
      if (Date.parse(row.closes_at) <= now) {
        await supabase.from("new_member_batches").update({ status: "ready" }).eq("id", row.id).eq("status", "open");
      }
    }
    const ready = await supabase
      .from("new_member_batches")
      .select("id,status,closes_at,cursor_id")
      .in("status", ["ready", "fanning"])
      .order("closes_at")
      .limit(10);
    if (ready.error) throw ready.error;
    for (const batch of (ready.data ?? []) as BatchRow[]) {
      saved += await fanoutBatch(batch, now);
      batches += 1;
    }
    saved += await flushDeferred(now);
    await writeHealth({
      last_success_at: new Date(now).toISOString(),
      last_error: null,
      last_error_at: null,
      pending_joins: await pendingJoinCount(),
    });
    if (saved) console.log(`[new-members] fan-out saved ${saved} alerts`);
    return { saved, batches };
  } catch (error) {
    const message = error instanceof Error ? error.message : "fan-out failed";
    console.error("[new-members] fan-out failed:", message);
    await writeHealth({
      last_error: message.slice(0, 300),
      last_error_at: new Date().toISOString(),
      pending_joins: await pendingJoinCount().catch(() => 0),
    });
    const failed = await supabase.from("new_member_batches").update({ status: "failed", last_error: message.slice(0, 300) }).eq("status", "fanning");
    if (failed.error) noteMissing(failed.error);
    return { saved, batches };
  } finally {
    running = false;
  }
}

export async function newMemberFanoutHealth() {
  const enabled = newMemberNotificationsOn();
  if (!enabled) return { ok: true, enabled: false, schema: "skipped" as const };
  const { data, error } = await supabase.from("new_member_fanout_health").select("*").eq("id", true).maybeSingle();
  if (error) {
    if (schemaMissing(error) || schemaGone) {
      return { ok: false, enabled: true, schema: "pending" as const, error: "schema_pending" };
    }
    return { ok: false, enabled: true, schema: "error" as const, error: "health_unavailable" };
  }
  const failed = await supabase.from("new_member_batches").select("id").eq("status", "failed").limit(100);
  const pending = await supabase.from("new_member_batches").select("id").in("status", ["open", "ready", "fanning", "deferred"]).limit(100);
  const failedBatches = (failed.data ?? []).length;
  const ok = !data?.last_error && !failedBatches;
  return {
    ok,
    enabled: true,
    schema: "ready" as const,
    lastSuccessAt: data?.last_success_at ?? null,
    lastError: data?.last_error ?? null,
    lastErrorAt: data?.last_error_at ?? null,
    pendingBatches: (pending.data ?? []).length,
    failedBatches,
    pendingJoins: data?.pending_joins ?? 0,
  };
}

export async function listRecentNewMembers(viewerId: string, now = Date.now()) {
  const since = new Date(now - RECENT_MS).toISOString();
  const { data, error } = await supabase
    .from("accounts")
    .select("id,first_name,last_name,status,created_at")
    .eq("status", "active")
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(80);
  if (error) throw error;
  const rows = (data ?? []) as AccountRow[];
  const ids = rows.map((row) => row.id);
  const privateIds = await loadPrivateIds([...ids, viewerId]);
  const blocked = await blockedIdsFor(viewerId);
  const follows = ids.length
    ? await supabase.from("community_follows").select("followee_id").eq("follower_id", viewerId).in("followee_id", ids)
    : { data: [], error: null };
  const followers = ids.length
    ? await supabase.from("community_follows").select("follower_id").eq("followee_id", viewerId).in("follower_id", ids)
    : { data: [], error: null };
  if (follows.error || followers.error) throw follows.error ?? followers.error;
  const following = new Set(((follows.data ?? []) as { followee_id: string }[]).map((row) => row.followee_id));
  const followsYou = new Set(((followers.data ?? []) as { follower_id: string }[]).map((row) => row.follower_id));
  const members = [];
  for (const row of rows) {
    if (row.id === viewerId) continue;
    const name = displayNameOf(row);
    if (!name || isTestAccountName(name) || privateIds.has(row.id) || blocked.has(row.id)) continue;
    const { data: status } = await supabase.rpc("chat_friend_status", { p_user: viewerId, p_other: row.id });
    const connectStatus = typeof status === "string" ? status : "none";
    const isFollowing = following.has(row.id);
    members.push({
      id: row.id,
      name,
      joinedAt: row.created_at ?? null,
      connect: {
        status: connectStatus,
        canConnect: connectStatus === "none" || connectStatus === "incoming",
      },
      follow: {
        isFollowing,
        followsYou: followsYou.has(row.id),
        canFollow: !isFollowing,
      },
      actions: [
        { type: "connect", method: "POST", path: `/api/messages/people/friends/${row.id}/request` },
        { type: "follow", method: "POST", path: `/api/community/people/${row.id}/follow` },
      ],
    });
    if (members.length >= 50) break;
  }
  return { members };
}

export function startNewMemberFanout() {
  if (timer || !newMemberNotificationsOn() || process.env.NODE_ENV === "test") return false;
  const tick = () => void runNewMemberFanout().catch((error) => {
    console.error("[new-members] fan-out failed:", error instanceof Error ? error.message : "unknown");
  });
  timer = setInterval(tick, 30_000);
  timer.unref();
  setTimeout(tick, 15_000).unref();
  return true;
}

export { blockedEitherWay };
