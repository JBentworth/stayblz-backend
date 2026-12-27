/**
 * Stored Thoroughbred / Quarter Horse profile for the public /h/ page.
 * Reads the database first. Sporting Life, PedigreeQuery, FormFav, stored
 * workouts, and the Equibase public reader fill a cache in the background.
 * The page request does not call Equibase. A field no source published stays null.
 */
import { supabase } from "./supabase";
import { horseKey } from "./formFavIndex";
import { search } from "./formFav";
import { equibaseRegistry, lookupEquibaseProfile, type EquibaseRegistry } from "./equibaseProfile";
import { inferPublicBreed, namedBreed } from "./publicHorseBreed";
import { directoryBreedForParent, peekStallionNameIndex } from "./stallionNameIndex";
import {
  formFavFamilyRecord,
  formFavPedigreeTree,
  lookupFormFavRunner,
  readAbrFamily,
  storedBreeder,
  usdCareerPrize,
  workoutsFromLatestCard,
} from "./horseProfileSources";
import { lookupPedigreeQueryHorse, namesAgree, type PedigreeQueryHorse } from "./pedigreeQueryHorse";
import {
  lookupSportingLifeHorse,
  readCareerCache,
  type CareerLookupHints,
  type ParsedHorseProfile,
} from "./sportingLifeHistory";
import { dropFreshPrefix } from "./freshCache";
import { horseNameKey } from "./claimValueProfile";

type Row = Record<string, unknown>;

export type ProfileYearStat = {
  year: number | "career";
  starts: number | null;
  wins: number | null;
  places: number | null;
  shows: number | null;
  earnings: number | null;
  bestFigure: number | null;
};

export type ProfileSplit = {
  label: string;
  starts: number | null;
  wins: number | null;
  places: number | null;
  shows: number | null;
};

export type ProfileWorkout = {
  date: string | null;
  track: string | null;
  distance: string | null;
  surface: string | null;
  time: string | null;
  note: string | null;
  rank: string | null;
};

export type FamilyHorse = {
  name: string;
  role: "sire" | "dam" | "damsire";
  record: string | null;
  earnings: number | null;
  blackType: string[];
  studNote: string | null;
};

export type PublicHorseProfile = {
  name: string;
  code: "gallops" | "harness";
  breed: string | null;
  sex: string | null;
  color: string | null;
  foaled: string | null;
  foalYear: number | null;
  age: number | null;
  stateBred: string | null;
  country: string | null;
  breeder: string | null;
  owner: string | null;
  trainer: string | null;
  jockey: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  career: ProfileYearStat | null;
  yearStats: ProfileYearStat[];
  surfaceSplits: ProfileSplit[];
  distanceSplits: ProfileSplit[];
  jockeys: string[];
  workouts: ProfileWorkout[];
  sales: string | null;
  pedigree: Array<{ name: string; country: string | null; year: number | null }>;
  family: {
    sire: FamilyHorse | null;
    dam: FamilyHorse | null;
    damsire: FamilyHorse | null;
    siblings: string[];
    inbreeding: string | null;
    dosage: string | null;
    aptitude: string | null;
    summary: string | null;
  };
  sources: string[];
  fetchedAt: string | null;
  pqCheckedAt: string | null;
  equibaseCheckedAt?: string | null;
  /** Equibase horse id and registry (T or Q) found by an earlier fill. */
  equibaseRefno?: string | null;
  equibaseRegistry?: EquibaseRegistry | null;
  fillVersion?: number;
  refreshing: boolean;
};

const FRESH_MS = 12 * 60 * 60_000;
const PQ_RETRY_MS = 60 * 60_000;
const EQUIBASE_RETRY_MS = 60 * 60_000;
const PROFILE_FILL_VERSION = 5;
const inflight = new Map<string, Promise<PublicHorseProfile | null>>();

function text(value: unknown, max = 160): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function colorName(code: string | null) {
  if (!code) return null;
  const map: Record<string, string> = {
    b: "Bay",
    ch: "Chestnut",
    "dkb/br": "Dark Bay or Brown",
    br: "Brown",
    gr: "Gray",
    "gr/r": "Gray or Roan",
    blk: "Black",
    ro: "Roan",
  };
  return map[code.toLowerCase()] ?? code;
}

function sexName(value: string | null) {
  if (!value) return null;
  const map: Record<string, string> = {
    h: "Horse",
    c: "Colt",
    f: "Filly",
    m: "Mare",
    g: "Gelding",
    r: "Ridgling",
    horse: "Horse",
    colt: "Colt",
    filly: "Filly",
    mare: "Mare",
    gelding: "Gelding",
  };
  return map[value.toLowerCase()] ?? value;
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) return null;
    return data;
  } catch {
    return null;
  }
}

function emptyProfile(code: "gallops" | "harness", name: string): PublicHorseProfile {
  return {
    name,
    code,
    breed: code === "harness" ? "Standardbred" : "Thoroughbred",
    sex: null,
    color: null,
    foaled: null,
    foalYear: null,
    age: null,
    stateBred: null,
    country: null,
    breeder: null,
    owner: null,
    trainer: null,
    jockey: null,
    sire: null,
    dam: null,
    damSire: null,
    career: null,
    yearStats: [],
    surfaceSplits: [],
    distanceSplits: [],
    jockeys: [],
    workouts: [],
    sales: null,
    pedigree: [],
    family: {
      sire: null,
      dam: null,
      damsire: null,
      siblings: [],
      inbreeding: null,
      dosage: null,
      aptitude: null,
      summary: null,
    },
    sources: [],
    fetchedAt: null,
    pqCheckedAt: null,
    equibaseCheckedAt: null,
    fillVersion: PROFILE_FILL_VERSION,
    refreshing: false,
  };
}

function yearStatsFromStarts(starts: Array<{ raceDate: string; finishPosition: number | null; rating: number | null }>): ProfileYearStat[] {
  const years = new Map<number, ProfileYearStat>();
  for (const start of starts) {
    const year = Number(start.raceDate.slice(0, 4));
    if (!Number.isInteger(year)) continue;
    const row = years.get(year) ?? { year, starts: 0, wins: 0, places: 0, shows: 0, earnings: null, bestFigure: null };
    row.starts = (row.starts ?? 0) + 1;
    if (start.finishPosition === 1) row.wins = (row.wins ?? 0) + 1;
    if (start.finishPosition === 2) row.places = (row.places ?? 0) + 1;
    if (start.finishPosition === 3) row.shows = (row.shows ?? 0) + 1;
    if (start.rating != null) row.bestFigure = Math.max(row.bestFigure ?? 0, start.rating);
    years.set(year, row);
  }
  return [...years.values()].sort((a, b) => Number(b.year) - Number(a.year));
}

function splitsFromStarts(
  starts: Array<{ surface: string | null; distance: string | null; finishPosition: number | null }>,
  kind: "surface" | "distance",
): ProfileSplit[] {
  const groups = new Map<string, ProfileSplit>();
  for (const start of starts) {
    const label = kind === "surface" ? text(start.surface, 40) : text(start.distance, 40);
    if (!label) continue;
    const row = groups.get(label) ?? { label, starts: 0, wins: 0, places: 0, shows: 0 };
    row.starts = (row.starts ?? 0) + 1;
    if (start.finishPosition === 1) row.wins = (row.wins ?? 0) + 1;
    if (start.finishPosition === 2) row.places = (row.places ?? 0) + 1;
    if (start.finishPosition === 3) row.shows = (row.shows ?? 0) + 1;
    groups.set(label, row);
  }
  return [...groups.values()].sort((a, b) => (b.starts ?? 0) - (a.starts ?? 0));
}

function aptitudeFrom(starts: Array<{ surface: string | null; distance: string | null; finishPosition: number | null }>) {
  const finished = starts.filter((row) => row.finishPosition != null);
  if (!finished.length) return null;
  const dirt = finished.filter((row) => /dirt|fast|good/i.test(row.surface ?? "")).length;
  const turf = finished.filter((row) => /turf|firm|yielding/i.test(row.surface ?? "")).length;
  const wins = finished.filter((row) => row.finishPosition === 1);
  const bits: string[] = [];
  if (dirt || turf) bits.push(dirt >= turf ? "Most stored starts are on dirt." : "Most stored starts are on turf.");
  if (wins.length) {
    const distances = [...new Set(wins.map((row) => row.distance).filter(Boolean))];
    if (distances.length) bits.push(`Winning distances on file: ${distances.join(", ")}.`);
  }
  return bits.join(" ") || null;
}

function familyFrom(role: FamilyHorse["role"], horse: PedigreeQueryHorse | null): FamilyHorse | null {
  if (!horse) return null;
  return {
    name: horse.name,
    role,
    record: horse.recordText,
    earnings: horse.earnings,
    blackType: horse.blackType,
    studNote: horse.produceNote,
  };
}

export function groundedFamilySummary(profile: PublicHorseProfile) {
  const bits: string[] = [];
  if (profile.sire && profile.dam) {
    bits.push(
      `${profile.name} is by ${profile.sire} out of ${profile.dam}${profile.damSire ? `, by ${profile.damSire}` : ""}.`,
    );
  }
  if (profile.family.sire?.record) bits.push(`${profile.sire} raced ${profile.family.sire.record}.`);
  if (profile.family.dam?.record) bits.push(`${profile.dam} raced ${profile.family.dam.record}.`);
  if (profile.family.siblings.length) bits.push(`Related horses on the dam page: ${profile.family.siblings.join(", ")}.`);
  if (profile.family.inbreeding) bits.push(`PedigreeQuery dosage/inbreeding figures: ${profile.family.inbreeding}.`);
  if (profile.family.aptitude) bits.push(profile.family.aptitude);
  if (profile.career?.starts != null) {
    bits.push(
      `Stored career: ${profile.career.starts} starts, ${profile.career.wins ?? 0}-${profile.career.places ?? 0}-${profile.career.shows ?? 0}${
        profile.career.earnings != null ? `, $${profile.career.earnings.toLocaleString("en-US")}` : ""
      }.`,
    );
  }
  return bits.length ? bits.join(" ") : null;
}

async function readCache(key: string): Promise<PublicHorseProfile | null> {
  const row = await quiet<Row>(() => supabase.from("formfav_horse_profiles").select("details").eq("horse_key", key).maybeSingle());
  const details = row?.details && typeof row.details === "object" ? (row.details as Row) : null;
  const cached = details?.stayblzProfile;
  if (!cached || typeof cached !== "object") return null;
  return cached as PublicHorseProfile;
}

async function writeCache(code: "gallops" | "harness", name: string, profile: PublicHorseProfile) {
  const key = horseKey(name, code);
  const current = await quiet<Row>(() =>
    supabase.from("formfav_horse_profiles").select("details,horse_name,code").eq("horse_key", key).maybeSingle(),
  );
  const details = current?.details && typeof current.details === "object" ? { ...(current.details as Row) } : {};
  const existing = details.stayblzProfile && typeof details.stayblzProfile === "object" ? (details.stayblzProfile as PublicHorseProfile) : null;
  // A slow partial fill must not replace a profile that already finished.
  if (existing && !existing.refreshing && profile.refreshing) return;
  details.stayblzProfile = profile;
  const row: Row = {
    horse_key: key,
    code,
    horse_name: name.slice(0, 120),
    details,
    last_seen_at: new Date().toISOString(),
  };
  if (profile.sex) row.sex = profile.sex;
  if (profile.sire) row.sire = profile.sire;
  if (profile.dam) row.dam = profile.dam;
  await quiet(() => supabase.from("formfav_horse_profiles").upsert(row, { onConflict: "horse_key" }));
  dropFreshPrefix(`horse-history:${code}:${name.toLowerCase()}`);
}

export async function lastKnownStartHint(
  code: string,
  name: string,
  opts?: { liveSearch?: boolean },
): Promise<CareerLookupHints["recentStarts"]> {
  const key = horseKey(name, code);
  const stored = await quiet<Row>(() => supabase.from("formfav_horses").select("last_date").eq("horse_key", key).maybeSingle());
  const last = text(stored?.last_date, 10);
  // An upcoming entry is stored as last_date. That card has no result to match.
  if (last && pastOrToday(last)) return [{ date: last, track: null, raceNumber: null }];
  // Cold horse pages skip the live FormFav runner search. Prefetch may still ask.
  if (opts?.liveSearch !== true || process.env.NODE_ENV === "test") return [];
  try {
    const found = await search("runner", name, code === "harness" ? "harness" : "gallops");
    const hits = (found.results ?? []).filter((row) => namesAgree(String(row.name ?? ""), name));
    const pick = hits.length === 1 ? hits[0] : hits.sort((a, b) => (b.totalStarts ?? 0) - (a.totalStarts ?? 0))[0];
    const date = text(pick?.lastRaceDate, 10);
    if (date && pastOrToday(date)) return [{ date, track: null, raceNumber: null }];
  } catch {
    return [];
  }
  return [];
}

function pastOrToday(date: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= new Date().toISOString().slice(0, 10);
}

function workoutsFromFormFav(fav: Row | null): ProfileWorkout[] {
  if (!fav) return [];
  const lists = [fav.workouts, fav.trialForm].filter(Array.isArray) as unknown[];
  const rows = lists.flatMap((list) => (Array.isArray(list) ? list : []));
  return rows.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Row;
    const date = text(row.date, 10) ?? text(row.workDate, 10) ?? text(row.work_date, 10);
    const time = text(row.time, 20) ?? text(row.workTime, 20) ?? text(row.timeText, 20);
    if (!date && !time) return [];
    return [{
      date,
      track: text(row.track, 80) ?? text(row.venue, 80),
      distance: text(row.distance, 40) ?? text(row.dist, 40),
      surface: text(row.surface, 40) ?? text(row.course, 40),
      time,
      note: text(row.note, 80) ?? text(row.type, 80),
      rank: text(row.rank, 20),
    }];
  }).slice(0, 40);
}

async function applyStoredClaimFacts(profile: PublicHorseProfile, sources: string[]) {
  const key = horseNameKey(profile.name);
  if (!key) return;
  const row = await quiet<Row>(() =>
    supabase
      .from("claim_game_value_entries")
      .select("sire,dam,dam_sire,sales_history,earnings_usd,record_text,own_black_type_text,first_dam,sex,age")
      .eq("name_key", key)
      .order("race_date", { ascending: false })
      .limit(1)
      .maybeSingle(),
  );
  if (!row) return;
  sources.push("claim_value");
  profile.sources = sources;
  profile.sire = profile.sire ?? text(row.sire, 120);
  profile.dam = profile.dam ?? text(row.dam, 120);
  profile.damSire = profile.damSire ?? text(row.dam_sire, 120);
  profile.sex = profile.sex ?? text(row.sex, 40);
  profile.age = profile.age ?? int(row.age);
  const sales = row.sales_history && typeof row.sales_history === "object" ? (row.sales_history as Row) : {};
  profile.sales = profile.sales ?? text(sales.sales_pq, 120) ?? text(sales.salesPq, 120);
  const earnings = int(row.earnings_usd);
  if (profile.career && profile.career.earnings == null && earnings != null) profile.career.earnings = earnings;
  const dam = row.first_dam && typeof row.first_dam === "object" ? (row.first_dam as Row) : {};
  const damNote = text(dam.text, 240) ?? text(dam.black_type, 240);
  if (damNote && profile.dam && !profile.family.dam) {
    profile.family.dam = { name: profile.dam, role: "dam", record: null, earnings: null, blackType: [damNote], studNote: null };
  }
}

async function loadWorkouts(code: string, name: string): Promise<ProfileWorkout[]> {
  const key = horseKey(name, code);
  const rows =
    (await quiet<Row[]>(() =>
      supabase.from("formfav_workouts").select("work_date,track,detail").eq("horse_key", key).order("work_date", { ascending: false }).limit(40),
    )) ?? [];
  return rows.map((row) => {
    const detail = row.detail && typeof row.detail === "object" ? (row.detail as Row) : {};
    return {
      date: text(row.work_date, 10),
      track: text(row.track, 80),
      distance: text(detail.distance, 40) ?? text(detail.dist, 40),
      surface: text(detail.surface, 40) ?? text(detail.course, 40),
      time: text(detail.time, 20) ?? text(detail.workTime, 20),
      note: text(detail.note, 80) ?? text(detail.type, 80),
      rank: text(detail.rank, 20),
    };
  });
}

async function formFavSplits(code: string, name: string, hints?: { sire?: string | null; dam?: string | null }) {
  if (process.env.NODE_ENV === "test") return null;
  try {
    return await lookupFormFavRunner(code, name, hints);
  } catch {
    return null;
  }
}

export function careerFromMergedStarts(
  starts: Array<{ raceDate: string; finishPosition: number | null; rating: number | null; surface?: string | null; distance?: string | null; condition?: string | null }>,
) {
  const finished = starts.filter((row) => row.finishPosition != null && /^\d{4}-\d{2}-\d{2}$/.test(row.raceDate));
  if (!finished.length) return null;
  return {
    career: {
      year: "career" as const,
      starts: finished.length,
      wins: finished.filter((row) => row.finishPosition === 1).length,
      places: finished.filter((row) => row.finishPosition === 2).length,
      shows: finished.filter((row) => row.finishPosition === 3).length,
      earnings: null as number | null,
      bestFigure: finished.reduce<number | null>((best, row) => (row.rating != null ? Math.max(best ?? 0, row.rating) : best), null),
    },
    yearStats: yearStatsFromStarts(finished),
    surfaceSplits: splitsFromStarts(
      finished.map((row) => ({ surface: row.surface ?? row.condition ?? null, distance: row.distance ?? null, finishPosition: row.finishPosition })),
      "surface",
    ),
    distanceSplits: splitsFromStarts(
      finished.map((row) => ({ surface: row.surface ?? row.condition ?? null, distance: row.distance ?? null, finishPosition: row.finishPosition })),
      "distance",
    ),
  };
}

async function applyMergedCareer(profile: PublicHorseProfile, code: string, name: string) {
  const cached = await readCareerCache(horseKey(name, code)).catch(() => null);
  const figures = careerFromMergedStarts(
    (cached?.starts ?? []).map((row) => ({
      raceDate: row.raceDate,
      finishPosition: row.finishPosition,
      rating: row.rating ?? row.speedFigure,
      surface: row.surface,
      distance: row.distance,
      condition: row.condition,
    })),
  );
  if (!figures) return;
  const earnings = profile.career?.earnings ?? null;
  profile.career = { ...figures.career, earnings };
  profile.yearStats = figures.yearStats;
  if (figures.surfaceSplits.length) profile.surfaceSplits = figures.surfaceSplits;
  if (figures.distanceSplits.length) profile.distanceSplits = figures.distanceSplits;
  profile.family.aptitude = aptitudeFrom(
    (cached?.starts ?? []).map((row) => ({
      surface: row.surface ?? row.condition,
      distance: row.distance,
      finishPosition: row.finishPosition,
    })),
  );
}

function splitRows(rows: unknown, labelKeys: string[]): ProfileSplit[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Row;
    const label = labelKeys.map((key) => text(row[key], 40)).find(Boolean);
    if (!label) return [];
    return [
      {
        label,
        starts: int(row.starts) ?? int(row.totalStarts),
        wins: int(row.wins) ?? int(row.totalWins),
        places: int(row.seconds) ?? int(row.places),
        shows: int(row.thirds) ?? int(row.shows),
      },
    ];
  });
}

async function storedSportingLifeId(code: "gallops" | "harness", name: string) {
  const cached = await readCareerCache(horseKey(name, code)).catch(() => null);
  return cached?.state?.sourceHorseId ?? cached?.starts.find((row) => row.sourceHorseId)?.sourceHorseId ?? null;
}

const PROFILE_BUILD_MS = 4_000;

function familyRecordFromEquibase(page: Awaited<ReturnType<typeof lookupEquibaseProfile>>) {
  if (!page || page.starts == null) return null;
  return {
    record: `${page.starts} starts, ${page.wins ?? 0}-${page.places ?? 0}-${page.shows ?? 0}`,
    earnings: page.earnings,
  };
}

async function lookupFamilyPage(name: string | null, refno?: string | null, registry?: EquibaseRegistry | null) {
  if (!name) return null;
  return lookupEquibaseProfile(name, refno, registry).catch(() => null);
}

/** Quarter Horse when stored evidence says so, without any network read. */
async function storedQuarterHorseHint(code: "gallops" | "harness", name: string, profile: PublicHorseProfile): Promise<boolean> {
  if (code !== "gallops") return false;
  if (namedBreed(profile.breed) === "Quarter Horse") return true;
  const directory = peekStallionNameIndex();
  if (namedBreed(directoryBreedForParent(profile.sire, directory)) === "Quarter Horse") return true;
  if (namedBreed(directoryBreedForParent(profile.damSire, directory)) === "Quarter Horse") return true;
  const key = horseKey(name, code);
  const horses = await quiet<Row[]>(() => supabase.from("formfav_horses").select("id").eq("horse_key", key).limit(1));
  const horseId = horses?.[0]?.id;
  if (!horseId) return false;
  const starts = await quiet<Row[]>(() =>
    supabase.from("formfav_starts").select("race_id").eq("horse_id", horseId).limit(20),
  );
  const raceIds = [...new Set((starts ?? []).map((row) => row.race_id).filter((id) => id != null))];
  if (!raceIds.length) return false;
  const races = await quiet<Row[]>(() =>
    supabase.from("formfav_races").select("race_name,race_class,distance").in("id", raceIds).limit(20),
  );
  return (
    inferPublicBreed({
      code,
      raceTexts: (races ?? []).flatMap((row) => [text(row.race_name), text(row.race_class)]),
      distances: (races ?? []).map((row) => text(row.distance)),
    }) === "Quarter Horse"
  );
}

async function fillEquibaseFamily(
  profile: PublicHorseProfile,
  sources: string[],
  refs?: { sire?: string | null; dam?: string | null; damSire?: string | null },
  registry?: EquibaseRegistry | null,
) {
  const sire = await lookupFamilyPage(profile.sire, refs?.sire, registry);
  const dam = await lookupFamilyPage(profile.dam, refs?.dam, registry);
  const damsire = await lookupFamilyPage(profile.damSire, refs?.damSire, registry);
  const pages = new Map<string, NonNullable<Awaited<ReturnType<typeof lookupEquibaseProfile>>>>();
  for (const page of [sire, dam, damsire]) {
    if (page) pages.set(page.name.toLowerCase(), page);
  }
  const attach = (role: FamilyHorse["role"], name: string | null) => {
    if (!name) return;
    const current = role === "sire" ? profile.family.sire : role === "dam" ? profile.family.dam : profile.family.damsire;
    if (current?.record) return;
    const page = pages.get(name.toLowerCase());
    const record = familyRecordFromEquibase(page ?? null);
    if (!record) return;
    const row = { name, role, record: record.record, earnings: record.earnings, blackType: [], studNote: null };
    if (role === "sire") profile.family.sire = row;
    else if (role === "dam") profile.family.dam = row;
    else profile.family.damsire = row;
    if (!sources.includes("equibase")) sources.push("equibase");
  };
  attach("sire", profile.sire);
  attach("dam", profile.dam);
  attach("damsire", profile.damSire);

  if (profile.pedigree.length >= 14 || !profile.sire || !profile.dam) return;
  const tree: PublicHorseProfile["pedigree"] = [];
  const seen = new Set<string>();
  const add = (name: string | null, page: { stateBred: string | null } | null) => {
    if (!name || seen.has(name.toLowerCase())) return;
    seen.add(name.toLowerCase());
    tree.push({ name, country: page?.stateBred ?? null, year: null });
  };
  add(profile.sire, sire);
  add(profile.dam, dam);
  if (profile.damSire) add(profile.damSire, damsire);
  for (const page of [sire, dam, damsire]) {
    add(page?.sire ?? null, null);
    add(page?.dam ?? null, null);
    add(page?.damSire ?? null, null);
  }
  if (tree.length > profile.pedigree.length) {
    profile.pedigree = tree;
    if (!sources.includes("equibase")) sources.push("equibase");
  }
}

async function buildProfile(code: "gallops" | "harness", name: string, hints: CareerLookupHints): Promise<PublicHorseProfile> {
  const profile = emptyProfile(code, name);
  const work = fillProfile(profile, code, name, hints);
  if (process.env.NODE_ENV === "test") return work;
  const raced = await Promise.race([
    work,
    new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), PROFILE_BUILD_MS);
      timer.unref?.();
    }),
  ]);
  if (raced) return raced;
  // Keep whatever the fill has already written onto the profile. The fill continues and saves the finished row.
  profile.refreshing = true;
  profile.fetchedAt = null;
  if (!profile.family.summary) profile.family.summary = groundedFamilySummary(profile);
  void work
    .then((done) => writeCache(code, name, done))
    .catch(() => undefined);
  return profile;
}

async function fillProfile(
  profile: PublicHorseProfile,
  code: "gallops" | "harness",
  name: string,
  hints: CareerLookupHints,
): Promise<PublicHorseProfile> {
  const sources: string[] = [];
  const cachedId = await storedSportingLifeId(code, name);
  const [sporting, pqEarly] = await Promise.all([
    cachedId ? lookupSportingLifeHorse(hints, cachedId, { walkStarts: false }).catch(() => null) : Promise.resolve(null),
    lookupPedigreeQueryHorse({
      name,
      sire: hints.sire,
      dam: hints.dam,
      foalYear: null,
    }).catch(() => null),
  ]);
  if (sporting) {
    sources.push("sporting_life");
    profile.sex = sexName(sporting.sex);
    profile.color = colorName(sporting.color);
    profile.foaled = sporting.foaled;
    profile.foalYear = sporting.foaled ? Number(sporting.foaled.slice(0, 4)) : null;
    profile.age = sporting.age;
    profile.owner = sporting.owner;
    profile.trainer = sporting.trainer;
    profile.sire = sporting.sire;
    profile.dam = sporting.dam;
    profile.damSire = sporting.damSire;
    profile.jockey = sporting.starts[0]?.jockey ?? null;
    profile.jockeys = [...new Set(sporting.starts.map((row) => row.jockey).filter((value): value is string => !!value))];
    const counted = sporting.starts.length;
    if (sporting.careerStarts != null || counted) {
      profile.career = {
        year: "career",
        starts: Math.max(sporting.careerStarts ?? 0, counted) || null,
        wins: sporting.careerWins,
        places: sporting.careerSeconds,
        shows: sporting.careerThirds,
        earnings: null,
        bestFigure: sporting.starts.reduce<number | null>((best, row) => (row.rating != null ? Math.max(best ?? 0, row.rating) : best), null),
      };
    }
    profile.yearStats = yearStatsFromStarts(sporting.starts);
  }

  const pq =
    pqEarly && (!profile.foalYear || !pqEarly.foalYear || pqEarly.foalYear === profile.foalYear)
      ? pqEarly
      : await lookupPedigreeQueryHorse({
          name,
          sire: hints.sire ?? profile.sire,
          dam: hints.dam ?? profile.dam,
          foalYear: profile.foalYear,
        }).catch(() => null);
  if (!pq) await applyStoredClaimFacts(profile, sources);
  if (pq) {
    sources.push("pedigreequery");
    profile.sex = profile.sex ?? sexName(pq.sexLetter);
    profile.color = profile.color ?? colorName(pq.color);
    profile.foaled = profile.foaled ?? pq.foaled;
    profile.foalYear = profile.foalYear ?? pq.foalYear;
    profile.country = pq.country;
    profile.stateBred = pq.stateBred;
    profile.breeder = pq.breeder;
    profile.owner = profile.owner ?? pq.owner;
    profile.sire = profile.sire ?? pq.sire;
    profile.dam = profile.dam ?? pq.dam;
    profile.damSire = profile.damSire ?? pq.damSire;
    profile.sales = pq.saleText;
    profile.pedigree = pq.pedigree.map((node) => ({ name: node.name, country: node.country, year: node.year }));
    profile.family.dosage = pq.dosage;
    profile.family.inbreeding = pq.inbreeding;
    if (!profile.career && pq.starts != null) {
      profile.career = {
        year: "career",
        starts: pq.starts,
        wins: pq.wins,
        places: pq.places,
        shows: pq.shows,
        earnings: pq.earnings,
        bestFigure: null,
      };
    } else if (profile.career && profile.career.earnings == null && pq.earnings != null) {
      profile.career.earnings = pq.earnings;
    }
  }

  const [sirePage, damPage, damsirePage, workouts, fav] = await Promise.all([
    profile.sire ? lookupPedigreeQueryHorse({ name: profile.sire }).catch(() => null) : Promise.resolve(null),
    profile.dam ? lookupPedigreeQueryHorse({ name: profile.dam }).catch(() => null) : Promise.resolve(null),
    profile.damSire ? lookupPedigreeQueryHorse({ name: profile.damSire }).catch(() => null) : Promise.resolve(null),
    loadWorkouts(code, name),
    formFavSplits(code, name, { sire: profile.sire, dam: profile.dam }),
  ]);
  profile.family.sire = familyFrom("sire", sirePage);
  profile.family.dam = familyFrom("dam", damPage);
  profile.family.damsire = familyFrom("damsire", damsirePage);
  if (damPage?.produceNote) profile.family.siblings = [damPage.produceNote];
  if (!profile.breeder) profile.breeder = await storedBreeder(name);
  if (!profile.pedigree.length && profile.sire && profile.dam) {
    const tree = await formFavPedigreeTree(code, { name, sire: profile.sire, dam: profile.dam });
    if (tree.length) {
      profile.pedigree = tree;
      if (!sources.includes("formfav")) sources.push("formfav");
    }
  }
  if (!profile.family.sire && profile.sire) {
    const record = await formFavFamilyRecord(code, profile.sire);
    if (record?.record) profile.family.sire = { name: profile.sire, role: "sire", record: record.record, earnings: record.earnings, blackType: [], studNote: null };
  }
  if (!profile.family.dam && profile.dam) {
    const record = await formFavFamilyRecord(code, profile.dam);
    if (record?.record) profile.family.dam = { name: profile.dam, role: "dam", record: record.record, earnings: record.earnings, blackType: [], studNote: null };
  }
  if (!profile.family.damsire && profile.damSire) {
    const record = await formFavFamilyRecord(code, profile.damSire);
    if (record?.record) profile.family.damsire = { name: profile.damSire, role: "damsire", record: record.record, earnings: record.earnings, blackType: [], studNote: null };
  }
  const abr = await readAbrFamily(name, profile.sire, profile.dam);
  if (!profile.family.siblings.length && abr.siblings.length) {
    profile.family.siblings = abr.siblings;
    if (!sources.includes("americas_best_racing")) sources.push("americas_best_racing");
  }
  if (!profile.stateBred && abr.foaledPlace) profile.stateBred = abr.foaledPlace;
  const previous = await readCache(horseKey(name, code));
  const storedRegistry = equibaseRegistry(previous?.equibaseRegistry) ?? equibaseRegistry(profile.equibaseRegistry);
  const storedRefno = text(previous?.equibaseRefno, 12) ?? text(profile.equibaseRefno, 12);
  const registryHint =
    storedRegistry ?? ((await storedQuarterHorseHint(code, name, profile).catch(() => false)) ? "Q" : null);
  const equibase = await lookupEquibaseProfile(name, abr.equibaseRefno ?? storedRefno, registryHint);
  if (equibase) {
    profile.equibaseRefno = equibase.refno;
    profile.equibaseRegistry = equibase.registry ?? registryHint ?? null;
  } else if (storedRefno) {
    profile.equibaseRefno = storedRefno;
    profile.equibaseRegistry = storedRegistry;
  }
  profile.equibaseCheckedAt = new Date().toISOString();
  if (equibase) {
    if (!sources.includes("equibase")) sources.push("equibase");
    profile.breeder = equibase.breeder ?? profile.breeder;
    profile.stateBred = profile.stateBred ?? equibase.stateBred;
    profile.sire = profile.sire ?? equibase.sire;
    profile.dam = profile.dam ?? equibase.dam;
    profile.damSire = profile.damSire ?? equibase.damSire;
    profile.sales = equibase.sales ?? profile.sales;
    if (equibase.workouts.length) profile.workouts = equibase.workouts;
    if (!profile.pedigree.length && (equibase.sire || equibase.dam || equibase.damSire)) {
      profile.pedigree = [equibase.sire, equibase.dam, equibase.damSire]
        .filter((value): value is string => Boolean(value))
        .map((parent) => ({ name: parent, country: null, year: null }));
    }
    if (!profile.career) {
      profile.career = {
        year: "career",
        starts: equibase.starts,
        wins: equibase.wins,
        places: equibase.places,
        shows: equibase.shows,
        earnings: equibase.earnings,
        bestFigure: null,
      };
    } else if (equibase.earnings != null) {
      profile.career.earnings = equibase.earnings;
    }
    profile.family.summary = groundedFamilySummary(profile);
    profile.sources = sources;
    await writeCache(code, name, { ...profile, refreshing: true, fetchedAt: null });
  }
  await fillEquibaseFamily(profile, sources, {
    sire: equibase?.sireRefno,
    dam: equibase?.damRefno,
    damSire: equibase?.damSireRefno,
  }, equibase?.registry ?? registryHint);
  const card = profile.workouts.length || workouts.length ? { workouts: [], careerPrize: null } : await workoutsFromLatestCard(code, name);
  if (!profile.workouts.length) {
    profile.workouts = workouts.length ? workouts : card.workouts.length ? card.workouts : workoutsFromFormFav(fav);
    if (profile.workouts.length && !workouts.length && !sources.includes("formfav")) sources.push("formfav");
  }
  profile.pqCheckedAt = new Date().toISOString();
  const storedPrize = await quiet<Row>(() =>
    supabase.from("formfav_horse_profiles").select("career_prize").eq("horse_key", horseKey(name, code)).maybeSingle(),
  );
  const prize = usdCareerPrize(card.careerPrize) ?? usdCareerPrize(storedPrize?.career_prize);
  if (prize != null) {
    if (!profile.career) {
      profile.career = { year: "career", starts: null, wins: null, places: null, shows: null, earnings: prize, bestFigure: null };
    } else if (profile.career.earnings == null) {
      profile.career.earnings = prize;
    }
  }
  if (fav) {
    sources.push("formfav");
    const career = (fav.career ?? {}) as Row;
    const earnings = usdCareerPrize(career.prize) ?? usdCareerPrize(career.earnings) ?? usdCareerPrize(career.totalPrize);
    if (profile.career && earnings != null && !sources.includes("equibase")) profile.career.earnings = earnings;
    const distances = splitRows(fav.distances, ["distance", "name", "label"]);
    const conditions = splitRows(fav.conditions, ["condition", "going", "name", "label"]);
    if (distances.length) profile.distanceSplits = distances;
    if (conditions.length) profile.surfaceSplits = conditions;
    const jockeyStats = Array.isArray(fav.jockeys) ? fav.jockeys : [];
    const favJockeys = jockeyStats
      .map((row) => (row && typeof row === "object" ? text((row as Row).jockeyName) ?? text((row as Row).name) : null))
      .filter((value): value is string => !!value);
    if (favJockeys.length) profile.jockeys = [...new Set([...profile.jockeys, ...favJockeys])];
  }
  if (!profile.surfaceSplits.length && sporting) {
    profile.surfaceSplits = splitsFromStarts(
      sporting.starts.map((row) => ({ surface: row.condition, distance: row.distance, finishPosition: row.finishPosition })),
      "surface",
    );
  }
  if (!profile.distanceSplits.length && sporting) {
    profile.distanceSplits = splitsFromStarts(
      sporting.starts.map((row) => ({ surface: row.condition, distance: row.distance, finishPosition: row.finishPosition })),
      "distance",
    );
  }
  profile.family.aptitude = aptitudeFrom(
    (sporting?.starts ?? []).map((row) => ({ surface: row.condition, distance: row.distance, finishPosition: row.finishPosition })),
  );
  profile.sources = sources;
  profile.family.summary = groundedFamilySummary(profile);
  let sportingProfile = sporting;
  const career = await readCareerCache(horseKey(name, code)).catch(() => null);
  if (!sportingProfile) {
    const lateId = career?.state?.sourceHorseId ?? career?.starts.find((row) => row.sourceHorseId)?.sourceHorseId ?? null;
    if (lateId) sportingProfile = await lookupSportingLifeHorse(hints, lateId, { walkStarts: false }).catch(() => null);
  }
  if (sportingProfile && !sources.includes("sporting_life")) {
    sources.push("sporting_life");
    profile.sources = sources;
    profile.sex = profile.sex ?? sexName(sportingProfile.sex);
    profile.color = profile.color ?? colorName(sportingProfile.color);
    profile.foaled = profile.foaled ?? sportingProfile.foaled;
    profile.owner = profile.owner ?? sportingProfile.owner;
    profile.trainer = profile.trainer ?? sportingProfile.trainer;
    profile.jockey = profile.jockey ?? sportingProfile.starts[0]?.jockey ?? null;
    if (!profile.jockeys.length) {
      profile.jockeys = [...new Set(sportingProfile.starts.map((row) => row.jockey).filter((value): value is string => !!value))];
    }
    if (!profile.yearStats.length) profile.yearStats = yearStatsFromStarts(sportingProfile.starts);
    if (!profile.surfaceSplits.length) {
      profile.surfaceSplits = splitsFromStarts(
        sportingProfile.starts.map((row) => ({ surface: row.condition, distance: row.distance, finishPosition: row.finishPosition })),
        "surface",
      );
    }
    if (!profile.distanceSplits.length) {
      profile.distanceSplits = splitsFromStarts(
        sportingProfile.starts.map((row) => ({ surface: row.condition, distance: row.distance, finishPosition: row.finishPosition })),
        "distance",
      );
    }
    if (!profile.career && (sportingProfile.careerStarts != null || sportingProfile.starts.length)) {
      profile.career = {
        year: "career",
        starts: Math.max(sportingProfile.careerStarts ?? 0, sportingProfile.starts.length) || null,
        wins: sportingProfile.careerWins,
        places: sportingProfile.careerSeconds,
        shows: sportingProfile.careerThirds,
        earnings: null,
        bestFigure: sportingProfile.starts.reduce<number | null>((best, row) => (row.rating != null ? Math.max(best ?? 0, row.rating) : best), null),
      };
    }
    profile.family.summary = groundedFamilySummary(profile);
  }
  await applyMergedCareer(profile, code, name);
  profile.family.summary = groundedFamilySummary(profile);
  const status = career?.state?.status;
  const sportingSettled = !!sportingProfile || status === "not_found" || status === "ok" || status === "failed";
  if (!sportingSettled && !profile.sire && !profile.career) {
    profile.fetchedAt = null;
    profile.refreshing = true;
    return profile;
  }
  profile.fetchedAt = new Date().toISOString();
  profile.fillVersion = PROFILE_FILL_VERSION;
  profile.refreshing = false;
  return profile;
}

function isFresh(profile: PublicHorseProfile | null) {
  if (!profile?.fetchedAt || profile.refreshing) return false;
  if (profile.fillVersion !== PROFILE_FILL_VERSION) return false;
  const age = Date.now() - Date.parse(profile.fetchedAt);
  if (!Number.isFinite(age) || age >= FRESH_MS || !(profile.sire || profile.career)) return false;
  if (profile.code === "gallops" && !(profile.sources ?? []).includes("equibase")) {
    const checked = profile.equibaseCheckedAt ? Date.now() - Date.parse(profile.equibaseCheckedAt) : Number.POSITIVE_INFINITY;
    if (!Number.isFinite(checked) || checked >= EQUIBASE_RETRY_MS) return false;
  }
  if ((profile.pedigree?.length ?? 0) >= 6) return true;
  const checked = profile.pqCheckedAt ? Date.now() - Date.parse(profile.pqCheckedAt) : Number.POSITIVE_INFINITY;
  return Number.isFinite(checked) && checked < PQ_RETRY_MS;
}

/** Wait for the stored profile fill. Page requests use loadPublicHorseProfile and do not wait. */
export async function warmPublicHorseProfile(codeRaw: string, nameRaw: string, hints?: CareerLookupHints): Promise<void> {
  const code = codeRaw.trim().toLowerCase();
  const name = nameRaw.trim().replace(/\s+/g, " ");
  if ((code !== "gallops" && code !== "harness") || name.length < 1 || name.length > 100) return;
  const key = horseKey(name, code);
  const cached = await readCache(key);
  if (isFresh(cached)) return;
  const lookupHints: CareerLookupHints = hints ?? { name };
  if (!lookupHints.recentStarts?.length) lookupHints.recentStarts = await lastKnownStartHint(code, name, { liveSearch: true });
  const running = inflight.get(key);
  const work =
    running ??
    buildProfile(code, name, lookupHints)
      .then(async (profile) => {
        await writeCache(code, name, profile);
        return profile;
      })
      .finally(() => {
        if (inflight.get(key) === work) inflight.delete(key);
      });
  if (!running) inflight.set(key, work);
  await work;
}

export async function loadPublicHorseProfile(codeRaw: string, nameRaw: string, hints?: CareerLookupHints): Promise<PublicHorseProfile | null> {
  const code = codeRaw.trim().toLowerCase();
  const name = nameRaw.trim().replace(/\s+/g, " ");
  if ((code !== "gallops" && code !== "harness") || name.length < 1 || name.length > 100) return null;
  const key = horseKey(name, code);
  const cached = await readCache(key);
  if (isFresh(cached)) return cached;
  const lookupHints: CareerLookupHints = hints ?? { name };
  if (!lookupHints.recentStarts?.length) {
    lookupHints.recentStarts = await lastKnownStartHint(code, name);
  }
  const running = inflight.get(key);
  const work =
    running ??
    buildProfile(code, name, lookupHints)
      .then(async (profile) => {
        await writeCache(code, name, profile);
        return profile;
      })
      .finally(() => {
        if (inflight.get(key) === work) inflight.delete(key);
      });
  if (!running) inflight.set(key, work);
  if (cached) {
    void work;
    return { ...cached, refreshing: true };
  }
  if (process.env.NODE_ENV === "test") return work;
  void work;
  return { ...emptyProfile(code, name), refreshing: true };
}
