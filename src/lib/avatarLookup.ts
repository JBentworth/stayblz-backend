/**
 * Profile-picture lookup for GET /api/avatars/lookup.
 *
 * Each account id is remembered on its own, so overlapping pages share hits. Concurrent
 * lookups of the same missing ids share one pair of indexed reads. A slow or failed read
 * answers from whatever is already cached (or an empty map) instead of stalling or 503.
 * Tests skip the memory unless FRESH_CACHE=on, matching the other short read caches.
 */
import { supabase } from "./supabase";
import { withDatabaseDeadline } from "./dbGate";

const LOOKUP_TTL_MS = 15_000;
const LOOKUP_STALE_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 700;
const LOOKUP_MAX = 2_000;

type Slot = { at: number; version: string | null };

const slots = new Map<string, Slot>();
const inflight = new Map<string, Promise<Map<string, string | null>>>();

function cacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
}

function timeoutMs() {
  const raw = Number(process.env.AVATAR_LOOKUP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.min(5_000, raw) : LOOKUP_TIMEOUT_MS;
}

function versionOf(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

function evict() {
  while (slots.size > LOOKUP_MAX) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    slots.delete(oldest);
  }
}

function readSlot(id: string, maxAge: number): Slot | null {
  if (!cacheOn()) return null;
  const hit = slots.get(id);
  if (!hit) return null;
  if (Date.now() - hit.at > maxAge) return null;
  return hit;
}

function remember(id: string, version: string | null) {
  if (!cacheOn()) return;
  slots.delete(id);
  slots.set(id, { at: Date.now(), version });
  evict();
}

function fromMemory(ids: string[], maxAge: number, loaded?: Map<string, string | null>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of ids) {
    const fresh = loaded?.get(id);
    if (fresh) {
      out[id] = fresh;
      continue;
    }
    if (loaded?.has(id)) continue;
    const hit = readSlot(id, maxAge);
    if (hit?.version) out[id] = hit.version;
  }
  return out;
}

function missingIds(ids: string[]): string[] {
  if (!cacheOn()) return ids;
  return ids.filter((id) => !readSlot(id, LOOKUP_TTL_MS));
}

async function loadMissing(ids: string[]): Promise<Map<string, string | null>> {
  const [avatars, accounts] = await Promise.all([
    supabase.from("account_avatars").select("account_id,path").in("account_id", ids),
    supabase.from("accounts").select("id,status").in("id", ids),
  ]);
  if (avatars.error || accounts.error) throw avatars.error ?? accounts.error;
  const active = new Set(
    (accounts.data ?? [])
      .filter((row: { status?: string }) => row.status === "active")
      .map((row: { id: string }) => row.id),
  );
  const found = new Map<string, string>();
  for (const row of avatars.data ?? []) {
    if (active.has(row.account_id)) found.set(row.account_id, versionOf(row.path));
  }
  const loaded = new Map<string, string | null>();
  for (const id of ids) {
    const version = found.get(id) ?? null;
    remember(id, version);
    loaded.set(id, version);
  }
  return loaded;
}

async function fill(ids: string[]): Promise<Map<string, string | null>> {
  const waiting: Promise<Map<string, string | null>>[] = [];
  const need: string[] = [];
  for (const id of ids) {
    const running = inflight.get(id);
    if (running) waiting.push(running);
    else need.push(id);
  }
  if (need.length) {
    const work = loadMissing(need).finally(() => {
      for (const id of need) if (inflight.get(id) === work) inflight.delete(id);
    });
    for (const id of need) inflight.set(id, work);
    waiting.push(work);
  }
  const parts = await Promise.all(waiting);
  const loaded = new Map<string, string | null>();
  for (const part of parts) for (const [id, version] of part) loaded.set(id, version);
  return loaded;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error("avatar_lookup_timeout"), { name: "TimeoutError" })), ms);
    if (typeof timer.unref === "function") timer.unref();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Versions for these account ids. Never throws: a slow read returns the cached or empty map. */
export async function lookupAvatars(ids: string[]): Promise<Record<string, string>> {
  if (!ids.length) return {};
  const missing = missingIds(ids);
  if (!missing.length) return fromMemory(ids, LOOKUP_TTL_MS);
  try {
    const loaded = await withTimeout(withDatabaseDeadline(timeoutMs(), () => fill(missing)), timeoutMs());
    return fromMemory(ids, LOOKUP_STALE_MS, loaded);
  } catch {
    return fromMemory(ids, LOOKUP_STALE_MS);
  }
}

export function dropAvatarLookupCache() {
  slots.clear();
  inflight.clear();
}

export function avatarLookupCacheSize() {
  return slots.size;
}
