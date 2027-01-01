/**
 * Pregnancy duplicate guard, live-row filters, and delete permission.
 * Soft delete stays behind FEATURE_PREGNANCY_DELETE. The duplicate guard does not.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { isUuid } from "../middleware/stable";

const ACTIVE = ["in_foal", "foal_watch"] as const;
const IDEMPOTENCY_TTL_MS = 30 * 60_000;
const IDEMPOTENCY_MAX = 500;

type QueryLike = {
  is: (column: string, value: null) => QueryLike;
};

type PregnancyRow = Record<string, unknown>;

let deletedAtKnown: boolean | null = null;

const idempotency = new Map<string, { at: number; pregnancy: PregnancyRow }>();
const mareLocks = new Map<string, Promise<void>>();

export function pregnancyDeleteOn() {
  return (process.env.FEATURE_PREGNANCY_DELETE ?? "").trim() === "on";
}

export function pregnancyCheckedOpenOn() {
  return (process.env.FEATURE_PREGNANCY_CHECKED_OPEN ?? "").trim() === "on";
}

/** Close the mare's active pregnancy as checked open. The row stays in history. */
export async function closePregnancyAsOpen(stableId: string, horseId: string) {
  const active = await loadOneActivePregnancy(stableId, horseId);
  if (active.error) return { pregnancy: null as PregnancyRow | null, error: active.error };
  if (!active.data?.id) return { pregnancy: null as PregnancyRow | null, error: null };
  const now = new Date().toISOString();
  const updated = await withDeletedAtFallback((live) => {
    let query = supabase
      .from("repro_pregnancies")
      .update({ status: "open", updated_at: now })
      .eq("id", active.data!.id)
      .eq("stable_id", stableId)
      .in("status", [...ACTIVE]);
    if (live) query = livePregnancies(query);
    return query.select("*").maybeSingle();
  });
  if (updated.error) return { pregnancy: null as PregnancyRow | null, error: updated.error };
  await supabase
    .from("repro_mares")
    .update({ reproductive_status: "open", updated_at: now })
    .eq("stable_id", stableId)
    .eq("member_horse_id", horseId);
  await supabase
    .from("repro_reminders")
    .update({ status: "dismissed", updated_at: now })
    .eq("stable_id", stableId)
    .eq("pregnancy_id", active.data.id)
    .eq("status", "pending");
  await supabase
    .from("repro_reminders")
    .update({ status: "dismissed", updated_at: now })
    .eq("stable_id", stableId)
    .eq("member_horse_id", horseId)
    .eq("status", "pending")
    .in("reminder_type", ["preg_check_14", "preg_check_25", "preg_check_45", "foal_watch"]);
  return { pregnancy: (updated.data as PregnancyRow | null) ?? active.data, error: null };
}

export function normalizeStallionName(value: unknown) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function deletedAtMissing(error: { code?: string; message?: string } | null | undefined) {
  if (!error || !schemaMissing(error)) return false;
  const message = String(error.message ?? "");
  return /deleted_at/i.test(message);
}

export function pregnancyCompleteness(row: PregnancyRow) {
  let score = 0;
  if (String(row.notes ?? "").trim()) score += 4;
  if (String(row.stallion_name ?? "").trim()) score += 2;
  if (row.cycle_id) score += 1;
  if (row.stallion_id) score += 1;
  return score;
}

/** Prefer the more complete row, then the newest update. Never throws on duplicates. */
export function pickActivePregnancy(rows: PregnancyRow[]) {
  if (!rows.length) return null;
  return [...rows].sort((a, b) => {
    const complete = pregnancyCompleteness(b) - pregnancyCompleteness(a);
    if (complete) return complete;
    const updated = String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""));
    if (updated) return updated;
    return String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
  })[0];
}

export async function loadOneActivePregnancy(stableId: string, horseId: string, select = "*") {
  const result = await withDeletedAtFallback((live) => {
    let query = supabase
      .from("repro_pregnancies")
      .select(select)
      .eq("stable_id", stableId)
      .eq("carrying_horse_id", horseId)
      .in("status", [...ACTIVE])
      .order("updated_at", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(20);
    if (live) query = livePregnancies(query);
    return query;
  });
  if (result.error) return { data: null as PregnancyRow | null, error: result.error };
  return { data: pickActivePregnancy(((result.data ?? []) as unknown) as PregnancyRow[]), error: null };
}

export async function loadOneFoaledPregnancy(stableId: string, horseId: string) {
  const result = await withDeletedAtFallback((live) => {
    let query = supabase
      .from("repro_pregnancies")
      .select("*")
      .eq("stable_id", stableId)
      .eq("carrying_horse_id", horseId)
      .eq("status", "foaled")
      .order("updated_at", { ascending: false })
      .limit(1);
    if (live) query = livePregnancies(query);
    return query.maybeSingle();
  });
  return result;
}

export function livePregnancies<T extends QueryLike>(query: T): T {
  if (deletedAtKnown === false) return query;
  return query.is("deleted_at", null) as T;
}

export async function withDeletedAtFallback<T>(
  run: (live: boolean) => PromiseLike<{ data: T; error: { code?: string; message?: string } | null }>,
) {
  const first = await run(deletedAtKnown !== false);
  if (first.error && deletedAtMissing(first.error) && deletedAtKnown !== false) {
    deletedAtKnown = false;
    return run(false);
  }
  if (!first.error && deletedAtKnown !== false) deletedAtKnown = true;
  return first;
}

export function rememberDeletedAtPresent() {
  deletedAtKnown = true;
}

export async function withMarePregnancyLock<T>(horseId: string, work: () => Promise<T>): Promise<T> {
  const previous = mareLocks.get(horseId) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  mareLocks.set(
    horseId,
    previous.then(() => current),
  );
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (mareLocks.get(horseId) === current) mareLocks.delete(horseId);
  }
}

function idempotencyKey(stableId: string, userId: string, key: string) {
  return `${stableId}:${userId}:${key}`;
}

function pruneIdempotency(now = Date.now()) {
  for (const [key, row] of idempotency) {
    if (now - row.at > IDEMPOTENCY_TTL_MS) idempotency.delete(key);
  }
  if (idempotency.size <= IDEMPOTENCY_MAX) return;
  const extra = idempotency.size - IDEMPOTENCY_MAX;
  let dropped = 0;
  for (const key of idempotency.keys()) {
    idempotency.delete(key);
    dropped += 1;
    if (dropped >= extra) break;
  }
}

export function readPregnancyIdempotency(stableId: string, userId: string, key: string) {
  const trimmed = key.trim();
  if (!trimmed) return null;
  pruneIdempotency();
  const row = idempotency.get(idempotencyKey(stableId, userId, trimmed));
  if (!row) return null;
  if (Date.now() - row.at > IDEMPOTENCY_TTL_MS) {
    idempotency.delete(idempotencyKey(stableId, userId, trimmed));
    return null;
  }
  return row.pregnancy;
}

export function writePregnancyIdempotency(stableId: string, userId: string, key: string, pregnancy: PregnancyRow) {
  const trimmed = key.trim();
  if (!trimmed) return;
  pruneIdempotency();
  idempotency.set(idempotencyKey(stableId, userId, trimmed), { at: Date.now(), pregnancy });
}

export async function findActiveDuplicatePregnancy(input: {
  stableId: string;
  horseId: string;
  stallionName: string;
  conceptionDate: string;
}) {
  const wanted = normalizeStallionName(input.stallionName);
  const result = await withDeletedAtFallback((live) => {
    let query = supabase
      .from("repro_pregnancies")
      .select("*")
      .eq("stable_id", input.stableId)
      .eq("carrying_horse_id", input.horseId)
      .eq("conception_date", input.conceptionDate)
      .in("status", [...ACTIVE])
      .order("created_at", { ascending: true })
      .limit(20);
    if (live) query = livePregnancies(query);
    return query;
  });
  if (result.error) return { data: null as PregnancyRow | null, error: result.error };
  const match = ((result.data ?? []) as PregnancyRow[]).find((row) => normalizeStallionName(row.stallion_name) === wanted) ?? null;
  return { data: match, error: null };
}

export async function loadPregnancyRow(stableId: string, pregnancyId: string, includeDeleted: boolean) {
  const result = await withDeletedAtFallback((live) => {
    let query = supabase.from("repro_pregnancies").select("*").eq("id", pregnancyId).eq("stable_id", stableId);
    if (live && !includeDeleted) query = livePregnancies(query);
    return query.maybeSingle();
  });
  return result;
}

export async function canDeleteMarePregnancy(input: {
  userId: string;
  stableRole: string;
  horse: { id?: unknown; inventory?: unknown; owner_horse_id?: unknown };
}) {
  if (input.stableRole === "owner" || input.stableRole === "manager") return true;
  const inventory = input.horse.inventory && typeof input.horse.inventory === "object" ? (input.horse.inventory as Record<string, unknown>) : {};
  const clientUserId = inventory.ownership === "client" && isUuid(inventory.clientUserId) ? inventory.clientUserId : null;
  if (clientUserId && clientUserId === input.userId) return true;
  const ownerHorseId = typeof input.horse.owner_horse_id === "string" ? input.horse.owner_horse_id : "";
  if (!isUuid(ownerHorseId)) return false;
  const ownerHorse = await supabase.from("owner_horses").select("owner_id").eq("id", ownerHorseId).maybeSingle();
  if (ownerHorse.data?.owner_id === input.userId) return true;
  const co = await supabase
    .from("owner_horse_members")
    .select("account_id")
    .eq("horse_id", ownerHorseId)
    .eq("account_id", input.userId)
    .eq("status", "accepted")
    .maybeSingle();
  return !!co.data;
}

export async function deletedPregnancyIds(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length || deletedAtKnown === false) return new Set<string>();
  const result = await withDeletedAtFallback((live) => {
    if (!live) return Promise.resolve({ data: [] as PregnancyRow[], error: null });
    return supabase.from("repro_pregnancies").select("id,deleted_at").in("id", unique);
  });
  if (result.error || !result.data) return new Set<string>();
  return new Set(
    ((result.data ?? []) as PregnancyRow[])
      .filter((row) => row.deleted_at)
      .map((row) => String(row.id)),
  );
}

export async function withoutDeletedPregnancyReminders<T extends { pregnancy_id?: unknown }>(rows: T[]) {
  const ids = rows.map((row) => (typeof row.pregnancy_id === "string" ? row.pregnancy_id : "")).filter(Boolean);
  const deleted = await deletedPregnancyIds(ids);
  if (!deleted.size) return rows;
  return rows.filter((row) => !(typeof row.pregnancy_id === "string" && deleted.has(row.pregnancy_id)));
}
