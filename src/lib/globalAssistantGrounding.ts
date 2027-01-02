/**
 * Live Stayblz lookups for the global assistant.
 * Reads published stallions, named horses, upcoming entries, weekend stakes,
 * Claim Game rows, and the selected barn only. Supreme Q Racing and LG Racing
 * stay separate.
 */
import { supabase } from "./supabase";
import { APP_ZONE, utahToday } from "./appTime";
import { lookupHorseRace } from "./globalAssistantRacing";
import { hasIndexedDays, overview } from "./formFavIndex";
import { mappedTrackAliasEntries } from "./hrnRaceMoney";
import { canonicalTrack } from "./trackNames";
import { peekPublishedStallionRows } from "./stallionDirectoryLoad";
import { withDatabaseDeadline } from "./dbGate";
import { assistantDirectoryLookupMs, assistantLookupMs, boundLookup } from "./globalAssistantTimeouts";
import type { AssistantAccountContext } from "./globalAssistantContext";

type Row = Record<string, unknown>;

export type DirectoryAskFacts = {
  asked: boolean;
  breed: string;
  feeMax: number | null;
  speed: boolean;
  publicMatchCount: number;
};

export type LiveStayblzFacts = {
  horses: Record<string, unknown>[];
  stallions: Record<string, unknown>[];
  publicStallions: Record<string, unknown>[];
  ownedStallions: Record<string, unknown>[];
  directory: DirectoryAskFacts | null;
  races: Record<string, unknown>[];
  weekendStakes: Record<string, unknown>[];
  claimGame: Record<string, unknown>[];
  barn: Record<string, unknown> | null;
};

const NAME_CAP = 6;
const STALLION_COLS = "id,name,breed,farm,location,region,fee_cents,status,registration,registry,highlights,owner_id";
const PUBLIC_STALLION_CACHE_MS = 30_000;
const PUBLIC_STALLION_LIMIT = 80;
let publicStallionCache: { at: number; rows: Row[] } | null = null;
let publicStallionLoad: Promise<Row[]> | null = null;

function text(value: unknown, max = 120) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Case, punctuation, apostrophes, and spacing folded for stallion-name matching. */
export function foldStallionName(value: string) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[''`´’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const COMPARISON_NOISE = /^(pros?|cons?|compare|comparison|versus|vs|stallions?|table|columns?|and|or|the|a|an)$/i;

/** Names from a comma or "and" stallion comparison, with Pros/Cons column text removed. */
export function parseStallionComparisonNames(message: string) {
  const cleaned = String(message ?? "")
    .replace(/\bpros?\s*\/\s*cons?\b/gi, " ")
    .replace(/\bmarkdown table\b[\s\S]*$/i, " ")
    .replace(/\bcolumns?\b[\s\S]*$/i, " ")
    .replace(/[?!]+/g, " ");
  const names: string[] = [];
  for (const part of cleaned.split(/,|\band\b|\bvs\.?\b|\bversus\b/i)) {
    const name = part
      .replace(/\b(pros?|cons?|compare|comparison|versus|vs\.?|stallions?)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!name || name.length < 3 || COMPARISON_NOISE.test(name)) continue;
    if (!/[A-Za-z]/.test(name)) continue;
    if (!names.some((row) => foldStallionName(row) === foldStallionName(name))) names.push(name);
  }
  return names.slice(0, 6);
}

export function stallionNamesMatch(left: string, right: string) {
  const a = foldStallionName(left);
  const b = foldStallionName(right);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

async function quiet<T>(
  read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>,
) {
  try {
    const result = await read();
    if (result.error) return null;
    return result.data;
  } catch {
    return null;
  }
}

export function assistantNowFacts(now = new Date()) {
  const today = utahToday(now);
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, weekday: "long" }).format(now);
  const label = new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(now);
  const month = Number(today.slice(5, 7));
  return {
    today,
    weekday,
    label,
    zone: APP_ZONE,
    seasonYear: Number(today.slice(0, 4)),
    breedingSeason: month >= 2 && month <= 7 ? "northern breeding season" : "outside the main northern breeding season",
  };
}

/** Stayblz Stallion Directory, Stayblz stallion listings, or Stayblz breeding recommendations only. */
export function wantsStayblzStallionDirectory(message: string) {
  const text = message.toLowerCase();
  if (/\bstayblz stallion directory\b/.test(text)) return true;
  if (/\bstallion directory\b/.test(text)) return true;
  if (/\bstayblz\b/.test(text) && /\bstallion listings?\b/.test(text)) return true;
  if (/\bstayblz\b/.test(text) && /\b(recommend(?:ation|ed|s)?)\b/.test(text) && /\bstallions?\b/.test(text)) return true;
  if (/\bstayblz\b/.test(text) && /\bstallions?\b/.test(text) && /\b(listed|listing|published|directory)\b/.test(text)) return true;
  if (/\brecommend/.test(text) && /\bstallions?\b/.test(text)) return true;
  return false;
}

export function parseStallionAsk(message: string) {
  const fee = message.match(/\b(?:under|below|less than|up to|max(?:imum)?)\s*\$?\s*([\d,]+)\b/i) ?? message.match(/\$\s*([\d,]+)/);
  const feeMax = fee ? Number(String(fee[1]).replace(/,/g, "")) : null;
  const breed = /\bthoroughbreds?\b/i.test(message)
    ? "thoroughbred"
    : /\bquarter horses?\b|\bqh\b/i.test(message)
      ? "quarter_horse"
      : "";
  const sprint = /\bsprint/i.test(message);
  const speed = sprint || /\bspeed(?:-oriented)?\b/i.test(message);
  const route = /\broute|distance|stayer/i.test(message);
  const directory = wantsStayblzStallionDirectory(message);
  return {
    directory,
    feeMax: feeMax && feeMax > 0 ? feeMax : null,
    breed,
    sprint,
    speed,
    route,
  };
}

export function clearAssistantPublishedStallionCache() {
  publicStallionCache = null;
  publicStallionLoad = null;
}

function publicStallionCacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
}

export function extractLookupNames(message: string, context: AssistantAccountContext) {
  const names: string[] = [];
  const add = (value: string) => {
    const name = text(value, 80);
    if (!name || names.some((row) => fold(row) === fold(name))) return;
    names.push(name);
  };
  const hay = message.toLowerCase();
  for (const horse of context.horses) if (hay.includes(horse.name.toLowerCase())) add(horse.name);
  for (const stallion of context.stallions) if (hay.includes(stallion.name.toLowerCase())) add(stallion.name);
  for (const match of message.matchAll(/"([^"]{2,80})"|'([^']{2,80})'/g)) add(match[1] || match[2] || "");
  const labeled = message.match(/\b(?:stallion|sire|horse|mare|filly|colt|gelding)\s+([A-Z][\w'’.-]*(?:\s+[A-Z][\w'’.-]*){0,3})/);
  if (labeled?.[1]) add(labeled[1]);
  for (const match of message.matchAll(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})\b/g)) add(match[1] ?? "");
  return names.slice(0, NAME_CAP);
}

function stallionFact(row: Row, source: string) {
  const stallionName = text(row.name, 80);
  if (!stallionName) return null;
  return {
    name: stallionName,
    breed: text(row.breed, 40) || null,
    farm: text(row.farm, 80) || null,
    location: text(row.location, 80) || null,
    region: text(row.region, 12) || null,
    studFee: row.fee_cents == null ? null : Number(row.fee_cents) / 100,
    registry: text(row.registry, 40) || null,
    registration: text(row.registration, 40) || null,
    highlights: Array.isArray(row.highlights) ? row.highlights.map((item) => text(item, 80)).filter(Boolean).slice(0, 4) : [],
    path: `/stallions/${text(row.id, 80)}`,
    source,
    owned: source === "Owned stallion",
  };
}

function sprintScore(row: Record<string, unknown>) {
  const hay = `${Array.isArray(row.highlights) ? row.highlights.join(" ") : row.highlights ?? ""} ${row.farm ?? ""} ${row.name ?? ""}`.toLowerCase();
  return /\bsprint|speed|6f|5f|6\.5f/.test(hay) ? 1 : 0;
}

function matchesDirectoryAsk(row: Row, ask: ReturnType<typeof parseStallionAsk>) {
  if (text(row.status, 20) && text(row.status, 20) !== "published") return false;
  if (ask.breed && fold(text(row.breed, 40)) !== ask.breed) return false;
  if (ask.feeMax && (row.fee_cents == null || Number(row.fee_cents) > ask.feeMax * 100)) return false;
  return true;
}

function rankDirectoryRows(rows: Record<string, unknown>[], speed: boolean) {
  const ranked = speed ? [...rows].sort((a, b) => sprintScore(b) - sprintScore(a) || Number(a.studFee ?? 1e12) - Number(b.studFee ?? 1e12)) : rows;
  return ranked.slice(0, 6);
}

async function loadPublishedStallionRows(signal: AbortSignal) {
  const hangMs = process.env.NODE_ENV === "test" ? Number(process.env.ASSISTANT_STALLION_LOOKUP_HANG_MS) : 0;
  if (Number.isFinite(hangMs) && hangMs > 0) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, hangMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  const cacheOn = publicStallionCacheOn();
  if (cacheOn && publicStallionCache && Date.now() - publicStallionCache.at < PUBLIC_STALLION_CACHE_MS) {
    return publicStallionCache.rows;
  }
  const peeked = peekPublishedStallionRows();
  if (peeked) return peeked;
  if (publicStallionLoad) return publicStallionLoad;
  const work = (async () => {
    const rows =
      ((await quiet<Row[]>(() =>
        supabase
          .from("stallions")
          .select(STALLION_COLS)
          .eq("status", "published")
          .order("fee_cents", { ascending: true, nullsFirst: false })
          .limit(PUBLIC_STALLION_LIMIT)
          .abortSignal(signal),
      )) ?? []) as Row[];
    if (cacheOn) publicStallionCache = { at: Date.now(), rows };
    return rows;
  })();
  publicStallionLoad = work.finally(() => {
    publicStallionLoad = null;
  });
  return publicStallionLoad;
}

export function stallionComparisonAsk(message: string) {
  const text = String(message ?? "");
  const named = parseStallionComparisonNames(text);
  const titled = (text.match(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3}\b/g) ?? []).length;
  return (named.length >= 2 || titled >= 2) && (/\b(pros?\s*\/\s*cons?|compare|comparison|versus|vs\.?)\b/i.test(text) || (/\bpros?\b/i.test(text) && /\bcons?\b/i.test(text)));
}

function matchPublishedStallions(published: Row[], names: string[]) {
  const found: Record<string, unknown>[] = [];
  for (const name of names) {
    const exact = published.filter((row) => foldStallionName(text(row.name, 80)) === foldStallionName(name));
    const pool = exact.length ? exact : published.filter((row) => stallionNamesMatch(text(row.name, 80), name));
    for (const row of pool) {
      const fact = stallionFact(row, "Stayblz Stallion Directory");
      if (fact && !found.some((item) => foldStallionName(String(item.name ?? "")) === foldStallionName(String(fact.name)))) found.push(fact);
    }
  }
  return found.slice(0, 6);
}

async function lookupPublishedStallionsByName(names: string[], signal: AbortSignal) {
  const found: Row[] = [];
  for (const name of names) {
    const words = foldStallionName(name).split(" ").filter((word) => word.length >= 3);
    const like = words.length ? `%${words.join("%")}%` : `%${name.replace(/[%_]/g, "")}%`;
    const rows =
      ((await quiet<Row[]>(() =>
        supabase
          .from("stallions")
          .select(STALLION_COLS)
          .eq("status", "published")
          .ilike("name", like)
          .limit(12)
          .abortSignal(signal),
      )) ?? []) as Row[];
    for (const row of rows) {
      if (!found.some((item) => String(item.id ?? "") === String(row.id ?? ""))) found.push(row);
    }
  }
  return found;
}

export async function loadPublishedStallions(names: string[], signal: AbortSignal) {
  if (!names.length) return [] as Record<string, unknown>[];
  const peeked = peekPublishedStallionRows();
  if (peeked?.length) {
    const matched = matchPublishedStallions(peeked as Row[], names);
    if (matched.length) return matched;
  }
  const namedRows = await lookupPublishedStallionsByName(names, signal);
  if (namedRows.length) return matchPublishedStallions(namedRows, names);
  const published = await loadPublishedStallionRows(signal);
  return matchPublishedStallions(published, names);
}

async function loadDirectoryMatches(message: string, signal: AbortSignal) {
  const ask = parseStallionAsk(message);
  if (!ask.directory) return [] as Record<string, unknown>[];
  const published = await loadPublishedStallionRows(signal);
  const rows = published
    .filter((row) => matchesDirectoryAsk(row, ask))
    .map((row) => stallionFact(row, "Stayblz Stallion Directory"))
    .filter((row): row is NonNullable<typeof row> => !!row);
  return rankDirectoryRows(rows, ask.speed);
}

async function loadOwnedStallions(userId: string, signal: AbortSignal) {
  const rows = ((await quiet<Row[]>(() =>
    supabase
      .from("stallions")
      .select(STALLION_COLS)
      .eq("owner_id", userId)
      .order("updated_at", { ascending: false })
      .limit(12)
      .abortSignal(signal),
  )) ?? [])
    .map((row) => stallionFact(row, "Owned stallion"))
    .filter((row): row is NonNullable<typeof row> => !!row);
  return rows;
}

function weekendDates(today: string) {
  const start = new Date(`${today}T12:00:00Z`);
  const day = start.getUTCDay();
  const saturday = new Date(start);
  if (day === 0) saturday.setUTCDate(start.getUTCDate() - 1);
  else if (day !== 6) saturday.setUTCDate(start.getUTCDate() + (6 - day));
  const sunday = new Date(saturday);
  sunday.setUTCDate(saturday.getUTCDate() + 1);
  const iso = (value: Date) => value.toISOString().slice(0, 10);
  return { saturday: iso(saturday), sunday: iso(sunday) };
}

const SHORT_TRACK_ALIASES = new Set(["sa", "gp", "cd", "kee", "sar", "dmr", "prx"]);

export function namedTrackInMessage(message: string) {
  const hay = ` ${fold(message).replace(/[^a-z0-9]+/g, " ")} `;
  const aliases = mappedTrackAliasEntries()
    .filter(([alias]) => alias.length >= 4 || SHORT_TRACK_ALIASES.has(alias) || alias.includes(" "))
    .sort((left, right) => right[0].length - left[0].length);
  for (const [alias, slug] of aliases) {
    const token = fold(alias).replace(/[^a-z0-9]+/g, " ");
    if (!token) continue;
    if (hay.includes(` ${token} `)) return slug;
  }
  return null;
}

export function weekendStakesMatchNamedTrack(track: unknown, namedTrack: string | null) {
  if (!namedTrack) return true;
  const canon = canonicalTrack(typeof track === "string" ? track : "");
  if (canon?.key === namedTrack) return true;
  const mapped = typeof track === "string" ? canonicalTrack(track) : null;
  return mapped?.key === namedTrack;
}

function askedStakesBreed(message: string) {
  if (/\bthoroughbreds?\b|\btb\b/i.test(message)) return "TB";
  if (/\bquarter horses?\b|\bqh\b|\baqha\b/i.test(message)) return "QH";
  return null;
}

function askedStakesAge(message: string) {
  const match = message.match(/\b([2-9]|two|three|four)[-\s]?year[-\s]?olds?\b/i) ?? message.match(/\b([2-9])\s*yos?\b/i);
  if (!match) return null;
  const raw = match[1].toLowerCase();
  if (raw === "two") return 2;
  if (raw === "three") return 3;
  if (raw === "four") return 4;
  return Number(raw);
}

function askedStakesSex(message: string) {
  if (/\bfillies\b/i.test(message) && !/\bmares\b/i.test(message)) return "Fillies";
  if (/\bmares\b/i.test(message) && !/\bfillies\b/i.test(message)) return "Mares";
  if (/\bfillies\b/i.test(message) && /\bmares\b/i.test(message)) return "Fillies & Mares";
  if (/\bcolts\b/i.test(message)) return "Colts";
  return null;
}

function raceAgeYears(row: Record<string, unknown>) {
  const hay = `${row.raceName ?? ""} ${row.raceClass ?? ""} ${row.conditions ?? ""}`.toLowerCase();
  if (/\b(2[-\s]?yos?|two[-\s]?year|juvenile)\b/.test(hay)) return 2;
  if (/\b(3[-\s]?yos?|three[-\s]?year)\b/.test(hay)) return 3;
  if (/\b(4[-\s]?yos?|four[-\s]?year)\b/.test(hay)) return 4;
  return null;
}

export function filterWeekendStakesForMessage(rows: Record<string, unknown>[], message: string) {
  const named = namedTrackInMessage(message);
  const breed = askedStakesBreed(message);
  const age = askedStakesAge(message);
  const sex = askedStakesSex(message);
  return rows.filter((row) => {
    if (named && !weekendStakesMatchNamedTrack(row.track, named)) return false;
    if (breed && String(row.breed ?? "") !== breed) return false;
    if (age != null) {
      const raceAge = raceAgeYears(row);
      if (raceAge != null && raceAge !== age) return false;
      if (raceAge == null && age === 2 && !/\b(2|two|juvenile)\b/i.test(`${row.raceName ?? ""} ${row.raceClass ?? ""}`)) return false;
    }
    if (sex) {
      const restriction = String(row.sexRestriction ?? "");
      const hay = `${row.raceName ?? ""} ${row.raceClass ?? ""} ${restriction}`.toLowerCase();
      if (sex === "Fillies" && restriction && restriction !== "Fillies" && restriction !== "Fillies & Mares" && !/\bfill/.test(hay)) return false;
      if (sex === "Mares" && restriction && restriction !== "Mares" && restriction !== "Fillies & Mares" && !/\bmares?\b/.test(hay)) return false;
      if (sex === "Fillies & Mares" && restriction && restriction !== "Fillies" && restriction !== "Mares" && restriction !== "Fillies & Mares" && !/\b(fill|mare)/.test(hay)) return false;
      if (sex === "Colts" && restriction && restriction !== "Colts" && restriction !== "Colts & Geldings" && !/\bcolts?\b/.test(hay)) return false;
    }
    return true;
  });
}

export function tidyStakesRaceName(name: unknown) {
  return String(name ?? "")
    .replace(/\s+/g, " ")
    .replace(/\bS\.\s*Stakes(?:\s+S\.\s*Stakes)+\b/gi, "S. Stakes")
    .replace(/\bStakes(?:\s+Stakes)+\b/gi, "Stakes")
    .trim();
}

function addIsoDays(today: string, days: number) {
  const start = new Date(`${today}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() + days);
  return start.toISOString().slice(0, 10);
}

export function stakesWindowForMessage(message: string, today = utahToday()) {
  const next = message.match(/\bnext\s+(\d{1,2})\s+days?\b/i);
  if (next) {
    const days = Math.min(14, Math.max(1, Number(next[1])));
    return { from: today, to: addIsoDays(today, days - 1), label: `the next ${days} days`, weekendOnly: false };
  }
  if (/\bthis weekend\b/i.test(message)) {
    const weekend = weekendDates(today);
    return { from: weekend.saturday < today ? today : weekend.saturday, to: weekend.sunday, label: "this weekend", weekendOnly: true };
  }
  if (/\b(stakes|graded|purse|schedule)\b/i.test(message)) {
    return { from: today, to: addIsoDays(today, 6), label: "the next 7 days", weekendOnly: false };
  }
  const weekend = weekendDates(today);
  return { from: weekend.saturday < today ? today : weekend.saturday, to: weekend.sunday, label: "this weekend", weekendOnly: true };
}

function breedForStakesRace(race: { code?: string | null; track?: string | null; raceName?: string | null }) {
  const hay = `${race.track ?? ""} ${race.raceName ?? ""} ${race.code ?? ""}`.toLowerCase();
  if (/\b(quarter horse|aqha|qh|los alamitos|losalamitos|remington|lone star)\b/.test(hay)) return "QH";
  return "TB";
}

function loadWeekendStakes(message: string) {
  if (!/\b(stakes|weekend|graded|purse|schedule)\b/i.test(message) || !hasIndexedDays()) return [] as Record<string, unknown>[];
  try {
    const today = utahToday();
    const window = stakesWindowForMessage(message, today);
    const board = overview({ codes: ["gallops", "harness"], countries: ["us"] });
    const seen = new Set<string>();
    const rows: Record<string, unknown>[] = [];
    for (const race of board.stakes?.upcoming ?? []) {
      if (!race.date || race.date < window.from || race.date > window.to) continue;
      const raceName = tidyStakesRaceName(race.raceName);
      const key = `${race.date}|${fold(String(race.track ?? ""))}|${fold(raceName)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        date: race.date,
        track: race.track,
        raceName,
        raceNumber: race.raceNumber,
        raceClass: race.raceClass,
        purse: race.purseFormatted,
        breed: breedForStakesRace({ ...race, raceName }),
        sexRestriction: race.sexRestriction ?? null,
        source: "Stayblz Data",
      });
    }
    return filterWeekendStakesForMessage(rows, message).slice(0, 24);
  } catch {
    return [];
  }
}

async function loadClaimGame(names: string[], message: string, signal: AbortSignal) {
  if (!/\bclaim/i.test(message)) return [] as Record<string, unknown>[];
  const found: Record<string, unknown>[] = [];
  const keys = names.map(fold).filter(Boolean);
  if (!keys.length) return found;
  const settled = await Promise.allSettled(
    keys.map((key) =>
      quiet<Row[]>(() =>
        supabase
          .from("claim_game_value_entries")
          .select("horse_name,sex,sire,dam,trainer,record_text,earnings_usd,race_date,track_name,name_key")
          .eq("name_key", key)
          .order("race_date", { ascending: false })
          .limit(3)
          .abortSignal(signal),
      ),
    ),
  );
  for (const item of settled) {
    if (item.status !== "fulfilled") continue;
    for (const row of item.value ?? []) {
      found.push({
        horse: text(row.horse_name, 80),
        sire: text(row.sire, 80) || null,
        dam: text(row.dam, 80) || null,
        trainer: text(row.trainer, 80) || null,
        record: text(row.record_text, 80) || null,
        earningsUsd: row.earnings_usd == null ? null : Number(row.earnings_usd),
        raceDate: text(row.race_date, 20) || null,
        track: text(row.track_name, 80) || null,
        source: "Stayblz Claim Game",
      });
    }
  }
  return found.slice(0, 6);
}

async function loadBarnSnapshot(userId: string, stableId: string | null, context: AssistantAccountContext, signal: AbortSignal) {
  const managed = context.stables.filter((row) => row.role === "owner" || row.role === "manager");
  if (!managed.length) return null;
  if (!stableId) {
    if (managed.length > 1) {
      return {
        selected: null,
        barns: managed.map((row) => ({ name: row.name, role: row.role })),
        note: "More than one barn is on this account. Choose a barn before reading clients, invoices, or barn horses so Supreme Q Racing and LG Racing stay separate.",
      };
    }
    stableId = managed[0]?.id ?? null;
  }
  const barn = managed.find((row) => row.id === stableId) ?? context.stables.find((row) => row.id === stableId);
  if (!barn) return { selected: null, note: "That barn is not on this account." };
  const membership = await quiet<Row>(() =>
    supabase.from("stable_memberships").select("role").eq("stable_id", barn.id).eq("user_id", userId).abortSignal(signal).maybeSingle(),
  );
  if (!membership) return { selected: barn.name, note: "Barn Office reads need a membership on the selected barn." };
  const [clients, invoices, horses] = await Promise.all([
    quiet<Row[]>(() => supabase.from("billing_clients").select("id,name").eq("stable_id", barn.id).eq("archived", false).limit(20).abortSignal(signal)),
    quiet<Row[]>(() => supabase.from("billing_invoices").select("id,number,status,due_on").eq("stable_id", barn.id).eq("issuer", "stable").eq("status", "open").limit(12).abortSignal(signal)),
    quiet<Row[]>(() => supabase.from("member_horses").select("id,inventory").eq("stable_id", barn.id).limit(20).abortSignal(signal)),
  ]);
  return {
    selected: barn.name,
    role: barn.role,
    clients: (clients ?? []).map((row) => text(row.name, 80)).filter(Boolean),
    openInvoices: (invoices ?? []).map((row) => ({ number: text(row.number, 40) || null, dueOn: text(row.due_on, 20) || null })),
    horses: (horses ?? [])
      .map((row) => {
        const inventory = row.inventory && typeof row.inventory === "object" ? (row.inventory as Row) : {};
        return text(inventory.horseName ?? inventory.name, 80);
      })
      .filter(Boolean),
  };
}

function wantsBarn(message: string, route: string) {
  return /\/workspace\/billing|\/inventory/.test(route) || /\b(barn|invoice|client|bill|stable|inventory)\b/i.test(message);
}

function wantsRaceLookup(message: string) {
  return /\b(runs?|running|race|entered|post time|stakes)\b/i.test(message);
}

function wantsWeekendStakes(message: string) {
  return /\b(stakes|weekend|graded|purse|schedule)\b/i.test(message);
}

function emptyFacts(): LiveStayblzFacts {
  return {
    horses: [],
    stallions: [],
    publicStallions: [],
    ownedStallions: [],
    directory: null,
    races: [],
    weekendStakes: [],
    claimGame: [],
    barn: null,
  };
}

export function emptyLiveStayblzFacts() {
  return emptyFacts();
}

export async function loadLiveStayblzFacts(input: {
  userId: string;
  message: string;
  context: AssistantAccountContext;
  stableId: string | null;
  route?: string;
  signal?: AbortSignal;
}): Promise<LiveStayblzFacts> {
  const lookupMs = assistantLookupMs();
  return withDatabaseDeadline(lookupMs, async () => {
    const comparisonNames = stallionComparisonAsk(input.message) ? parseStallionComparisonNames(input.message) : [];
    const names = [...extractLookupNames(input.message, input.context)];
    for (const name of comparisonNames) {
      if (!names.some((row) => foldStallionName(row) === foldStallionName(name))) names.push(name);
    }
    const ask = parseStallionAsk(input.message);
    const horseFacts = input.context.horses
      .filter((horse) => names.some((name) => fold(name) === fold(horse.name)) || input.message.toLowerCase().includes(horse.name.toLowerCase()))
      .slice(0, 6)
      .map((horse) => ({
        name: horse.name,
        breed: horse.breed,
        sire: horse.sire,
        registry: horse.registry,
        registrationNumber: horse.registrationNumber,
        path: horse.path,
        source: "My horses",
      }));
    const directoryAsk = ask.directory;
    const comparisonAsk = stallionComparisonAsk(input.message);
    const namedAsk = names.length > 0 || comparisonNames.length > 0;
    const directoryMs = assistantDirectoryLookupMs();
    const raceAsk = wantsRaceLookup(input.message) && namedAsk && !directoryAsk;
    const claimAsk = /\bclaim/i.test(input.message);
    const barnAsk = wantsBarn(input.message, input.route ?? input.context.page.route);
    const settled = await Promise.allSettled([
      (directoryAsk || comparisonAsk) && namedAsk
        ? boundLookup((signal) => loadPublishedStallions(names, input.signal ?? signal), [] as Record<string, unknown>[], directoryMs)
        : Promise.resolve([] as Record<string, unknown>[]),
      directoryAsk
        ? boundLookup((signal) => loadDirectoryMatches(input.message, input.signal ?? signal), [] as Record<string, unknown>[], directoryMs)
        : Promise.resolve([] as Record<string, unknown>[]),
      directoryAsk
        ? boundLookup((signal) => loadOwnedStallions(input.userId, input.signal ?? signal), [] as Record<string, unknown>[], directoryMs)
        : Promise.resolve([] as Record<string, unknown>[]),
      raceAsk
        ? boundLookup(
            async () =>
              Promise.all(
                names.slice(0, 3).map(async (name) => {
                  const found = await lookupHorseRace(name);
                  return {
                    asked: name,
                    horse: found.horseName || name,
                    found: found.found,
                    upcoming: found.upcoming,
                    path: found.profilePath,
                    source: "Stayblz Race Watch",
                  };
                }),
              ),
            [] as Record<string, unknown>[],
            lookupMs,
          )
        : Promise.resolve([] as Record<string, unknown>[]),
      claimAsk
        ? boundLookup((signal) => loadClaimGame(names, input.message, input.signal ?? signal), [] as Record<string, unknown>[], lookupMs)
        : Promise.resolve([] as Record<string, unknown>[]),
      barnAsk
        ? boundLookup((signal) => loadBarnSnapshot(input.userId, input.stableId, input.context, input.signal ?? signal), null, lookupMs)
        : Promise.resolve(null),
    ]);
    const namedStallions = settled[0].status === "fulfilled" ? settled[0].value : [];
    const directory = settled[1].status === "fulfilled" ? settled[1].value : [];
    const ownedStallions = settled[2].status === "fulfilled" ? settled[2].value : [];
    const races = settled[3].status === "fulfilled" ? settled[3].value : [];
    const claimGame = settled[4].status === "fulfilled" ? settled[4].value : [];
    const barn = settled[5].status === "fulfilled" ? settled[5].value : null;
    const stallions = [...directory];
    for (const row of namedStallions) {
      if (!stallions.some((item) => fold(String(item.name ?? "")) === fold(String(row.name ?? "")))) stallions.push(row);
    }
    return {
      horses: horseFacts,
      stallions: stallions.slice(0, 8),
      publicStallions: directory.slice(0, 8),
      ownedStallions: ownedStallions.slice(0, 8),
      directory: directoryAsk
        ? {
            asked: true,
            breed: ask.breed,
            feeMax: ask.feeMax,
            speed: ask.speed,
            publicMatchCount: directory.length,
          }
        : null,
      races,
      weekendStakes: wantsWeekendStakes(input.message) ? loadWeekendStakes(input.message) : [],
      claimGame,
      barn,
    };
  });
}

function feeLabel(row: Record<string, unknown>) {
  return row.studFee == null ? "fee not listed" : `$${Number(row.studFee).toLocaleString("en-US")}`;
}

function stallionLine(row: Record<string, unknown>) {
  const farm = row.farm ? `, ${row.farm}` : "";
  const place = row.location ? ` (${row.location})` : "";
  return `- ${row.name}: ${feeLabel(row)}${farm}${place}`;
}

export function groundedDirectoryReply(facts: LiveStayblzFacts) {
  if (facts.directory?.asked !== true) return null;
  const sections: string[] = [];
  if (facts.ownedStallions?.length) {
    sections.push(`Owned stallions on this account:\n\n${facts.ownedStallions.slice(0, 5).map(stallionLine).join("\n")}`);
  }
  if (facts.stallions.length) {
    sections.push(`Public Stayblz Stallion Directory matches:\n\n${facts.stallions.slice(0, 5).map(stallionLine).join("\n")}`);
  } else if (facts.directory?.asked) {
    const breed = facts.directory.breed === "thoroughbred" ? "Thoroughbred" : facts.directory.breed === "quarter_horse" ? "Quarter Horse" : "stallion";
    const budget = facts.directory.feeMax != null ? ` under $${facts.directory.feeMax.toLocaleString("en-US")}` : "";
    sections.push(`No public Stayblz Stallion Directory ${breed} listings${budget} match that filter.`);
  }
  return sections.length ? sections.join("\n\n") : null;
}

export function groundedWeekendStakesReply(facts: LiveStayblzFacts, todayLabel: string, message = "") {
  if (!facts.weekendStakes.length) return null;
  const window = stakesWindowForMessage(message || "stakes");
  const lines = facts.weekendStakes.map((row) => {
    const race = tidyStakesRaceName(row.raceName) || (row.raceNumber != null ? `Race ${row.raceNumber}` : "Stakes");
    const breed = row.breed ? ` (${row.breed})` : "";
    return `- ${row.date}: ${race} at ${row.track || "a listed track"}${breed}${row.purse ? `, ${row.purse}` : ""}`;
  });
  const when = window.weekendOnly ? "this weekend" : window.label;
  return `These stakes are on the Stayblz card for ${when}, as of ${todayLabel}:\n\n${lines.join("\n")}`;
}

export function emptyStakesReply(message: string) {
  const breed = askedStakesBreed(message);
  const age = askedStakesAge(message);
  const sex = askedStakesSex(message);
  const window = stakesWindowForMessage(message || "stakes");
  const bits: string[] = [];
  if (age === 2) bits.push("2-year-old");
  else if (age === 3) bits.push("3-year-old");
  else if (age != null) bits.push(`${age}-year-old`);
  if (sex) bits.push(sex);
  if (breed === "QH") bits.push("Quarter Horse");
  else if (breed === "TB") bits.push("Thoroughbred");
  bits.push("stakes");
  const when = window.weekendOnly ? "this weekend" : window.label;
  return `No stored ${bits.join(" ")} found in ${when}.`;
}
