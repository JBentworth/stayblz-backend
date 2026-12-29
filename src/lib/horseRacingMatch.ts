/**
 * Cheap stored-data suggestions for linking a member's horse to a racing record.
 * Reads primary keys and the horse_name index only. Does not call FormFav,
 * rebuild a public profile, or write owner fields. Linking stays on
 * POST /horses/:id/formfav after the owner confirms.
 */
import { supabase } from "./supabase";
import { horseKey } from "./formFavIndex";
import { namesAgree } from "./pedigreeQueryHorse";
import { usdCareerPrize } from "./horseProfileSources";
import { presentStoredCareer } from "./storedCareer";

type Row = Record<string, unknown>;

const CODES = ["gallops", "harness"] as const;
const CANDIDATE_CAP = 8;

export type RacingMatchCandidate = {
  name: string;
  code: "gallops" | "harness";
  key: string;
  sire: string | null;
  dam: string | null;
  sex: string | null;
  trainer: string | null;
  foaledYear: number | null;
  lastDate: string | null;
  runnerId: number | null;
  parentMatch: "both" | "sire" | "dam" | "name";
  stats: {
    starts: number;
    wins: number;
    places: number;
    shows: number;
    earnings: number | null;
    partial: boolean;
    label: string;
  } | null;
};

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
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

function parentAgrees(owner: string | null, stored: string | null) {
  if (!owner || !stored) return null;
  return namesAgree(owner, stored);
}

function parentMatchOf(ownerSire: string | null, ownerDam: string | null, sire: string | null, dam: string | null): RacingMatchCandidate["parentMatch"] | null {
  const sireOk = parentAgrees(ownerSire, sire);
  const damOk = parentAgrees(ownerDam, dam);
  if (sireOk === false || damOk === false) return null;
  if (sireOk && damOk) return "both";
  if (sireOk) return "sire";
  if (damOk) return "dam";
  return "name";
}

function careerFromDetails(details: unknown) {
  if (!details || typeof details !== "object") return null;
  const raw = (details as Row).formfavCareer;
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Row;
  const starts = int(row.starts);
  if (starts == null) return null;
  return {
    starts,
    wins: int(row.wins) ?? 0,
    places: int(row.places) ?? 0,
    shows: int(row.shows) ?? 0,
    sire: text(row.sire),
    dam: text(row.dam),
    sex: text(row.sex, 40),
    runnerId: int(row.runnerId),
  };
}

function profileSources(details: unknown): string[] {
  if (!details || typeof details !== "object") return [];
  const stored = (details as Row).stayblzProfile;
  if (!stored || typeof stored !== "object") return [];
  const sources = (stored as Row).sources;
  return Array.isArray(sources) ? sources.filter((value): value is string => typeof value === "string") : [];
}

function trainerFromDetails(details: unknown) {
  if (!details || typeof details !== "object") return null;
  const row = details as Row;
  const stored = row.stayblzProfile && typeof row.stayblzProfile === "object" ? (row.stayblzProfile as Row) : null;
  return text(row.trainer) ?? text(row.trainerName) ?? text(stored?.trainer);
}

function foaledYearFromDetails(details: unknown) {
  if (!details || typeof details !== "object") return null;
  const row = details as Row;
  const stored = row.stayblzProfile && typeof row.stayblzProfile === "object" ? (row.stayblzProfile as Row) : null;
  return int(row.foaledYear) ?? int(row.foaled_year) ?? int(stored?.foalYear);
}

async function storedStartCount(key: string) {
  const horse = await quiet<Row>(() => supabase.from("formfav_horses").select("id,last_date,horse_name").eq("horse_key", key).maybeSingle());
  if (!horse?.id) return { storedStarts: 0, lastDate: text(horse?.last_date, 10), name: text(horse?.horse_name) };
  const counted = await supabase.from("formfav_starts").select("race_id", { count: "exact", head: true }).eq("horse_id", horse.id);
  const storedStarts = counted.error ? 0 : counted.count ?? 0;
  return { storedStarts, lastDate: text(horse.last_date, 10), name: text(horse.horse_name) };
}

export async function suggestRacingMatches(horse: {
  name: string;
  sire?: string | null;
  dam?: string | null;
  formfav_key?: string | null;
}): Promise<{ linked: boolean; formfavKey: string | null; candidates: RacingMatchCandidate[] }> {
  const name = text(horse.name, 100);
  if (!name) return { linked: !!horse.formfav_key, formfavKey: horse.formfav_key ?? null, candidates: [] };
  if (horse.formfav_key) return { linked: true, formfavKey: horse.formfav_key, candidates: [] };

  const keys = CODES.map((code) => horseKey(name, code));
  const profiles = (await quiet<Row[]>(() =>
    supabase
      .from("formfav_horse_profiles")
      .select("horse_key,code,horse_name,runner_id,sex,sire,dam,career_prize,last_date,details")
      .in("horse_key", keys)
      .limit(CANDIDATE_CAP),
  )) ?? [];

  const ownerSire = text(horse.sire);
  const ownerDam = text(horse.dam);
  const candidates: RacingMatchCandidate[] = [];

  for (const profile of profiles) {
    const code = profile.code === "harness" ? "harness" : profile.code === "gallops" ? "gallops" : null;
    const storedName = text(profile.horse_name, 100);
    const key = text(profile.horse_key, 160);
    if (!code || !storedName || !key) continue;
    if (fold(storedName) !== fold(name) && key !== horseKey(name, code)) continue;

    const details = profile.details;
    const career = careerFromDetails(details);
    const sire = text(profile.sire) ?? career?.sire ?? null;
    const dam = text(profile.dam) ?? career?.dam ?? null;
    const matched = parentMatchOf(ownerSire, ownerDam, sire, dam);
    if (!matched) continue;

    const stored = await storedStartCount(key);
    const sources = profileSources(details);
    const equibaseDerived = sources.includes("equibase");
    const starts = career?.starts ?? (stored.storedStarts || null);
    const stats = starts
      ? presentStoredCareer({
          starts,
          wins: career?.wins ?? 0,
          places: career?.places ?? 0,
          shows: career?.shows ?? 0,
          earnings: equibaseDerived ? null : usdCareerPrize(profile.career_prize),
          storedStarts: stored.storedStarts,
          earningsFromPrize: true,
          equibaseDerived,
        })
      : null;

    candidates.push({
      name: storedName,
      code,
      key,
      sire,
      dam,
      sex: text(profile.sex, 40) ?? career?.sex ?? null,
      trainer: trainerFromDetails(details),
      foaledYear: foaledYearFromDetails(details),
      lastDate: text(profile.last_date, 10) ?? stored.lastDate,
      runnerId: int(profile.runner_id) ?? career?.runnerId ?? null,
      parentMatch: matched,
      stats: stats
        ? {
            starts: stats.starts,
            wins: stats.wins,
            places: stats.places,
            shows: stats.shows,
            earnings: stats.earnings,
            partial: stats.partial,
            label: stats.partial ? "partial" : "stored",
          }
        : null,
    });
    if (candidates.length >= CANDIDATE_CAP) break;
  }

  const rank = { both: 0, sire: 1, dam: 2, name: 3 };
  candidates.sort((a, b) => rank[a.parentMatch] - rank[b.parentMatch] || a.code.localeCompare(b.code));
  return { linked: false, formfavKey: null, candidates };
}
