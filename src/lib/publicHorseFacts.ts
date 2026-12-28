/**
 * Stored public facts for a race-data or racing horse. Nothing here is invented:
 * a field that is not already on file stays null. Race purse is never used as
 * that horse's earnings.
 */
import { supabase } from "./supabase";
import { horseKey } from "./formFavIndex";
import { schemaMissing } from "./schemaGap";

type Row = Record<string, unknown>;

export type StoredPublicHorseFacts = {
  breed: string | null;
  sex: string | null;
  age: number | null;
  foalYear: number | null;
  color: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  trainer: string | null;
  about: string | null;
};

const ABOUT_KEYS = ["about", "bio", "description", "summary", "comment", "comments", "profile"];

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function yearOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1980 && value <= 2100) return value;
  const raw = text(value, 20);
  if (!raw) return null;
  const year = raw.match(/\b(19|20)\d{2}\b/);
  if (!year) return null;
  const n = Number(year[0]);
  return n >= 1980 && n <= 2100 ? n : null;
}

function ageFromYear(year: number | null, now = new Date()): number | null {
  if (year == null) return null;
  const age = now.getUTCFullYear() - year;
  return age >= 0 && age <= 40 ? age : null;
}

function asObject(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

/** Real stored public prose only. Objects, numbers, and empty strings stay null. */
export function aboutFromStored(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.replace(/\s+/g, " ").trim();
    if (trimmed.length < 20 || trimmed.length > 1200) return null;
    if (!/[A-Za-z]/.test(trimmed)) return null;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return null;
    return trimmed;
  }
  const obj = asObject(value);
  if (!obj) return null;
  for (const key of ABOUT_KEYS) {
    const found = aboutFromStored(obj[key]);
    if (found) return found;
  }
  const runner = asObject(obj.runner);
  if (runner) {
    for (const key of ABOUT_KEYS) {
      const found = aboutFromStored(runner[key]);
      if (found) return found;
    }
  }
  return null;
}

function detailText(details: unknown, keys: string[], max = 120): string | null {
  const obj = asObject(details);
  if (!obj) return null;
  for (const key of keys) {
    const found = text(obj[key], max);
    if (found) return found;
  }
  const runner = asObject(obj.runner);
  if (runner) {
    for (const key of keys) {
      const found = text(runner[key], max);
      if (found) return found;
    }
  }
  return null;
}

function detailYear(details: unknown): number | null {
  const obj = asObject(details);
  if (!obj) return null;
  return (
    yearOf(obj.foaledYear) ??
    yearOf(obj.foaled_year) ??
    yearOf(obj.year) ??
    yearOf(obj.foalingDate) ??
    yearOf(obj.foaled) ??
    yearOf(asObject(obj.runner)?.foaledYear) ??
    yearOf(asObject(obj.runner)?.foalingDate) ??
    yearOf(asObject(obj.runner)?.age) ??
    null
  );
}

export function ratesFromRecord(starts: number | null | undefined, wins: number | null | undefined, places: number | null | undefined, shows: number | null | undefined) {
  if (!starts || starts < 1) return { winRate: null as number | null, inTheMoneyPct: null as number | null };
  const winCount = wins ?? 0;
  const top3 = winCount + (places ?? 0) + (shows ?? 0);
  return {
    winRate: Math.round((winCount / starts) * 10000) / 10000,
    inTheMoneyPct: Math.round((top3 / starts) * 10000) / 100,
  };
}

/** Horse earnings only. A race purse is ignored even when it is the only money on the row. */
export function horseEarningsFromStored(row: { earnings?: unknown; earnings_cents?: unknown; prize?: unknown; details?: unknown }): number | null {
  const cents = typeof row.earnings_cents === "number" && Number.isFinite(row.earnings_cents) ? row.earnings_cents : null;
  if (cents != null && cents >= 0) return Math.round(cents / 100);
  const direct = moneyNumber(row.earnings) ?? moneyNumber(row.prize);
  if (direct != null) return direct;
  const details = asObject(row.details);
  if (!details) return null;
  return moneyNumber(details.earnings) ?? moneyNumber(details.prize) ?? moneyNumber(details.prizeMoney) ?? moneyNumber(details.horseEarnings);
}

function moneyNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.round(value);
  if (typeof value !== "string") return null;
  const digits = value.replace(/[^0-9.]/g, "");
  if (!digits) return null;
  const n = Number(digits);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) {
      if (!schemaMissing(error)) return null;
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function breedLabel(value: unknown, code?: string | null): string | null {
  const raw = text(value, 40);
  if (raw) {
    const key = raw.toLowerCase();
    if (key === "thoroughbred" || key === "tb") return "Thoroughbred";
    if (key === "quarter_horse" || key === "qh" || key === "quarter horse") return "Quarter Horse";
    if (key === "harness" || key === "standardbred") return "Standardbred";
    return raw;
  }
  if (code === "harness") return "Standardbred";
  // gallops holds Thoroughbreds and Quarter Horses. With no stored breed the
  // breed stays unknown here; the history read infers it from race evidence.
  return null;
}

export async function loadStoredPublicHorseFacts(code: string, name: string): Promise<StoredPublicHorseFacts> {
  const empty: StoredPublicHorseFacts = {
    breed: breedLabel(null, code),
    sex: null,
    age: null,
    foalYear: null,
    color: null,
    sire: null,
    dam: null,
    damSire: null,
    trainer: null,
    about: null,
  };
  const key = horseKey(name, code);
  const [profile, racing, saved, entry] = await Promise.all([
    quiet<Row>(() => supabase.from("formfav_horse_profiles").select("sex,sire,dam,details,horse_name").eq("horse_key", key).maybeSingle()),
    quiet<Row[]>(() => supabase.from("racing_horses").select("name,breed,sex,foaled_year,color,sire,dam,dam_sire").ilike("name", name).limit(5)),
    quiet<Row>(() => supabase.from("stayblz_horses").select("sex,foaled_year,sire,dam,trainer").eq("horse_key", key).maybeSingle()),
    quiet<Row[]>(() =>
      supabase.from("formfav_entries").select("age,sex,sire,dam,trainer_name,details,horse_name").eq("horse_key", key).limit(20),
    ),
  ]);
  const racingMatch = (racing ?? []).filter((row) => fold(String(row.name ?? "")) === fold(name));
  const racingHorse = racingMatch.length === 1 ? racingMatch[0] : null;
  const entries = (entry ?? []).filter((row) => !row.horse_name || fold(String(row.horse_name)) === fold(name));
  const latestEntry = entries[0] ?? null;
  const details = profile?.details ?? latestEntry?.details ?? null;
  const foalYear =
    (typeof racingHorse?.foaled_year === "number" ? racingHorse.foaled_year : null) ??
    (typeof saved?.foaled_year === "number" ? saved.foaled_year : null) ??
    detailYear(details) ??
    detailYear(latestEntry?.details);
  const age =
    ageFromYear(foalYear) ??
    (typeof latestEntry?.age === "number" && latestEntry.age >= 1 && latestEntry.age <= 40 ? latestEntry.age : null);
  return {
    breed: breedLabel(racingHorse?.breed, code),
    sex: text(racingHorse?.sex, 20) ?? text(profile?.sex, 20) ?? text(saved?.sex, 20) ?? text(latestEntry?.sex, 20) ?? detailText(details, ["sex"], 20),
    age,
    foalYear,
    color: text(racingHorse?.color, 40) ?? detailText(details, ["color", "colour"], 40) ?? detailText(latestEntry?.details, ["color", "colour"], 40),
    sire: text(racingHorse?.sire) ?? text(profile?.sire) ?? text(saved?.sire) ?? text(latestEntry?.sire) ?? detailText(details, ["sire"]),
    dam: text(racingHorse?.dam) ?? text(profile?.dam) ?? text(saved?.dam) ?? text(latestEntry?.dam) ?? detailText(details, ["dam"]),
    damSire:
      text(racingHorse?.dam_sire) ??
      detailText(details, ["damSire", "dam_sire", "damsire", "sireOfDam", "broodmareSire"]) ??
      detailText(latestEntry?.details, ["damSire", "dam_sire", "damsire", "sireOfDam"]),
    trainer: text(saved?.trainer) ?? text(latestEntry?.trainer_name) ?? detailText(details, ["trainer", "trainerName"]),
    about: aboutFromStored(details) ?? aboutFromStored(latestEntry?.details),
  };
}
