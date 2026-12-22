import { supabase } from "./supabase";
import { AccountError, toApiRole, type PlatformRole } from "./accounts";

export const ACCOUNT_LIST_LIMIT = 200;
export const ACCOUNT_SEARCH_MAX = 120;

export type AdminAccountRow = {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  platform_role: PlatformRole;
  status: string;
  status_reason: string;
  created_at: string;
};

const ACCOUNT_COLUMNS =
  "id,email,first_name,last_name,platform_role,status,status_reason,created_at";

/** Escape `%`, `_`, and `\` so a typed search is a literal ILIKE match. */
export function escapeLike(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export function accountDisplayName(row: { first_name: string; last_name: string }) {
  return `${row.first_name} ${row.last_name}`.trim();
}

export function accountMatchesQuery(
  row: { first_name: string; last_name: string; email: string },
  query: string,
) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const first = row.first_name.toLowerCase();
  const last = row.last_name.toLowerCase();
  const full = `${first} ${last}`.trim();
  const email = row.email.toLowerCase();
  return first.includes(needle) || last.includes(needle) || full.includes(needle) || email.includes(needle);
}

/**
 * Who may suspend, restore, or delete a target.
 * Uses the actor's real platform role so "View as" cannot raise access, and a
 * superadmin acting as admin can still manage another admin.
 */
export function canManageAccount(
  actor: { id: string; role?: string; platformRole?: string },
  subject: { id: string; platform_role: string },
) {
  if (subject.id === actor.id) return false;
  if (subject.platform_role === "superadmin") return false;
  const realRole = actor.platformRole ?? actor.role;
  if (realRole !== "superadmin" && subject.platform_role === "admin") return false;
  return true;
}

function byNewest(a: AdminAccountRow, b: AdminAccountRow) {
  return a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0;
}

async function readAccounts(apply: (table: ReturnType<typeof supabase.from>) => PromiseLike<{ data: unknown; error: unknown }>) {
  const result = await apply(supabase.from("accounts"));
  if (result.error) throw new AccountError("unavailable");
  return (result.data as AdminAccountRow[] | null) ?? [];
}

/** Newest accounts, optionally filtered by a case-insensitive name or email search. */
export async function listAdminAccounts(query: string | undefined, limit = ACCOUNT_LIST_LIMIT) {
  const cap = Math.min(Math.max(limit, 1), ACCOUNT_LIST_LIMIT);
  const q = query?.trim() ?? "";
  if (!q) {
    return readAccounts((table) =>
      table.select(ACCOUNT_COLUMNS).order("created_at", { ascending: false }).limit(cap),
    );
  }
  const like = `%${escapeLike(q)}%`;
  const parts = q.split(/\s+/).filter(Boolean);
  const reads = [
    readAccounts((table) => table.select(ACCOUNT_COLUMNS).ilike("first_name", like).limit(cap)),
    readAccounts((table) => table.select(ACCOUNT_COLUMNS).ilike("last_name", like).limit(cap)),
    readAccounts((table) => table.select(ACCOUNT_COLUMNS).ilike("email", like).limit(cap)),
  ];
  if (parts.length >= 2) {
    const firstLike = `%${escapeLike(parts[0])}%`;
    const lastLike = `%${escapeLike(parts.slice(1).join(" "))}%`;
    reads.push(
      readAccounts((table) =>
        table.select(ACCOUNT_COLUMNS).ilike("first_name", firstLike).ilike("last_name", lastLike).limit(cap),
      ),
    );
  }
  const merged = new Map<string, AdminAccountRow>();
  for (const rows of await Promise.all(reads)) {
    for (const row of rows) {
      if (accountMatchesQuery(row, q)) merged.set(row.id, row);
    }
  }
  return [...merged.values()].sort(byNewest).slice(0, cap);
}

export function toAdminAccount(row: AdminAccountRow, mfaEnabled: boolean | null) {
  return {
    id: row.id,
    email: row.email,
    name: accountDisplayName(row),
    role: toApiRole(row.platform_role),
    status: row.status,
    statusReason: row.status_reason,
    createdAt: row.created_at,
    mfaEnabled,
  };
}

export async function loadAdminAccount(id: string) {
  const { data, error } = await supabase
    .from("accounts")
    .select("id,email,first_name,last_name,platform_role,status,status_reason,created_at")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new AccountError("unavailable");
  return (data as AdminAccountRow | null) ?? null;
}

async function removeWhere(table: string, column: string, id: string) {
  const { error } = await supabase.from(table).delete().eq(column, id);
  if (error) throw new AccountError("unavailable");
}

/**
 * Nulls or removes rows that would block deleting this account.
 * `auction_hip_suggestions.confirmed_by` is the accounts foreign key with no
 * ON DELETE action. Older workspace tables also reference auth.users that way.
 */
export async function clearAccountDeleteBlocks(id: string) {
  const suggestions = await supabase
    .from("auction_hip_suggestions")
    .update({ confirmed_by: null })
    .eq("confirmed_by", id);
  if (suggestions.error) throw new AccountError("unavailable");

  await removeWhere("member_messages", "sender_id", id);
  await removeWhere("member_posts", "author_id", id);
  await removeWhere("member_conversations", "created_by", id);
  await removeWhere("member_horses", "created_by", id);
  await removeWhere("stable_invitations", "invited_by", id);
  await removeWhere("stable_memberships", "user_id", id);
  await removeWhere("member_stables", "owner_id", id);
  await removeWhere("member_watchlist", "user_id", id);
  await removeWhere("racing_notes", "user_id", id);
  await removeWhere("racing_preferences", "user_id", id);
  await removeWhere("personal_messages", "sender_id", id);
  await removeWhere("personal_invitations", "invited_by", id);
  await removeWhere("personal_conversations", "created_by", id);
}

export async function prepareAccountDelete(actorId: string, subjectId: string) {
  const { data, error } = await supabase.rpc("admin_prepare_account_delete", {
    p_actor: actorId,
    p_subject: subjectId,
  });
  if (!error && data && typeof data === "object") return data as AdminAccountRow;
  const message = String((error as { message?: string } | null)?.message ?? "");
  if (message.includes("unknown_account")) throw new AccountError("unknown_account");
  if (message.includes("not_allowed")) throw new AccountError("not_allowed");
  // The checked function is missing until the migration is applied. Fall back to
  // the same cleanup through the service role so a delete can still finish.
  await clearAccountDeleteBlocks(subjectId);
}

export async function forgetDeletedAccountRow(id: string) {
  const leftover = await supabase.from("accounts").select("id").eq("id", id).maybeSingle();
  if (leftover.error) throw new AccountError("unavailable");
  if (!leftover.data) return;
  const forgotten = await supabase.rpc("admin_forget_deleted_account", { p_id: id });
  if (!forgotten.error && forgotten.data === true) return;
  const still = await supabase.from("accounts").select("id").eq("id", id).maybeSingle();
  if (still.data) throw new AccountError("unavailable");
}
