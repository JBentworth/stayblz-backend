/**
 * Horse-page sex and FormFav career totals.
 * Used only while FEATURE_HORSE_PAGE_HISTORY_1223 is exactly on.
 * FormFav is asked once per horse (search, then runner stats) and the existing
 * FormFav cache keeps that answer. Stored profile rows are read first.
 * A field the source did not publish stays null.
 */
import { supabase } from "./supabase";
import { horseKey } from "./formFavIndex";
import { sexFrom } from "./formFavLink";
import { runner, search } from "./formFav";
import { horseNameKey, horseNameSuffixLookups, stripHorseNameSuffixes } from "./entriesEnrich";

export type HorsePageSex = "colt" | "filly" | "gelding" | "mare" | "horse" | "stallion" | "ridgling";

export type FormFavCareer = {
  runnerId: number | null;
  sex: HorsePageSex | null;
  starts: number | null;
  wins: number | null;
  places: number | null;
  shows: number | null;
  sire: string | null;
  dam: string | null;
  foalYear: number | null;
};

type Row = Record<string, unknown>;

const SEX_WORDS: Record<string, HorsePageSex> = {
  colt: "colt",
  c: "colt",
  filly: "filly",
  f: "filly",
  gelding: "gelding",
  g: "gelding",
  mare: "mare",
  m: "mare",
  horse: "horse",
  stallion: "stallion",
  h: "stallion",
  ridgling: "ridgling",
  rig: "ridgling",
  r: "ridgling",
};

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function sameHorseName(left: string, right: string) {
  const a = horseNameKey(left);
  const b = horseNameKey(right);
  return !!a && a === b;
}

function horseKeysFor(name: string, code: string) {
  return [...new Set(horseNameSuffixLookups(name).map((variant) => horseKey(variant, code)))];
}

let horsePageDetailLoads = 0;
export function resetHorsePageDetailLoads() {
  horsePageDetailLoads = 0;
}
export function horsePageDetailLoadCount() {
  return horsePageDetailLoads;
}

function foalYearFromAge(age: unknown): number | null {
  const years = int(age);
  if (!years || years < 1 || years > 30) return null;
  const foaled = new Date().getUTCFullYear() - years;
  return foaled >= 1900 && foaled <= 2100 ? foaled : null;
}

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

/** Stayblz horse-page sex. FormFav "Horse" stays horse; stored stallion stays stallion. */
export function horsePageSex(value: unknown): HorsePageSex | null {
  const raw = text(value, 40);
  if (!raw) return null;
  const mapped = SEX_WORDS[raw.toLowerCase()];
  if (mapped) return mapped;
  const stored = sexFrom(raw);
  if (stored === "stallion" && raw.toLowerCase() === "horse") return "horse";
  return stored as HorsePageSex | null;
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) return null;
    return data;
  } catch {
    return null;
  }
}

async function storedSex(code: string, name: string): Promise<HorsePageSex | null> {
  const keys = horseKeysFor(name, code);
  const profiles = await quiet<Row[]>(() =>
    supabase.from("formfav_horse_profiles").select("sex,horse_name,horse_key").in("horse_key", keys).limit(8),
  );
  for (const profile of profiles ?? []) {
    if (profile.horse_name && !sameHorseName(String(profile.horse_name), name)) continue;
    const fromProfile = horsePageSex(profile.sex);
    if (fromProfile) return fromProfile;
  }
  const bare = stripHorseNameSuffixes(name) || name;
  const racing = await quiet<Row[]>(() => supabase.from("racing_horses").select("name,sex").ilike("name", `${bare}%`).limit(8));
  const racingMatch = (racing ?? []).filter((row) => sameHorseName(String(row.name ?? ""), name));
  if (racingMatch.length === 1) {
    const sex = horsePageSex(racingMatch[0].sex);
    if (sex) return sex;
  }
  const tracked = await quiet<Row[]>(() =>
    supabase.from("virtual_horses").select("sex,formfav_name,name,formfav_key").in("formfav_key", keys).limit(8),
  );
  for (const row of tracked ?? []) {
    const sex = horsePageSex(row.sex);
    if (sex) return sex;
  }
  return null;
}

function careerFromStats(stats: Awaited<ReturnType<typeof runner>>): FormFavCareer {
  const identity = (stats.runner ?? {}) as Row;
  const career = (stats.career ?? {}) as Row;
  return {
    runnerId: int(identity.runnerId) ?? int(identity.id),
    sex: horsePageSex(identity.sex),
    starts: int(career.totalStarts) ?? int(career.starts),
    wins: int(career.wins),
    places: int(career.seconds) ?? int(career.places),
    shows: int(career.thirds) ?? int(career.shows),
    sire: text(identity.sire),
    dam: text(identity.dam),
    foalYear: foalYearFromAge(identity.age) ?? foalYearFromAge(identity.foaled_year),
  };
}

async function rememberProfile(code: string, name: string, career: FormFavCareer) {
  const key = horseKey(name, code);
  const row: Row = {
    horse_key: key,
    code,
    horse_name: name.slice(0, 120),
    last_seen_at: new Date().toISOString(),
  };
  if (career.runnerId != null) row.runner_id = career.runnerId;
  if (career.sex) row.sex = career.sex;
  if (career.sire) row.sire = career.sire;
  if (career.dam) row.dam = career.dam;
  await quiet(() => supabase.from("formfav_horse_profiles").upsert(row, { onConflict: "horse_key" }));
}

async function searchRunnerHits(code: string, name: string) {
  const raceCode = code === "harness" ? "harness" : "gallops";
  const queries = [...new Set([name, stripHorseNameSuffixes(name), ...horseNameSuffixLookups(name)].map((value) => value.trim()).filter(Boolean))];
  const seen = new Set<number>();
  const hits: Array<{ id: number; name: string | null; totalStarts: number | null; sire: string | null; dam: string | null }> = [];
  for (const query of queries.slice(0, 12)) {
    const found = await search("runner", query, raceCode);
    for (const row of found.results ?? []) {
      if (row.id == null || seen.has(row.id)) continue;
      if (!sameHorseName(String(row.name ?? ""), name)) continue;
      seen.add(row.id);
      hits.push({
        id: row.id,
        name: row.name ?? null,
        totalStarts: row.totalStarts ?? null,
        sire: row.sire ?? null,
        dam: row.dam ?? null,
      });
    }
    if (hits.length) break;
  }
  return hits;
}

function pickRunnerHit(
  hits: Array<{ id: number; name: string | null; totalStarts: number | null; sire: string | null; dam: string | null }>,
  pedigree: { sire: string | null; dam: string | null },
) {
  const agreed = hits.filter((row) => {
    if (pedigree.sire && row.sire && horseNameKey(pedigree.sire) !== horseNameKey(row.sire)) return false;
    if (pedigree.dam && row.dam && horseNameKey(pedigree.dam) !== horseNameKey(row.dam)) return false;
    return true;
  });
  if (!agreed.length) return null;
  if (agreed.length === 1) return agreed[0];
  return [...agreed].sort((a, b) => (b.totalStarts ?? 0) - (a.totalStarts ?? 0))[0];
}

async function storedPedigree(code: string, name: string): Promise<{ sire: string | null; dam: string | null }> {
  const keys = horseKeysFor(name, code);
  const profile = await quiet<Row[]>(() =>
    supabase.from("formfav_horse_profiles").select("sire,dam,horse_name,horse_key").in("horse_key", keys).limit(8),
  );
  const match = (profile ?? []).find((row) => !row.horse_name || sameHorseName(String(row.horse_name), name));
  return { sire: text(match?.sire), dam: text(match?.dam) };
}

/** Stored sex first. FormFav runner stats fill a missing sex and career totals. */
export async function loadHorsePageDetail(code: string, name: string): Promise<{ sex: HorsePageSex | null; formfavCareer: FormFavCareer | null; foalYear: number | null }> {
  horsePageDetailLoads += 1;
  const stored = await storedSex(code, name);
  let formfavCareer: FormFavCareer | null = null;
  try {
    const pedigree = await storedPedigree(code, name);
    const hits = await searchRunnerHits(code, name);
    const pick = pickRunnerHit(hits, pedigree);
    if (pick?.id != null) {
      const stats = await runner(pick.id);
      formfavCareer = careerFromStats(stats);
      if (!formfavCareer.starts && pick.totalStarts != null) formfavCareer.starts = pick.totalStarts;
      await rememberProfile(code, name, formfavCareer);
    }
  } catch {
    formfavCareer = null;
  }
  return { sex: stored ?? formfavCareer?.sex ?? null, formfavCareer, foalYear: formfavCareer?.foalYear ?? null };
}
