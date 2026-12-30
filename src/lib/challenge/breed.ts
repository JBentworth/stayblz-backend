import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable } from "./config";

export const CHALLENGE_BREEDS = ["QH", "TB"] as const;
export type ChallengeBreed = (typeof CHALLENGE_BREEDS)[number];
export type ChallengeBreedFilter = ChallengeBreed | "ALL";

export function isChallengeBreed(value: string): value is ChallengeBreed {
  return value === "QH" || value === "TB";
}

/** Stored or omitted values become QH so older rows stay Quarter Horse. */
export function normalizeStoredBreed(value: unknown): ChallengeBreed {
  const code = String(value ?? "")
    .trim()
    .toUpperCase();
  return code === "TB" ? "TB" : "QH";
}

/** Query filter: omitted defaults to QH. ALL is explicit and never implied. Invalid values return null. */
export function parseBreedFilter(value: unknown): ChallengeBreedFilter | null {
  if (value == null || value === "") return "QH";
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  if (!code) return "QH";
  if (code === "ALL") return "ALL";
  return isChallengeBreed(code) ? code : null;
}

/** Program writes and money paths: omitted defaults to QH. ALL is not a program. */
export function parseProgramBreed(value: unknown): ChallengeBreed | null {
  if (value == null || value === "") return "QH";
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  if (!code) return "QH";
  return isChallengeBreed(code) ? code : null;
}

/** Write body: omitted defaults to QH. Invalid values return null. */
export function parseBreedInput(value: unknown): ChallengeBreed | null {
  if (value == null || value === "") return "QH";
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return isChallengeBreed(code) ? code : null;
}

export function breedMatches(stored: unknown, filter: ChallengeBreedFilter): boolean {
  return filter === "ALL" || normalizeStoredBreed(stored) === filter;
}

export function breedColumnMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code ?? "");
  const message = String(error.message ?? "");
  if (["42P01", "PGRST205"].includes(code)) return false;
  return (
    ["42703", "PGRST204"].includes(code) ||
    /column .*breed.* does not exist|Could not find the ['"]breed['"] column/i.test(message)
  );
}

export function programBreedColumnMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  return breedColumnMissing(error);
}

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error) && !breedColumnMissing(error)) throw new ChallengeUnavailable();
  if (!breedColumnMissing(error)) throw error;
}

type QueryResult<T> = { data: T[] | T | null; error: { code?: string; message?: string } | null };

/**
 * Select Challenge rows that may include `breed`. If production has not applied
 * the breed column yet, retry without it and treat every row as QH.
 */
export async function selectWithBreedFallback<T extends Record<string, unknown>>(
  table: string,
  columnsWithBreed: string,
  columnsWithoutBreed: string,
  filters: (query: any) => any,
  limit = 5000,
): Promise<Array<T & { breed: ChallengeBreed }>> {
  const withBreed = await filters(supabase.from(table).select(columnsWithBreed)).limit(limit);
  if (!withBreed.error) {
    return ((withBreed.data ?? []) as T[]).map((row) => ({ ...row, breed: normalizeStoredBreed(row.breed) }));
  }
  if (!breedColumnMissing(withBreed.error)) {
    throwIfMissing(withBreed.error);
    throw withBreed.error;
  }
  const fallback = await filters(supabase.from(table).select(columnsWithoutBreed)).limit(limit);
  throwIfMissing(fallback.error);
  if (fallback.error) throw fallback.error;
  return ((fallback.data ?? []) as T[]).map((row) => ({ ...row, breed: "QH" as const }));
}

export async function selectOneWithBreedFallback<T extends Record<string, unknown>>(
  table: string,
  columnsWithBreed: string,
  columnsWithoutBreed: string,
  filters: (query: any) => any,
): Promise<(T & { breed: ChallengeBreed }) | null> {
  const withBreed = (await filters(supabase.from(table).select(columnsWithBreed)).maybeSingle()) as QueryResult<T>;
  if (!withBreed.error) {
    if (!withBreed.data) return null;
    const row = withBreed.data as T;
    return { ...row, breed: normalizeStoredBreed(row.breed) };
  }
  if (!breedColumnMissing(withBreed.error)) {
    throwIfMissing(withBreed.error);
    throw withBreed.error;
  }
  const fallback = (await filters(supabase.from(table).select(columnsWithoutBreed)).maybeSingle()) as QueryResult<T>;
  throwIfMissing(fallback.error);
  if (fallback.error) throw fallback.error;
  if (!fallback.data) return null;
  return { ...(fallback.data as T), breed: "QH" };
}

export async function insertWithBreedFallback<T extends Record<string, unknown>>(
  table: string,
  row: T,
  breed: ChallengeBreed,
  selectColumns: string,
): Promise<Record<string, unknown> & { id: string }> {
  const withBreed = await supabase
    .from(table)
    .insert({ ...row, breed })
    .select(selectColumns)
    .single();
  if (!withBreed.error && withBreed.data) return withBreed.data as unknown as Record<string, unknown> & { id: string };
  if (!breedColumnMissing(withBreed.error)) {
    throwIfMissing(withBreed.error);
    throw withBreed.error ?? new ChallengeUnavailable();
  }
  if (breed === "TB") {
    throw new ChallengeUnavailable("Thoroughbred Challenge entries need the breed migration.");
  }
  const fallback = await supabase.from(table).insert(row).select(selectColumns).single();
  throwIfMissing(fallback.error);
  if (fallback.error) throw fallback.error;
  if (!fallback.data) throw new ChallengeUnavailable();
  return fallback.data as unknown as Record<string, unknown> & { id: string };
}
