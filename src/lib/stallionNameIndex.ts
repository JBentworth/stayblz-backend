/**
 * Published stallion directory names, held in memory for public horse pages.
 * Pedigree links and Quarter Horse breed checks read this map. A page request
 * never waits on the directory: a cold or stale map starts one background read
 * and the request uses whatever is already loaded (or nothing).
 */
import { supabase } from "./supabase";

export type DirectoryStallion = { id: string; name: string; breed: string | null };

const TTL_MS = 10 * 60_000;
const RETRY_MS = 60_000;
let index: { at: number; byName: Map<string, DirectoryStallion[]> } | null = null;
let loading: Promise<void> | null = null;
let failedAt = 0;

export function stallionNameKey(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

async function load() {
  try {
    const rows: Array<Record<string, unknown>> = [];
    for (let from = 0; from < 20_000; from += 1000) {
      const { data, error } = await supabase
        .from("stallions")
        .select("id,name,breed,status")
        .eq("status", "published")
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) throw error;
      const page = (data ?? []) as Array<Record<string, unknown>>;
      rows.push(...page);
      if (page.length < 1000) break;
    }
    const byName = new Map<string, DirectoryStallion[]>();
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : null;
      const name = typeof row.name === "string" ? row.name.trim() : "";
      if (!id || !name) continue;
      const key = stallionNameKey(name);
      if (!key) continue;
      const list = byName.get(key) ?? [];
      list.push({ id, name, breed: typeof row.breed === "string" ? row.breed : null });
      byName.set(key, list);
    }
    index = { at: Date.now(), byName };
    failedAt = 0;
  } catch {
    failedAt = Date.now();
  }
}

function refreshIfNeeded() {
  if (process.env.NODE_ENV === "test" && process.env.STALLION_LINK_INDEX !== "on") return;
  const now = Date.now();
  if (index && now - index.at < TTL_MS) return;
  if (failedAt && now - failedAt < RETRY_MS) return;
  if (loading) return;
  loading = load().finally(() => {
    loading = null;
  });
}

/** Loaded directory, or null while it has never loaded. Never waits. */
export function peekStallionNameIndex(): Map<string, DirectoryStallion[]> | null {
  refreshIfNeeded();
  return index?.byName ?? null;
}

/** Test helper: install or clear the in-memory directory. */
export function setStallionNameIndexForTest(rows: DirectoryStallion[] | null) {
  if (!rows) {
    index = null;
    return;
  }
  const byName = new Map<string, DirectoryStallion[]>();
  for (const row of rows) {
    const key = stallionNameKey(row.name);
    byName.set(key, [...(byName.get(key) ?? []), row]);
  }
  index = { at: Date.now(), byName };
}

export type PedigreeLink = {
  name: string;
  href: string;
  kind: "stallion" | "horse";
  stallionId?: string;
};

export type PedigreeLinks = {
  sire: PedigreeLink | null;
  dam: PedigreeLink | null;
  damSire: PedigreeLink | null;
};

function directoryBreed(breed: string | null | undefined) {
  return (breed ?? "").trim().toLowerCase();
}

function horseHref(code: "gallops" | "harness", name: string) {
  return `/h/${encodeURIComponent(`${code}|${name.trim()}`)}`;
}

/**
 * Exact normalized-name match, breed aware. A gallops horse links to a
 * Thoroughbred or Quarter Horse stallion only; when the horse breed is known,
 * the stallion must be that breed. Two stallions that still tie stay unlinked
 * to the directory and open the horse page instead.
 */
export function pedigreeLinkFor(
  name: string | null | undefined,
  code: "gallops" | "harness",
  horseBreed: string | null | undefined,
  directory: Map<string, DirectoryStallion[]> | null,
): PedigreeLink | null {
  const clean = (name ?? "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 100) return null;
  const candidates = directory?.get(stallionNameKey(clean)) ?? [];
  const wanted = directoryBreed(horseBreed).replace(/\s+/g, "_");
  const pool = candidates.filter((row) => {
    const breed = directoryBreed(row.breed);
    if (code === "harness") return breed === "standardbred";
    if (breed !== "thoroughbred" && breed !== "quarter_horse") return false;
    if (wanted === "quarter_horse" || wanted === "thoroughbred") return breed === wanted;
    return true;
  });
  if (pool.length === 1) {
    return { name: clean, href: `/stallions/${encodeURIComponent(pool[0].id)}`, kind: "stallion", stallionId: pool[0].id };
  }
  return { name: clean, href: horseHref(code, clean), kind: "horse" };
}

export function pedigreeLinksFor(
  input: { code: "gallops" | "harness"; breed?: string | null; sire?: string | null; dam?: string | null; damSire?: string | null },
  directory: Map<string, DirectoryStallion[]> | null = peekStallionNameIndex(),
): PedigreeLinks {
  return {
    sire: pedigreeLinkFor(input.sire, input.code, input.breed, directory),
    dam: pedigreeLinkFor(input.dam, input.code, input.breed, directory),
    damSire: pedigreeLinkFor(input.damSire, input.code, input.breed, directory),
  };
}

/** Directory breed of a parent, when exactly one published stallion has that name. */
export function directoryBreedForParent(name: string | null | undefined, directory: Map<string, DirectoryStallion[]> | null): string | null {
  const clean = (name ?? "").trim();
  if (!clean || !directory) return null;
  const rows = directory.get(stallionNameKey(clean)) ?? [];
  const breeds = [...new Set(rows.map((row) => directoryBreed(row.breed)).filter(Boolean))];
  return breeds.length === 1 ? breeds[0] : null;
}
