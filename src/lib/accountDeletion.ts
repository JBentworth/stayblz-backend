/**
 * Signed-in account deletion. Off unless FEATURE_ACCOUNT_DELETION is exactly "on".
 * The accounts row stays closed and anonymized so shared barns, horses, messages,
 * and billing records keep their history.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { BillingError, rpc as billingRpc } from "./billing/errors";
import { communityStorage } from "./communityStorage";
import { identity } from "./identity";

export const DELETE_CONFIRM = "DELETE";
export const RECENT_SESSION_MS = 15 * 60_000;

export class AccountDeletionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type DeletionPreview = {
  confirmPhrase: typeof DELETE_CONFIRM;
  reauth: { password: true; recentSessionMinutes: 15 };
  subscriptions: { id: string; planId: string; status: string }[];
  sharedStables: { id: string; name: string; successorRole: string | null }[];
  horsesKeptForOthers: { id: string; name: string; reason: string }[];
  blockers: { code: string; message: string }[];
};

const recent = new Map<string, { at: number; body: Record<string, unknown> }>();
const IDEMPOTENCY_MS = 30 * 60_000;

export function rememberDeletion(key: string, body: Record<string, unknown>) {
  recent.set(key, { at: Date.now(), body });
  if (recent.size > 500) recent.delete(recent.keys().next().value!);
}

export function recalledDeletion(key: string | undefined) {
  if (!key) return null;
  const hit = recent.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > IDEMPOTENCY_MS) {
    recent.delete(key);
    return null;
  }
  return hit.body;
}

export function clearDeletionMemory() {
  recent.clear();
}

export function tokenIssuedAtMs(token: string | undefined): number | null {
  try {
    const claims = JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof claims?.iat === "number" ? claims.iat * 1000 : null;
  } catch {
    return null;
  }
}

export function sessionIsRecent(token: string | undefined, now = Date.now()) {
  const issued = tokenIssuedAtMs(token);
  return issued !== null && now - issued <= RECENT_SESSION_MS && issued <= now + 60_000;
}

async function rows<T>(query: PromiseLike<{ data: T[] | null; error: { message?: string; code?: string } | null }>) {
  const result = await query;
  if (result.error) {
    if (schemaMissing(result.error)) return [] as T[];
    throw new AccountDeletionError(503, "unavailable", "Account deletion is unavailable right now.");
  }
  return result.data ?? [];
}

const PREVIEW_BUDGET_MS = 6_000;

async function inChunks<T>(ids: string[], size: number, load: (chunk: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += size) out.push(...(await load(ids.slice(i, i + size))));
  return out;
}

async function previewAccountDeletionUncapped(userId: string): Promise<DeletionPreview> {
  const [subscriptions, owned, horses, pendingPay] = await Promise.all([
    rows<{ id: string; plan_id: string; status: string }>(
      supabase
        .from("billing_subscriptions")
        .select("id,plan_id,status")
        .eq("account_id", userId)
        .in("status", ["incomplete", "trialing", "active", "past_due"]),
    ),
    rows<{ id: string; name: string }>(supabase.from("member_stables").select("id,name").eq("owner_id", userId)),
    rows<{ id: string; name: string }>(supabase.from("owner_horses").select("id,name").eq("owner_id", userId)),
    rows<{ id: string }>(
      supabase
        .from("billing_payments")
        .select("id")
        .eq("account_id", userId)
        .in("status", ["pending", "processing"]),
    ),
  ]);

  const barnIds = owned.map((barn) => barn.id);
  const horseIds = horses.map((horse) => horse.id);
  const [memberships, coowners, care] = await Promise.all([
    barnIds.length
      ? inChunks(barnIds, 100, (chunk) =>
          rows<{ stable_id: string; user_id: string; role: string }>(
            supabase.from("stable_memberships").select("stable_id,user_id,role").in("stable_id", chunk),
          ),
        )
      : Promise.resolve([]),
    horseIds.length
      ? inChunks(horseIds, 100, (chunk) =>
          rows<{ horse_id: string; account_id: string }>(
            supabase.from("owner_horse_members").select("horse_id,account_id").in("horse_id", chunk).eq("status", "accepted"),
          ),
        )
      : Promise.resolve([]),
    horseIds.length
      ? inChunks(horseIds, 100, (chunk) =>
          rows<{ horse_id: string; id: string }>(
            supabase.from("care_providers").select("id,horse_id").in("horse_id", chunk).in("status", ["pending", "active"]),
          ),
        )
      : Promise.resolve([]),
  ]);

  const membersByBarn = new Map<string, { user_id: string; role: string }[]>();
  for (const row of memberships) {
    const list = membersByBarn.get(row.stable_id) ?? [];
    list.push(row);
    membersByBarn.set(row.stable_id, list);
  }
  const sharedStables: DeletionPreview["sharedStables"] = [];
  for (const barn of owned) {
    const others = (membersByBarn.get(barn.id) ?? []).filter((row) => row.user_id !== userId);
    if (!others.length) continue;
    const ranked = [...others].sort((a, b) => rankRole(a.role) - rankRole(b.role));
    sharedStables.push({
      id: barn.id,
      name: barn.name,
      successorRole: ranked[0]?.role ?? null,
    });
  }

  const coownersByHorse = new Map<string, string[]>();
  for (const row of coowners) {
    const list = coownersByHorse.get(row.horse_id) ?? [];
    list.push(row.account_id);
    coownersByHorse.set(row.horse_id, list);
  }
  const careHorses = new Set(care.map((row) => row.horse_id));
  const horsesKeptForOthers: DeletionPreview["horsesKeptForOthers"] = [];
  for (const horse of horses) {
    if ((coownersByHorse.get(horse.id) ?? []).some((accountId) => accountId !== userId)) {
      horsesKeptForOthers.push({ id: horse.id, name: horse.name, reason: "co_owner" });
    } else if (careHorses.has(horse.id)) {
      horsesKeptForOthers.push({ id: horse.id, name: horse.name, reason: "in_care" });
    }
  }

  const blockers: DeletionPreview["blockers"] = [];
  if (pendingPay.length) {
    blockers.push({
      code: "payment_in_progress",
      message: "A payment is still going through. Wait for it to finish, then delete the account.",
    });
  }

  return {
    confirmPhrase: DELETE_CONFIRM,
    reauth: { password: true, recentSessionMinutes: 15 },
    subscriptions: subscriptions.map((row) => ({ id: row.id, planId: row.plan_id, status: row.status })),
    sharedStables,
    horsesKeptForOthers,
    blockers,
  };
}

export async function previewAccountDeletion(userId: string): Promise<DeletionPreview> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      previewAccountDeletionUncapped(userId),
      new Promise<DeletionPreview>((_, reject) => {
        timer = setTimeout(() => {
          reject(new AccountDeletionError(503, "unavailable", "The deletion preview took too long. Nothing was deleted."));
        }, PREVIEW_BUDGET_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function rankRole(role: string) {
  return role === "owner" ? 0 : role === "manager" ? 1 : 2;
}

export async function verifyDeletionPassword(email: string, password: string) {
  const result = await identity.client().auth.signInWithPassword({ email, password });
  if (result.error || !result.data.user) {
    throw new AccountDeletionError(401, "reauth_failed", "Enter the current password for this account.");
  }
}

export async function cancelAccountSubscriptions(userId: string) {
  const live = await rows<{ id: string }>(
    supabase
      .from("billing_subscriptions")
      .select("id")
      .eq("account_id", userId)
      .in("status", ["incomplete", "trialing", "active", "past_due"]),
  );
  for (const sub of live) {
    try {
      await billingRpc(supabase, "billing_sub_cancel", {
        p_sub: sub.id,
        p_account: userId,
        p_now: true,
        p_actor: userId,
        p_reason: "requested",
      });
    } catch (error) {
      const code = error instanceof BillingError ? error.code : "";
      const message = String((error as { message?: string }).message ?? error);
      if (code === "payment_in_progress" || message.includes("payment_in_progress")) {
        throw new AccountDeletionError(
          409,
          "payment_in_progress",
          "A payment is still going through. Wait for it to finish, then delete the account.",
        );
      }
      if (code === "subscription_not_found" || message.includes("subscription_not_found")) continue;
      throw new AccountDeletionError(503, "unavailable", "The subscription could not be canceled. Try again shortly.");
    }
  }
  return live.length;
}

export async function closeOwnAccount(userId: string) {
  const avatar = await supabase.from("account_avatars").select("path").eq("account_id", userId).maybeSingle();
  const { data, error } = await supabase.rpc("close_own_account", { p_user: userId });
  if (error) {
    const message = String(error.message ?? "");
    if (schemaMissing(error) || /close_own_account/.test(message)) {
      throw new AccountDeletionError(503, "schema_pending", "Account deletion is not available yet.");
    }
    if (message.includes("deletion_blocked")) {
      throw new AccountDeletionError(
        409,
        "deletion_blocked",
        "A shared barn could not be handed to another member. Ask a remaining member to take ownership, then try again.",
      );
    }
    if (message.includes("not_allowed")) {
      throw new AccountDeletionError(403, "not_allowed", "This account cannot be deleted here.");
    }
    if (message.includes("unknown_account")) {
      throw new AccountDeletionError(404, "unknown_account", "That account was not found.");
    }
    if (message.includes("blocked_payout_in_progress")) {
      throw new AccountDeletionError(
        409,
        "payout_in_progress",
        "A barn payout is still in progress. Wait for it to finish, then delete the account.",
      );
    }
    throw new AccountDeletionError(503, "unavailable", "The account could not be deleted. Try again shortly.");
  }
  if (avatar.data?.path) await communityStorage.remove([avatar.data.path]).catch(() => undefined);
  return (data ?? { alreadyClosed: false, accountId: userId }) as Record<string, unknown>;
}

export async function revokeDeletedSignIn(userId: string, token: string | undefined) {
  if (token) await supabase.auth.admin.signOut(token, "global").catch(() => undefined);
  await supabase.auth.admin
    .updateUserById(userId, {
      email: `deleted+${userId}@invalid.stayblz`,
      ban_duration: "876000h",
      user_metadata: {},
    })
    .catch(() => undefined);
}
