import { createHash } from "node:crypto";
import type { User as ProviderUser } from "@supabase/supabase-js";
import { clearAccountRows, forgetAccountRow, type AccountRow } from "./accounts";

/**
 * A short memory of "this sign-in was just checked" (docs/accounts-and-security.md → "Checked sign-ins").
 *
 * Every signed-in request used to ask the sign-in provider "is this token still good?" and then the database
 * "is this account still active, and with which role?". Both sit an ocean away from the API server, so each
 * request waited for two long trips before doing any work. Now the answer is kept for a few seconds:
 *
 * - `AUTH_CACHE_SECONDS` (default 30, at most 120, 0 = off and every request checks again; off in tests unless set).
 * - Never longer than the token itself lasts.
 * - Dropped at once when Stayblz itself changes the account or the session: log out (this device or everywhere),
 *   any change under /api/auth (profile, password, 2-step login, "View as", closing the account), and a
 *   suspension from the admin page. A change made straight in the database (SQL editor) applies within the
 *   cache time instead of on the very next request.
 * - The token is never stored, only a hash of it. One server process (pm2 `instances: 1`) holds it in memory.
 */
export interface CheckedSession {
  user: ProviderUser;
  account: AccountRow;
}
interface Entry extends CheckedSession {
  accountId: string;
  expires: number;
  staleUntil: number;
}

const STALE_GRACE_MS = 10 * 60_000;

const MAX_ENTRIES = 5000;
const entries = new Map<string, Entry>();
/** Checks under way, so a page that sends eight requests at once asks the provider once. */
const pending = new Map<string, Promise<CheckedSession>>();
/** Goes up whenever an account's entries are dropped: a check that started before the change is not kept. */
const generations = new Map<string, number>();
let globalGeneration = 0;

export function cacheSeconds(): number {
  const raw = process.env.AUTH_CACHE_SECONDS;
  if (raw === undefined || raw.trim() === "") return process.env.NODE_ENV === "test" ? 0 : 30;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(120, seconds) : 0;
}

const keyOf = (token: string) => createHash("sha256").update(token).digest("base64url");

/** When the token itself runs out (read only after the provider verified it). */
function tokenExpiry(token: string): number {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof claims?.exp === "number" ? claims.exp * 1000 : Infinity;
  } catch {
    return Infinity;
  }
}

function sweep(now: number) {
  for (const [key, entry] of entries) if (entry.staleUntil <= now) entries.delete(key);
  // Still full of live entries: let the oldest go.
  while (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
}

/**
 * The checked sign-in for this token: from memory while fresh, otherwise from `check` (which throws or
 * rejects for anything but a good, active session: failures are never remembered).
 */
export async function checkedSession(token: string, check: () => Promise<CheckedSession>): Promise<CheckedSession> {
  const seconds = cacheSeconds();
  if (!seconds) return check();
  const key = keyOf(token);
  const now = Date.now();
  const hit = entries.get(key);
  if (hit && hit.expires > now) return { user: hit.user, account: hit.account };
  const waiting = pending.get(key);
  if (waiting) return waiting;
  const startedAt = globalGeneration;
  const work = (async () => {
    const fresh = await check();
    const id = fresh.user.id;
    const expires = Math.min(Date.now() + seconds * 1000, tokenExpiry(token));
    const staleUntil = Math.min(Date.now() + STALE_GRACE_MS, tokenExpiry(token));
    // Only an active account is worth remembering, and only if nothing changed while we were asking.
    const changed = Math.max(generations.get(id) ?? 0, generations.get(`token:${key}`) ?? 0) > startedAt;
    if (fresh.account.status === "active" && staleUntil > Date.now() && !changed) {
      if (entries.size >= MAX_ENTRIES) sweep(Date.now());
      entries.set(key, { ...fresh, accountId: id, expires, staleUntil });
    }
    return fresh;
  })();
  pending.set(key, work);
  try {
    return await work;
  } finally {
    pending.delete(key);
  }
}

/** This account changed (profile, role, status, password, 2-step, signed out everywhere): check again next time. */
export function forgetAccount(accountId: string | null | undefined) {
  if (!accountId) return;
  forgetAccountRow(accountId);
  generations.set(accountId, ++globalGeneration);
  if (generations.size > MAX_ENTRIES * 2) generations.delete(generations.keys().next().value!);
  for (const [key, entry] of entries) if (entry.accountId === accountId) entries.delete(key);
}

/** This device signed out. */
export function forgetToken(token: string | undefined) {
  if (!token) return;
  const key = keyOf(token);
  entries.delete(key);
  // A check for this token that is still under way must not put it back.
  generations.set(`token:${key}`, ++globalGeneration);
  if (generations.size > MAX_ENTRIES * 2) generations.delete(generations.keys().next().value!);
}

/** Last verified session for this token, even after the short fresh window. */
export function peekStaleSession(token: string): CheckedSession | null {
  const hit = entries.get(keyOf(token));
  if (!hit || hit.staleUntil <= Date.now() || hit.account.status !== "active") return null;
  return { user: hit.user, account: hit.account };
}

/** Tests. */
export function clearSessionCache() {
  entries.clear();
  pending.clear();
  generations.clear();
  clearAccountRows();
}
export const sessionCacheSize = () => entries.size;
