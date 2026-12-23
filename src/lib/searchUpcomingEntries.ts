/**
 * Horse search across stored entries, history, and results, with no date-window cutoff.
 * Used only while FEATURE_SEARCH_UPCOMING_ENTRIES_1223 is exactly on.
 * Local sources run together. FormFav is asked only when those sources have no exact name match,
 * and that answer is cached per name. Horses found on a search, follow, or horse-page view are
 * saved into stayblz_horses so the next search can stay local. Nothing is preloaded.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { search as formFavSearch } from "./formFav";
import { horseKey } from "./formFavIndex";
import { listAheadCards } from "./entriesAhead";
import { searchUpcomingEntries1223On } from "./features";

export type SearchWhen = "Entered" | "Ran";
export type SearchCode = "gallops" | "harness";

export type SearchRace = {
  track: string | null;
  raceDate: string | null;
  raceNumber: number | null;
  postPosition: number | null;
  finishPosition: number | null;
  trainer: string | null;
};

export type SearchHorse = {
  horseName: string;
  horseKey: string;
  code: SearchCode;
  sex: string | null;
  foalYear: number | null;
  age: number | null;
  sire: string | null;
  dam: string | null;
  trainer: string | null;
  nextEntry: SearchRace | null;
  lastRace: SearchRace | null;
  when: SearchWhen;
  isFollowed: boolean;
  profilePath: string;
  historyPath: string;
  follow: { source: "formfav"; formfavName: string; formfavCode: SearchCode };
};

export type SearchPage = {
  query: string;
  limit: number;
  offset: number;
  total: number;
  hasMore: boolean;
  partial: boolean;
  results: SearchHorse[];
};

export type StayblzHorseInput = {
  horseName: string;
  code?: string | null;
  sex?: string | null;
  foalYear?: number | null;
  sire?: string | null;
  dam?: string | null;
  trainer?: string | null;
  source: string;
  externalId?: string | null;
};

type Row = Record<string, unknown>;

type RawHit = {
  horseName: string;
  horseKey: string;
  code: SearchCode;
  track: string | null;
  raceDate: string | null;
  raceNumber: number | null;
  postPosition: number | null;
  finishPosition: number | null;
  trainer: string | null;
  sex: string | null;
  foalYear: number | null;
  age: number | null;
  sire: string | null;
  dam: string | null;
  source: string;
  externalId: string | null;
};

const SOURCE_LIMIT = 50;
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 50;
const TIMEOUT_MS = 2_500;
const HARD_CAP_MS = 2_800;
const SOURCE_CAP_MS = 2_000;
const SLOW_GRACE_MS = 200;
const FILL_HORSE_CAP = 8;
const FILL_QUERY_MS = 450;
const FORMFAV_CACHE_MS = 7 * 24 * 60 * 60_000;
const AHEAD_CACHE_MS = 30_000;
const PAGE_CACHE_MS = 20_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

type SearchProgress = { horses: SearchHorse[]; partial: boolean };

const formFavCache = new Map<string, { at: number; hits: RawHit[] }>();
const pageCache = new Map<string, { at: number; horses: SearchHorse[] }>();
const inflightPages = new Map<string, Promise<{ horses: SearchHorse[]; partial: boolean }>>();
let aheadCardsCache: { at: number; rows: Row[] } | null = null;
let lastExternalSaveCount = 0;
let lastFillLookupCount = 0;
let reportedFillLookupCount = 0;
let testDelayMs = 0;
let testSlowDelayMs = 0;
let testFillDelayMs = 0;

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function bareName(value: string) {
  return fold(value).replace(/\s*\([a-z]{2,3}\)\s*$/i, "").trim();
}

function mergeKey(code: SearchCode, horseName: string) {
  return `${code}|${bareName(horseName) || fold(horseName)}`;
}

function knownAge(value: number | null) {
  return value !== null && value >= 1 && value <= 30 ? value : null;
}

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function day(value: unknown): string | null {
  const raw = String(value ?? "").slice(0, 10);
  return DAY.test(raw) ? raw : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

function yearOf(value: unknown): number | null {
  const n = int(value);
  return n !== null && n >= 1900 && n <= 2100 ? n : null;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function codeOf(value: unknown): SearchCode {
  return value === "harness" ? "harness" : "gallops";
}

function foalYearFrom(age: number | null, raceDate: string | null, explicit: number | null) {
  if (explicit) return explicit;
  if (age === null || age < 1 || age > 30) return null;
  const year = raceDate ? Number(raceDate.slice(0, 4)) : new Date().getUTCFullYear();
  const foaled = year - age;
  return foaled >= 1900 && foaled <= 2100 ? foaled : null;
}

function ageFrom(foalYear: number | null, storedAge: number | null) {
  if (foalYear) {
    const age = new Date().getUTCFullYear() - foalYear;
    return age >= 1 && age <= 30 ? age : null;
  }
  return knownAge(storedAge);
}

export function nameMatches(horseName: string, query: string) {
  const name = fold(horseName);
  const q = fold(query);
  if (!name || !q) return false;
  return name === q || bareName(horseName) === bareName(query) || name.includes(q);
}

export function exactNameMatch(horseName: string, query: string) {
  return fold(horseName) === fold(query) || bareName(horseName) === bareName(query);
}

function whenOf(raceDate: string | null): SearchWhen {
  if (raceDate && raceDate >= todayUtc()) return "Entered";
  return "Ran";
}

function raceKey(hit: RawHit) {
  return [mergeKey(hit.code, hit.horseName), hit.raceDate ?? "", fold(hit.track ?? ""), hit.raceNumber ?? ""].join("|");
}

function sortRaces(hits: RawHit[]) {
  const today = todayUtc();
  return [...hits].sort((a, b) => {
    const aFuture = !!a.raceDate && a.raceDate >= today;
    const bFuture = !!b.raceDate && b.raceDate >= today;
    if (aFuture !== bFuture) return aFuture ? -1 : 1;
    if (aFuture && bFuture) return (a.raceDate ?? "").localeCompare(b.raceDate ?? "") || (a.raceNumber ?? 0) - (b.raceNumber ?? 0);
    return (b.raceDate ?? "").localeCompare(a.raceDate ?? "") || (b.raceNumber ?? 0) - (a.raceNumber ?? 0);
  });
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  const readResult = await quietRead(read);
  return readResult.data;
}

async function quietRead<T>(
  read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>,
): Promise<{ data: T | null; failed: boolean }> {
  try {
    const { data, error } = await read();
    if (error) {
      if (schemaMissing(error)) return { data: null, failed: false };
      return { data: null, failed: true };
    }
    return { data, failed: false };
  } catch {
    return { data: null, failed: true };
  }
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

function searchBudgetMs() {
  const raw = Number(process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS);
  if (Number.isInteger(raw) && raw >= 20 && raw <= 8_000) return raw;
  return TIMEOUT_MS;
}

function searchHardCapMs() {
  const budget = searchBudgetMs();
  return budget === TIMEOUT_MS ? HARD_CAP_MS : Math.min(HARD_CAP_MS, Math.max(budget * 3, budget + 40));
}

function sourceCapMs() {
  return Math.min(SOURCE_CAP_MS, searchHardCapMs());
}

async function withCap<T>(work: Promise<T>, ms: number, fallback: T): Promise<{ value: T; timedOut: boolean }> {
  let timedOut = false;
  const value = await Promise.race([
    work,
    sleep(Math.max(0, ms)).then(() => {
      timedOut = true;
      return fallback;
    }),
  ]);
  return { value, timedOut };
}

async function maybeDelay(slow = false) {
  const ms = slow ? Math.max(testDelayMs, testSlowDelayMs) : testDelayMs;
  if (ms > 0) await sleep(ms);
}

async function maybeFillDelay() {
  if (testFillDelayMs > 0) await sleep(testFillDelayMs);
}

function fillQueryMs() {
  const budget = searchBudgetMs();
  if (budget !== TIMEOUT_MS) return Math.max(20, Math.min(FILL_QUERY_MS, budget));
  return FILL_QUERY_MS;
}

function needsLastRaceFill(horse: SearchHorse, query: string) {
  if (exactNameMatch(horse.horseName, query)) return true;
  return !horse.lastRace || !horse.sex || horse.foalYear == null || !horse.sire || !horse.dam;
}

function fillSlice(horses: SearchHorse[], query: string) {
  const needed = horses.filter((horse) => needsLastRaceFill(horse, query));
  const exact = needed.filter((horse) => exactNameMatch(horse.horseName, query));
  const rest = needed.filter((horse) => !exactNameMatch(horse.horseName, query));
  const cap = Math.max(FILL_HORSE_CAP, exact.length);
  return [...exact, ...rest].slice(0, cap);
}

function nameVariants(horses: SearchHorse[]) {
  return [...new Set(horses.flatMap((horse) => [horse.horseName, bareName(horse.horseName)]).map((name) => name.replace(/[%_]/g, "").trim()).filter(Boolean))];
}

function nameFilter(names: string[], column: string) {
  if (names.length === 1) return { kind: "ilike" as const, column, value: names[0] };
  return { kind: "or" as const, value: names.map((name) => `${column}.ilike.${name.replace(/,/g, "")}`).join(",") };
}

async function timedFillRead<T>(
  read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>,
): Promise<T | null> {
  lastFillLookupCount += 1;
  const capped = await withCap(quiet(read), fillQueryMs(), null);
  return capped.value;
}

function pageCacheKey(query: string) {
  return fold(query);
}

function readPageCache(query: string) {
  if (testDelayMs || testSlowDelayMs || testFillDelayMs || process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS) return null;
  const slot = pageCache.get(pageCacheKey(query));
  if (!slot || Date.now() - slot.at > PAGE_CACHE_MS) return null;
  return slot.horses;
}

function writePageCache(query: string, horses: SearchHorse[]) {
  if (testDelayMs || testSlowDelayMs || testFillDelayMs || process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS) return;
  if (!horses.length) return;
  pageCache.set(pageCacheKey(query), { at: Date.now(), horses });
}

function makeHit(input: {
  horseName: string;
  track: string | null;
  raceDate: string | null;
  raceNumber: number | null;
  postPosition: number | null;
  finishPosition?: number | null;
  trainer: string | null;
  code?: string | null;
  sex?: string | null;
  foalYear?: number | null;
  age?: number | null;
  sire?: string | null;
  dam?: string | null;
  source: string;
  externalId?: string | null;
}): RawHit {
  const code = codeOf(input.code);
  const age = knownAge(input.age ?? null);
  return {
    horseName: input.horseName,
    horseKey: mergeKey(code, input.horseName),
    code,
    track: input.track,
    raceDate: input.raceDate,
    raceNumber: input.raceNumber,
    postPosition: input.postPosition,
    finishPosition: input.finishPosition ?? null,
    trainer: input.trainer,
    sex: input.sex ?? null,
    foalYear: foalYearFrom(age, input.raceDate, input.foalYear ?? null),
    age,
    sire: input.sire ?? null,
    dam: input.dam ?? null,
    source: input.source,
    externalId: input.externalId ?? null,
  };
}

function richerName(current: string, next: string) {
  if (next.length > current.length) return next;
  if (/\([A-Za-z]{2,3}\)\s*$/.test(next) && !/\([A-Za-z]{2,3}\)\s*$/.test(current)) return next;
  return current;
}

function pick(current: string | null, next: string | null) {
  return current || next;
}

async function findStayblzHorse(input: StayblzHorseInput) {
  const code = codeOf(input.code);
  const nameNorm = bareName(input.horseName) || fold(input.horseName);
  const key = mergeKey(code, input.horseName);
  if (input.externalId) {
    const byExternal = await quiet<Row>(() =>
      supabase.from("stayblz_horses").select("*").eq("source", input.source).eq("external_id", input.externalId).maybeSingle(),
    );
    if (byExternal) return byExternal;
  }
  if (input.foalYear) {
    const byYear = await quiet<Row>(() =>
      supabase.from("stayblz_horses").select("*").eq("code", code).eq("name_norm", nameNorm).eq("foaled_year", input.foalYear).maybeSingle(),
    );
    if (byYear) return byYear;
  }
  return quiet<Row>(() => supabase.from("stayblz_horses").select("*").eq("horse_key", key).maybeSingle());
}

export async function ensureStayblzHorse(input: StayblzHorseInput) {
  const horseName = text(input.horseName, 120);
  if (!horseName || !searchUpcomingEntries1223On()) return null;
  const code = codeOf(input.code);
  const nameNorm = bareName(horseName) || fold(horseName);
  const key = mergeKey(code, horseName);
  const now = new Date().toISOString();
  const existing = await findStayblzHorse({ ...input, horseName, code });
  const patch = {
    horse_name: existing ? richerName(String(existing.horse_name ?? horseName), horseName) : horseName,
    name_norm: nameNorm,
    sex: text(existing?.sex, 40) ?? text(input.sex, 40),
    foaled_year: yearOf(existing?.foaled_year) ?? yearOf(input.foalYear),
    sire: text(existing?.sire) ?? text(input.sire),
    dam: text(existing?.dam) ?? text(input.dam),
    trainer: text(existing?.trainer) ?? text(input.trainer),
    source: text(existing?.source, 40) ?? text(input.source, 40) ?? "search",
    external_id: text(existing?.external_id, 80) ?? text(input.externalId, 80),
    last_seen_at: now,
    updated_at: now,
  };
  try {
    if (existing?.id) {
      const { error } = await supabase.from("stayblz_horses").update(patch).eq("id", existing.id);
      if (error && !schemaMissing(error)) return existing;
      return { ...existing, ...patch };
    }
    const inserted = await supabase
      .from("stayblz_horses")
      .insert({
        horse_key: key,
        code,
        ...patch,
        created_at: now,
      })
      .select("*")
      .maybeSingle();
    if (inserted.error) {
      if (schemaMissing(inserted.error)) return null;
      return findStayblzHorse({ ...input, horseName, code });
    }
    return inserted.data;
  } catch {
    return null;
  }
}

export async function readStayblzHorse(code: string, name: string) {
  const key = mergeKey(codeOf(code), name);
  return quiet<Row>(() => supabase.from("stayblz_horses").select("horse_key,horse_name,code,trainer,external_id").eq("horse_key", key).maybeSingle());
}

async function saveHits(hits: RawHit[]) {
  const seen = new Set<string>();
  const unique: RawHit[] = [];
  for (const hit of hits) {
    if (seen.has(hit.horseKey)) continue;
    seen.add(hit.horseKey);
    unique.push(hit);
  }
  const rows = await Promise.all(
    unique.map((hit) =>
      ensureStayblzHorse({
        horseName: hit.horseName,
        code: hit.code,
        sex: hit.sex,
        foalYear: hit.foalYear,
        sire: hit.sire,
        dam: hit.dam,
        trainer: hit.trainer,
        source: hit.source,
        externalId: hit.externalId,
      }),
    ),
  );
  return rows.filter(Boolean).length;
}

async function rememberHits(hits: RawHit[]) {
  if (!hits.length) return 0;
  if (process.env.NODE_ENV === "test") return saveHits(hits);
  void saveHits(hits).catch(() => undefined);
  return 0;
}

async function searchStayblzHorses(query: string): Promise<RawHit[]> {
  await maybeDelay();
  const read = await quietRead<Row[]>(() =>
    supabase
      .from("stayblz_horses")
      .select("horse_key,code,horse_name,sex,foaled_year,sire,dam,trainer,source,external_id")
      .ilike("horse_name", `%${query.replace(/[%_]/g, "")}%`)
      .limit(SOURCE_LIMIT),
  );
  if (read.failed) throw new Error("stayblz_horses_failed");
  const rows = read.data;
  return (rows ?? []).flatMap((row) => {
    const horseName = text(row.horse_name);
    if (!horseName || !nameMatches(horseName, query)) return [];
    return [
      makeHit({
        horseName,
        track: null,
        raceDate: null,
        raceNumber: null,
        postPosition: null,
        trainer: text(row.trainer),
        code: text(row.code, 20),
        sex: text(row.sex, 40),
        foalYear: yearOf(row.foaled_year),
        sire: text(row.sire),
        dam: text(row.dam),
        source: "stayblz_horses",
        externalId: text(row.external_id, 80),
      }),
    ];
  });
}

async function loadAheadCards(): Promise<Row[]> {
  const memory = listAheadCards("2000-01-01", "2100-12-31");
  if (memory.length) {
    return memory.map((card) => ({
      race_date: card.date,
      code: card.code,
      track_name: card.track,
      races: card.races,
    }));
  }
  const cacheMs = process.env.NODE_ENV === "test" ? 0 : AHEAD_CACHE_MS;
  if (aheadCardsCache && cacheMs > 0 && Date.now() - aheadCardsCache.at < cacheMs) return aheadCardsCache.rows;
  const read = await quietRead<Row[]>(() =>
    supabase.from("entries_ahead_cards").select("race_date,code,track_name,races").limit(800),
  );
  if (read.failed) throw new Error("entries_ahead_failed");
  const rows = read.data ?? [];
  if (cacheMs > 0) aheadCardsCache = { at: Date.now(), rows };
  return rows;
}

async function searchAheadCards(query: string): Promise<RawHit[]> {
  await maybeDelay();
  const rows = await loadAheadCards();
  const hits: RawHit[] = [];
  for (const row of rows ?? []) {
    const raceDate = day(row.race_date);
    const track = text(row.track_name);
    const code = text(row.code, 20);
    const races = Array.isArray(row.races) ? row.races : [];
    for (const race of races) {
      if (!race || typeof race !== "object") continue;
      const raceRow = race as Row;
      const raceNumber = int(raceRow.number) ?? int(raceRow.raceNumber);
      const runners = Array.isArray(raceRow.runners) ? raceRow.runners : [];
      for (const runner of runners) {
        if (!runner || typeof runner !== "object") continue;
        const horse = runner as Row;
        const horseName = text(horse.name);
        if (!horseName || !nameMatches(horseName, query)) continue;
        hits.push(
          makeHit({
            horseName,
            track,
            raceDate,
            raceNumber,
            postPosition: int(horse.barrier) ?? int(horse.number) ?? int(horse.postPosition),
            trainer: text(horse.trainer),
            code,
            sex: text(horse.sex, 40),
            age: int(horse.age),
            sire: text(horse.sire),
            dam: text(horse.dam),
            source: "entries_ahead",
          }),
        );
        if (hits.length >= SOURCE_LIMIT) {
          await rememberHits(hits);
          return hits;
        }
      }
    }
  }
  await rememberHits(hits);
  return hits;
}

async function searchFormFavEntries(query: string): Promise<RawHit[]> {
  await maybeDelay();
  const read = await quietRead<Row[]>(() =>
    supabase
      .from("formfav_entries")
      .select("code,race_date,slug,race_number,horse_name,trainer_name,barrier,program,sex,age,sire,dam,position")
      .ilike("horse_name", `%${query.replace(/[%_]/g, "")}%`)
      .limit(SOURCE_LIMIT),
  );
  if (read.failed) throw new Error("formfav_entries_failed");
  const rows = read.data;
  return (rows ?? []).flatMap((row) => {
    const horseName = text(row.horse_name);
    if (!horseName || !nameMatches(horseName, query)) return [];
    return [
      makeHit({
        horseName,
        track: text(row.slug),
        raceDate: day(row.race_date),
        raceNumber: int(row.race_number),
        postPosition: int(row.barrier) ?? int(row.program),
        finishPosition: int(row.position),
        trainer: text(row.trainer_name),
        code: text(row.code, 20),
        sex: text(row.sex, 40),
        age: int(row.age),
        sire: text(row.sire),
        dam: text(row.dam),
        source: "formfav_entries",
      }),
    ];
  });
}

async function searchFormFavHistory(query: string): Promise<RawHit[]> {
  await maybeDelay(true);
  const horseRead = await quietRead<Row[]>(() =>
    supabase
      .from("formfav_horses")
      .select("id,code,horse_name,horse_key,last_date")
      .ilike("horse_name", `%${query.replace(/[%_]/g, "")}%`)
      .limit(SOURCE_LIMIT),
  );
  if (horseRead.failed) throw new Error("formfav_horses_failed");
  const horses = (horseRead.data ?? []).filter((horse) => {
    const horseName = text(horse.horse_name);
    return !!horseName && nameMatches(horseName, query);
  });
  const horseIds = horses.map((horse) => horse.id).filter(Boolean);
  const startRead = horseIds.length
    ? await quietRead<Row[]>(() =>
        supabase.from("formfav_starts").select("race_id,horse_id,trainer_id,position").in("horse_id", horseIds).limit(SOURCE_LIMIT * 4),
      )
    : { data: [] as Row[], failed: false };
  if (startRead.failed) throw new Error("formfav_starts_failed");
  const starts = startRead.data ?? [];
  const raceIds = [...new Set(starts.map((row) => row.race_id).filter(Boolean))];
  const raceRead = raceIds.length
    ? await quietRead<Row[]>(() =>
        supabase.from("formfav_races").select("id,race_date,track,slug,race_number,code").in("id", raceIds).limit(SOURCE_LIMIT * 4),
      )
    : { data: [] as Row[], failed: false };
  if (raceRead.failed) throw new Error("formfav_races_failed");
  const raceById = new Map((raceRead.data ?? []).map((row) => [row.id, row]));
  const startsByHorse = new Map<unknown, Row[]>();
  for (const start of starts) {
    const list = startsByHorse.get(start.horse_id) ?? [];
    list.push(start);
    startsByHorse.set(start.horse_id, list);
  }
  const hits: RawHit[] = [];
  for (const horse of horses) {
    const horseName = text(horse.horse_name);
    if (!horseName) continue;
    const horseStarts = startsByHorse.get(horse.id) ?? [];
    if (!horseStarts.length) {
      hits.push(
        makeHit({
          horseName,
          track: null,
          raceDate: day(horse.last_date),
          raceNumber: null,
          postPosition: null,
          trainer: null,
          code: text(horse.code, 20),
          source: "formfav_history",
        }),
      );
    }
    for (const start of horseStarts) {
      const race = raceById.get(start.race_id);
      hits.push(
        makeHit({
          horseName,
          track: text(race?.track) ?? text(race?.slug),
          raceDate: day(race?.race_date) ?? day(horse.last_date),
          raceNumber: int(race?.race_number),
          postPosition: null,
          finishPosition: int(start.position),
          trainer: null,
          code: text(horse.code, 20),
          source: "formfav_history",
        }),
      );
      if (hits.length >= SOURCE_LIMIT) return hits;
    }
  }
  return hits.slice(0, SOURCE_LIMIT);
}

async function searchCareerStarts(query: string): Promise<RawHit[]> {
  await maybeDelay();
  const read = await quietRead<Row[]>(() =>
    supabase
      .from("horse_career_starts")
      .select("horse_name,horse_key,race_date,track_name,race_number,trainer,finish_position")
      .ilike("horse_name", `%${query.replace(/[%_]/g, "")}%`)
      .limit(SOURCE_LIMIT),
  );
  if (read.failed) throw new Error("career_starts_failed");
  const rows = read.data;
  return (rows ?? []).flatMap((row) => {
    const horseName = text(row.horse_name);
    if (!horseName || !nameMatches(horseName, query)) return [];
    const key = text(row.horse_key, 160);
    const code = key?.startsWith("harness|") ? "harness" : "gallops";
    return [
      makeHit({
        horseName,
        track: text(row.track_name),
        raceDate: day(row.race_date),
        raceNumber: int(row.race_number),
        postPosition: null,
        finishPosition: int(row.finish_position),
        trainer: text(row.trainer),
        code,
        source: "career_starts",
      }),
    ];
  });
}

async function searchResultsArchive(query: string): Promise<RawHit[]> {
  await maybeDelay(true);
  const read = await quietRead<Row[]>(() =>
    supabase
      .from("results_archive_races")
      .select("race_date,track_name,race_number,code,finishing_order,search_text")
      .ilike("search_text", `%${query.replace(/[%_]/g, "")}%`)
      .limit(40),
  );
  if (read.failed) throw new Error("results_archive_failed");
  const rows = read.data;
  const hits: RawHit[] = [];
  for (const row of rows ?? []) {
    const order = Array.isArray(row.finishing_order) ? row.finishing_order : [];
    for (const item of order) {
      if (!item || typeof item !== "object") continue;
      const horse = item as Row;
      const horseName = text(horse.name ?? horse.horse);
      if (!horseName || !nameMatches(horseName, query)) continue;
      hits.push(
        makeHit({
          horseName,
          track: text(row.track_name),
          raceDate: day(row.race_date),
          raceNumber: int(row.race_number),
          postPosition: int(horse.post) ?? int(horse.program),
          finishPosition: int(horse.position) ?? int(horse.finish) ?? int(horse.place),
          trainer: text(horse.trainer),
          code: text(row.code, 20),
          source: "results_archive",
        }),
      );
      if (hits.length >= SOURCE_LIMIT) return hits;
    }
  }
  return hits;
}

async function searchRacingHistory(query: string): Promise<RawHit[]> {
  await maybeDelay(true);
  const horseRead = await quietRead<Row[]>(() =>
    supabase
      .from("racing_horses")
      .select("id,name,breed,sex,foaled_year,sire,dam")
      .ilike("name", `%${query.replace(/[%_]/g, "")}%`)
      .limit(SOURCE_LIMIT),
  );
  if (horseRead.failed) throw new Error("racing_horses_failed");
  const horses = (horseRead.data ?? []).filter((horse) => {
    const horseName = text(horse.name);
    return !!horseName && nameMatches(horseName, query);
  });
  const horseIds = horses.map((horse) => horse.id).filter(Boolean);
  const historyRead = horseIds.length
    ? await quietRead<Row[]>(() =>
        supabase
          .from("racing_horse_history")
          .select("horse_id,race_date,track_name,race_number,finish_position")
          .in("horse_id", horseIds)
          .order("race_date", { ascending: false })
          .limit(SOURCE_LIMIT * 4),
      )
    : { data: [] as Row[], failed: false };
  if (historyRead.failed) throw new Error("racing_history_failed");
  const historyByHorse = new Map<unknown, Row[]>();
  for (const row of historyRead.data ?? []) {
    const list = historyByHorse.get(row.horse_id) ?? [];
    list.push(row);
    historyByHorse.set(row.horse_id, list);
  }
  const hits: RawHit[] = [];
  for (const horse of horses) {
    const horseName = text(horse.name);
    if (!horseName) continue;
    const rows = historyByHorse.get(horse.id) ?? [];
    const code = text(horse.breed, 20) === "harness" ? "harness" : "gallops";
    const profile = {
      sex: text(horse.sex, 40),
      foalYear: yearOf(horse.foaled_year),
      sire: text(horse.sire),
      dam: text(horse.dam),
    };
    if (!rows.length) {
      hits.push(
        makeHit({
          horseName,
          track: null,
          raceDate: null,
          raceNumber: null,
          postPosition: null,
          trainer: null,
          code,
          ...profile,
          source: "racing_history",
        }),
      );
    }
    for (const row of rows) {
      hits.push(
        makeHit({
          horseName,
          track: text(row.track_name),
          raceDate: day(row.race_date),
          raceNumber: int(row.race_number),
          postPosition: null,
          finishPosition: int(row.finish_position),
          trainer: null,
          code,
          ...profile,
          source: "racing_history",
        }),
      );
      if (hits.length >= SOURCE_LIMIT) return hits;
    }
  }
  return hits.slice(0, SOURCE_LIMIT);
}

async function searchFormFavFallback(query: string): Promise<{ hits: RawHit[]; failed: boolean }> {
  const key = fold(query);
  const cached = formFavCache.get(key);
  if (cached && Date.now() - cached.at < FORMFAV_CACHE_MS) {
    lastExternalSaveCount = await rememberHits(cached.hits);
    return { hits: cached.hits, failed: false };
  }
  const hits: RawHit[] = [];
  let failed = false;
  let answered = 0;
  for (const code of ["gallops", "harness"] as const) {
    try {
      const found = await formFavSearch("runner", query, code);
      answered += 1;
      for (const row of found.results ?? []) {
        const horseName = text(row.name);
        if (!horseName || !nameMatches(horseName, query)) continue;
        hits.push(
          makeHit({
            horseName,
            track: null,
            raceDate: day(row.lastRaceDate),
            raceNumber: null,
            postPosition: null,
            trainer: null,
            code,
            sire: text(row.sire),
            dam: text(row.dam),
            source: "formfav",
            externalId: row.id != null ? String(row.id) : null,
          }),
        );
        if (hits.length >= SOURCE_LIMIT) break;
      }
    } catch {
      failed = true;
    }
    if (hits.length >= SOURCE_LIMIT) break;
  }
  if (answered > 0) formFavCache.set(key, { at: Date.now(), hits });
  lastExternalSaveCount = await rememberHits(hits);
  return { hits, failed: failed && answered === 0 };
}

function mergeRaw(groups: RawHit[][]) {
  const seen = new Set<string>();
  const merged: RawHit[] = [];
  for (const hit of sortRaces(groups.flat())) {
    const key = raceKey(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(hit);
  }
  return merged;
}

function toRace(hit: RawHit | undefined): SearchRace | null {
  if (!hit || !hit.raceDate) return null;
  return {
    track: hit.track,
    raceDate: hit.raceDate,
    raceNumber: hit.raceNumber,
    postPosition: hit.postPosition,
    finishPosition: hit.finishPosition,
    trainer: hit.trainer,
  };
}

function groupHorses(hits: RawHit[]): SearchHorse[] {
  const today = todayUtc();
  const byKey = new Map<string, RawHit[]>();
  for (const hit of hits) {
    const key = mergeKey(hit.code, hit.horseName);
    const list = byKey.get(key) ?? [];
    list.push(hit);
    byKey.set(key, list);
  }
  const horses: SearchHorse[] = [];
  for (const group of byKey.values()) {
    const ordered = sortRaces(group);
    let horseName = ordered[0].horseName;
    let sex: string | null = null;
    let foalYear: number | null = null;
    let age: number | null = null;
    let sire: string | null = null;
    let dam: string | null = null;
    let trainer: string | null = null;
    for (const hit of ordered) {
      horseName = richerName(horseName, hit.horseName);
      sex = pick(sex, hit.sex);
      foalYear = foalYear ?? hit.foalYear;
      age = age ?? hit.age;
      sire = pick(sire, hit.sire);
      dam = pick(dam, hit.dam);
      trainer = pick(trainer, hit.trainer);
    }
    const next = ordered.find((hit) => hit.raceDate && hit.raceDate >= today);
    const past = ordered.filter((hit) => hit.raceDate && hit.raceDate < today).sort((a, b) => (b.raceDate ?? "").localeCompare(a.raceDate ?? ""));
    const code = ordered[0].code;
    horses.push({
      horseName,
      horseKey: mergeKey(code, horseName),
      code,
      sex,
      foalYear,
      age: ageFrom(foalYear, age),
      sire,
      dam,
      trainer: trainer ?? next?.trainer ?? past[0]?.trainer ?? null,
      nextEntry: toRace(next),
      lastRace: toRace(past[0]),
      when: next ? "Entered" : "Ran",
      isFollowed: false,
      profilePath: `/h/${encodeURIComponent(mergeKey(code, horseName))}`,
      historyPath: `/api/public/racing-horses/history?code=${code}&name=${encodeURIComponent(next?.horseName ?? past[0]?.horseName ?? horseName)}`,
      follow: { source: "formfav", formfavName: next?.horseName ?? past[0]?.horseName ?? horseName, formfavCode: code },
    });
  }
  return horses.sort((a, b) => {
    const aFuture = !!a.nextEntry?.raceDate;
    const bFuture = !!b.nextEntry?.raceDate;
    if (aFuture !== bFuture) return aFuture ? -1 : 1;
    if (aFuture && bFuture) return (a.nextEntry?.raceDate ?? "").localeCompare(b.nextEntry?.raceDate ?? "") || a.horseName.localeCompare(b.horseName);
    return (b.lastRace?.raceDate ?? "").localeCompare(a.lastRace?.raceDate ?? "") || a.horseName.localeCompare(b.horseName);
  });
}

async function enrichHorses(horses: SearchHorse[]) {
  if (!horses.length) return horses;
  await maybeFillDelay();
  const keys = [...new Set(horses.flatMap((horse) => [horse.horseKey, horseKey(horse.horseName, horse.code)]))];
  const names = [...new Set(horses.flatMap((horse) => [horse.horseName, bareName(horse.horseName)]))];
  const [saved, profiles, racing, entries] = await Promise.all([
    quiet<Row[]>(() => supabase.from("stayblz_horses").select("horse_key,horse_name,sex,foaled_year,sire,dam,trainer").in("horse_key", keys).limit(MAX_LIMIT)),
    quiet<Row[]>(() => supabase.from("formfav_horse_profiles").select("horse_key,horse_name,sex,sire,dam").in("horse_key", keys).limit(MAX_LIMIT)),
    quiet<Row[]>(() => supabase.from("racing_horses").select("name,sex,foaled_year,sire,dam").in("name", names).limit(MAX_LIMIT)),
    quiet<Row[]>(() => supabase.from("formfav_entries").select("horse_key,horse_name,sex,age,sire,dam,race_date").in("horse_key", keys).limit(MAX_LIMIT)),
  ]);
  const byBare = (rows: Row[] | null, nameKey: string) => {
    const map = new Map<string, Row>();
    for (const row of rows ?? []) {
      const name = text(row[nameKey]) ?? text(row.horse_name) ?? text(row.name);
      if (!name) continue;
      map.set(bareName(name), row);
    }
    return map;
  };
  const savedByName = byBare(saved, "horse_name");
  const profileByName = byBare(profiles, "horse_name");
  const racingByName = byBare(racing, "name");
  const entryByName = byBare(entries, "horse_name");
  return horses.map((horse) => {
    const bare = bareName(horse.horseName);
    const local = savedByName.get(bare);
    const profile = profileByName.get(bare);
    const racingHorse = racingByName.get(bare);
    const entry = entryByName.get(bare);
    const foalYear =
      horse.foalYear ??
      yearOf(local?.foaled_year) ??
      yearOf(racingHorse?.foaled_year) ??
      foalYearFrom(knownAge(int(entry?.age)), day(entry?.race_date), null);
    return {
      ...horse,
      horseName: richerName(horse.horseName, text(local?.horse_name) ?? text(profile?.horse_name) ?? text(entry?.horse_name) ?? horse.horseName),
      sex: horse.sex ?? text(local?.sex, 40) ?? text(profile?.sex, 40) ?? text(racingHorse?.sex, 40) ?? text(entry?.sex, 40),
      foalYear,
      age: ageFrom(foalYear, horse.age ?? knownAge(int(entry?.age))),
      sire: horse.sire ?? text(local?.sire) ?? text(profile?.sire) ?? text(racingHorse?.sire) ?? text(entry?.sire),
      dam: horse.dam ?? text(local?.dam) ?? text(profile?.dam) ?? text(racingHorse?.dam) ?? text(entry?.dam),
      trainer: horse.trainer ?? text(local?.trainer),
    };
  });
}

async function fillMissingLastRaces(horses: SearchHorse[], query: string) {
  if (!horses.length) return horses;
  await maybeFillDelay();
  const selected = fillSlice(horses, query);
  if (!selected.length) return horses;
  const keys = [...new Set(selected.flatMap((horse) => [horse.horseKey, horseKey(horse.horseName, horse.code), horseKey(bareName(horse.horseName), horse.code)]))];
  const names = nameVariants(selected);
  const rowCap = Math.min(200, Math.max(24, selected.length * 12));
  const [careerByKey, careerByName, formByKey, formByName, racing] = await Promise.all([
    keys.length
      ? timedFillRead<Row[]>(() =>
          supabase
            .from("horse_career_starts")
            .select("horse_key,horse_name,race_date,track_name,race_number,trainer,finish_position")
            .in("horse_key", keys)
            .limit(rowCap),
        )
      : Promise.resolve([] as Row[]),
    names.length
      ? timedFillRead<Row[]>(() => {
          const filter = nameFilter(names, "horse_name");
          const query = supabase
            .from("horse_career_starts")
            .select("horse_key,horse_name,race_date,track_name,race_number,trainer,finish_position");
          return (filter.kind === "ilike" ? query.ilike(filter.column, filter.value) : query.or(filter.value)).limit(rowCap);
        })
      : Promise.resolve([] as Row[]),
    keys.length
      ? timedFillRead<Row[]>(() =>
          supabase.from("formfav_horses").select("id,horse_key,horse_name,last_date,code").in("horse_key", keys).limit(rowCap),
        )
      : Promise.resolve([] as Row[]),
    names.length
      ? timedFillRead<Row[]>(() => {
          const filter = nameFilter(names, "horse_name");
          const query = supabase.from("formfav_horses").select("id,horse_key,horse_name,last_date,code");
          return (filter.kind === "ilike" ? query.ilike(filter.column, filter.value) : query.or(filter.value)).limit(rowCap);
        })
      : Promise.resolve([] as Row[]),
    names.length
      ? timedFillRead<Row[]>(() => {
          const filter = nameFilter(names, "name");
          const query = supabase.from("racing_horses").select("id,name,sex,foaled_year,sire,dam");
          return (filter.kind === "ilike" ? query.ilike(filter.column, filter.value) : query.or(filter.value)).limit(rowCap);
        })
      : Promise.resolve([] as Row[]),
  ]);
  const careerRows = [...(careerByKey ?? []), ...(careerByName ?? [])];
  const formRows = [...(formByKey ?? []), ...(formByName ?? [])];
  const racingRows = racing ?? [];
  const careerByBare = new Map<string, Row>();
  for (const row of careerRows) {
    const raceDate = day(row.race_date);
    if (!raceDate || raceDate >= todayUtc()) continue;
    const bare = bareName(String(row.horse_name ?? ""));
    if (!bare) continue;
    const current = careerByBare.get(bare);
    if (!current || String(raceDate).localeCompare(String(current.race_date ?? "")) > 0) careerByBare.set(bare, row);
  }
  const formByBare = new Map<string, Row>();
  for (const row of formRows) {
    const bare = bareName(String(row.horse_name ?? ""));
    if (bare && !formByBare.has(bare)) formByBare.set(bare, row);
  }
  const racingByBare = new Map<string, Row>();
  for (const row of racingRows) {
    const bare = bareName(String(row.name ?? ""));
    if (bare && !racingByBare.has(bare)) racingByBare.set(bare, row);
  }
  const needStarts = selected.filter((horse) => !horse.lastRace && !careerByBare.get(bareName(horse.horseName)));
  const formIds = [
    ...new Set(
      needStarts
        .map((horse) => formByBare.get(bareName(horse.horseName))?.id)
        .filter(Boolean),
    ),
  ];
  const starts = formIds.length
    ? await timedFillRead<Row[]>(() =>
        supabase.from("formfav_starts").select("race_id,horse_id,position").in("horse_id", formIds).limit(rowCap),
      )
    : [];
  const raceIds = [...new Set((starts ?? []).map((row) => row.race_id).filter(Boolean))];
  const races = raceIds.length
    ? await timedFillRead<Row[]>(() =>
        supabase.from("formfav_races").select("id,race_date,track,slug,race_number").in("id", raceIds).limit(rowCap),
      )
    : [];
  const raceById = new Map((races ?? []).map((row) => [row.id, row]));
  const startsByHorse = new Map<unknown, Row[]>();
  for (const start of starts ?? []) {
    const list = startsByHorse.get(start.horse_id) ?? [];
    list.push(start);
    startsByHorse.set(start.horse_id, list);
  }
  const filledByKey = new Map<string, SearchHorse>();
  for (const horse of selected) {
    const bare = bareName(horse.horseName);
    const careerHit = careerByBare.get(bare);
    const formHorse = formByBare.get(bare);
    const racingHorse = racingByBare.get(bare);
    let lastRace = horse.lastRace;
    if (!lastRace && careerHit) {
      lastRace = {
        track: text(careerHit.track_name),
        raceDate: day(careerHit.race_date),
        raceNumber: int(careerHit.race_number),
        postPosition: null,
        finishPosition: int(careerHit.finish_position),
        trainer: text(careerHit.trainer),
      };
    }
    if (!lastRace && formHorse?.id) {
      const past = (startsByHorse.get(formHorse.id) ?? [])
        .map((start) => {
          const race = raceById.get(start.race_id);
          return {
            track: text(race?.track) ?? text(race?.slug),
            raceDate: day(race?.race_date),
            raceNumber: int(race?.race_number),
            finishPosition: int(start.position),
          };
        })
        .filter((row) => row.raceDate && row.raceDate < todayUtc())
        .sort((a, b) => String(b.raceDate).localeCompare(String(a.raceDate)))[0];
      if (past?.raceDate) {
        lastRace = {
          track: past.track,
          raceDate: past.raceDate,
          raceNumber: past.raceNumber,
          postPosition: null,
          finishPosition: past.finishPosition,
          trainer: null,
        };
      }
    }
    const lastDate = day(formHorse?.last_date);
    if (!lastRace && lastDate && lastDate < todayUtc()) {
      lastRace = { track: null, raceDate: lastDate, raceNumber: null, postPosition: null, finishPosition: null, trainer: null };
    }
    const foalYear = horse.foalYear ?? yearOf(racingHorse?.foaled_year);
    filledByKey.set(horse.horseKey, {
      ...horse,
      sex: horse.sex ?? text(racingHorse?.sex, 40),
      foalYear,
      age: ageFrom(foalYear, horse.age),
      sire: horse.sire ?? text(racingHorse?.sire),
      dam: horse.dam ?? text(racingHorse?.dam),
      lastRace,
      when: horse.nextEntry ? horse.when : lastRace ? ("Ran" as const) : horse.when,
    });
  }
  return horses.map((horse) => filledByKey.get(horse.horseKey) ?? horse);
}

export async function stayblzHorseCount() {
  const rows = await quiet<Row[]>(() => supabase.from("stayblz_horses").select("id").limit(1000));
  return rows ? rows.length : null;
}

async function markFollowed(horses: SearchHorse[], userId: string | null) {
  if (!userId || !horses.length) return horses;
  const rows = await quiet<Row[]>(() =>
    supabase.from("virtual_horses").select("formfav_key").eq("user_id", userId).limit(300),
  );
  const followed = new Set((rows ?? []).map((row) => {
    const raw = String(row.formfav_key ?? "");
    const bar = raw.indexOf("|");
    if (bar < 0) return raw;
    return mergeKey(codeOf(raw.slice(0, bar)), raw.slice(bar + 1));
  }));
  return horses.map((horse) => ({ ...horse, isFollowed: followed.has(horse.horseKey) }));
}

export function pageLimit(value: unknown) {
  const n = typeof value === "string" || typeof value === "number" ? Number(value) : DEFAULT_LIMIT;
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

export function pageOffset(value: unknown) {
  const n = typeof value === "string" || typeof value === "number" ? Number(value) : 0;
  if (!Number.isInteger(n) || n < 0) return 0;
  return n;
}

type SourceSlot = { done: boolean; ok: boolean; timedOut: boolean; hits: RawHit[] };

async function collectLocalSources(query: string): Promise<{ hits: RawHit[]; complete: boolean; okCount: number; pending: number; timedOut: boolean }> {
  const tasks = [
    { slow: false, run: () => searchStayblzHorses(query) },
    { slow: false, run: () => searchAheadCards(query) },
    { slow: false, run: () => searchFormFavEntries(query) },
    { slow: true, run: () => searchFormFavHistory(query) },
    { slow: false, run: () => searchCareerStarts(query) },
    { slow: true, run: () => searchResultsArchive(query) },
    { slow: true, run: () => searchRacingHistory(query) },
  ];
  const slots: SourceSlot[] = tasks.map(() => ({ done: false, ok: false, timedOut: false, hits: [] }));
  const cap = sourceCapMs();
  const running = tasks.map((task, index) => {
    const job = task.run();
    void job
      .then((hits) => {
        slots[index] = { done: true, ok: true, timedOut: false, hits };
        void rememberHits(hits);
      })
      .catch(() => {
        slots[index] = { done: true, ok: false, timedOut: false, hits: [] };
      });
    return withCap(job.then((hits) => hits).catch(() => [] as RawHit[]), cap, [] as RawHit[]).then((result) => {
      if (result.timedOut && !slots[index].done) slots[index] = { ...slots[index], timedOut: true };
      else if (!result.timedOut) slots[index] = { done: true, ok: true, timedOut: false, hits: result.value };
      return result.value;
    });
  });
  const budget = searchBudgetMs();
  const hardCap = searchHardCapMs();
  const started = Date.now();
  const fastDone = Promise.all(tasks.map((task, index) => (task.slow ? Promise.resolve() : running[index])));
  await Promise.race([fastDone, sleep(budget)]);
  const snapshot = () => {
    const hits = mergeRaw(slots.filter((slot) => slot.done && slot.ok).map((slot) => slot.hits));
    const pending = slots.filter((slot) => !slot.done).length;
    const okCount = slots.filter((slot) => slot.done && slot.ok).length;
    const timedOut = slots.some((slot) => slot.timedOut || !slot.done);
    return { hits, complete: pending === 0, okCount, pending, timedOut };
  };
  let current = snapshot();
  if (current.hits.length && current.pending) {
    const grace = Math.min(SLOW_GRACE_MS, Math.max(0, hardCap - (Date.now() - started)));
    if (grace) await Promise.race([Promise.all(running), sleep(grace)]);
    current = snapshot();
  } else if (current.pending) {
    const remain = Math.max(0, hardCap - (Date.now() - started));
    if (remain) await Promise.race([Promise.all(running), sleep(remain)]);
    current = snapshot();
  }
  return current;
}

async function loadSearchHorses(
  query: string,
  userId: string | null,
  progress?: SearchProgress,
): Promise<{ horses: SearchHorse[]; partial: boolean }> {
  const cached = readPageCache(query);
  if (cached) {
    const horses = await markFollowed(cached, userId);
    if (progress) {
      progress.horses = horses;
      progress.partial = false;
    }
    return { horses, partial: false };
  }
  const key = pageCacheKey(query);
  const pending = inflightPages.get(key);
  const loaded = pending
    ? await pending
    : await (() => {
        const work = (async () => {
          const started = Date.now();
          const remaining = () => Math.max(0, searchHardCapMs() - (Date.now() - started));
          const publish = (horses: SearchHorse[], partial: boolean) => {
            if (!progress) return;
            progress.horses = horses;
            progress.partial = partial;
          };
          const local = await collectLocalSources(query);
          let hits = local.hits;
          let partial = local.timedOut || local.pending > 0;
          if (hits.length) publish(groupHorses(hits), true);
          const exact = hits.some((hit) => exactNameMatch(hit.horseName, query));
          if (!exact) {
            const fallbackJob = searchFormFavFallback(query);
            void fallbackJob.then((fallback) => rememberHits(fallback.hits)).catch(() => undefined);
            if (remaining() > 200) {
              const fallback = await withCap(fallbackJob, remaining(), { hits: [] as RawHit[], failed: true });
              if (fallback.timedOut || fallback.value.failed) partial = true;
              hits = mergeRaw([hits, fallback.value.hits]);
              if (hits.length) publish(groupHorses(hits), true);
            } else {
              partial = true;
            }
          }
          const grouped = groupHorses(hits);
          if (grouped.length) publish(grouped, true);
          const fillJob = fillMissingLastRaces(grouped, query);
          const filledResult = remaining() > 80 ? await withCap(fillJob, remaining(), grouped) : { value: grouped, timedOut: true };
          const filled = filledResult.value;
          if (filledResult.timedOut) {
            partial = true;
            void fillJob;
          }
          if (filled.length) publish(filled, true);
          const enrichJob = enrichHorses(filled);
          const enrichedResult = remaining() > 60 ? await withCap(enrichJob, remaining(), filled) : { value: filled, timedOut: true };
          const enriched = enrichedResult.value;
          if (enrichedResult.timedOut) {
            partial = true;
            void enrichJob;
          }
          if (!partial && local.complete && enriched.length) writePageCache(query, enriched);
          publish(enriched, partial);
          return { horses: enriched, partial };
        })();
        inflightPages.set(key, work);
        return work.finally(() => {
          if (inflightPages.get(key) === work) inflightPages.delete(key);
        });
      })();
  const horses = await markFollowed(loaded.horses, userId);
  if (progress) {
    progress.horses = horses;
    progress.partial = loaded.partial;
  }
  return { horses, partial: loaded.partial };
}

export async function searchUpcomingEntries(
  queryRaw: string,
  opts: { limit?: number; offset?: number; userId?: string | null } = {},
): Promise<SearchPage> {
  const query = queryRaw.trim().replace(/\s+/g, " ").slice(0, 80);
  const limit = pageLimit(opts.limit ?? DEFAULT_LIMIT);
  const offset = pageOffset(opts.offset ?? 0);
  lastExternalSaveCount = 0;
  lastFillLookupCount = 0;
  if (query.length < 2) return { query, limit, offset, total: 0, hasMore: false, partial: false, results: [] };
  const progress: SearchProgress = { horses: [], partial: true };
  const deadline = withCap(
    loadSearchHorses(query, opts.userId ?? null, progress).catch(() => ({
      horses: progress.horses,
      partial: true,
    })),
    searchHardCapMs(),
    progress,
  );
  const loaded = await deadline;
  const marked = loaded.value.horses.length ? loaded.value.horses : progress.horses;
  const results = marked.slice(offset, offset + limit);
  reportedFillLookupCount = lastFillLookupCount;
  return {
    query,
    limit,
    offset,
    total: marked.length,
    hasMore: offset + results.length < marked.length,
    partial: loaded.timedOut || loaded.value.partial,
    results,
  };
}

export async function findLocalHorseForFollow(code: string, name: string) {
  if (!searchUpcomingEntries1223On()) return null;
  const saved = await readStayblzHorse(code, name);
  if (saved) {
    return {
      name: text(saved.horse_name) ?? name,
      code: codeOf(saved.code),
      key: String(saved.horse_key),
      trainer: text(saved.trainer),
      runnerId: int(saved.external_id),
    };
  }
  const page = await searchUpcomingEntries(name, { limit: 8, offset: 0 });
  const hit = page.results.find((row) => row.code === codeOf(code) && exactNameMatch(row.horseName, name));
  if (!hit) return null;
  await ensureStayblzHorse({
    horseName: hit.horseName,
    code: hit.code,
    sex: hit.sex,
    foalYear: hit.foalYear,
    sire: hit.sire,
    dam: hit.dam,
    trainer: hit.trainer,
    source: "follow",
  });
  return { name: hit.horseName, code: hit.code, key: hit.horseKey, trainer: hit.trainer, runnerId: null };
}

export function lastSearchExternalSaveCount() {
  return lastExternalSaveCount;
}

export function lastSearchFillLookupCount() {
  return reportedFillLookupCount;
}

export function setUpcomingEntrySearchTestTiming(opts: { delayMs?: number; slowDelayMs?: number; fillDelayMs?: number } | null) {
  testDelayMs = opts?.delayMs ?? 0;
  testSlowDelayMs = opts?.slowDelayMs ?? 0;
  testFillDelayMs = opts?.fillDelayMs ?? 0;
}

export function clearUpcomingEntrySearchCache() {
  formFavCache.clear();
  pageCache.clear();
  inflightPages.clear();
  aheadCardsCache = null;
  lastExternalSaveCount = 0;
  lastFillLookupCount = 0;
  reportedFillLookupCount = 0;
  testDelayMs = 0;
  testSlowDelayMs = 0;
  testFillDelayMs = 0;
}
