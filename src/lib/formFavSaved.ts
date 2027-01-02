/**
 * Racing Stayblz already saved, read when live FormFav does not answer.
 * Nothing here calls FormFav or invents a race or a horse. A missing table is an empty answer.
 *
 * Order for one request: formfav_archive, then formfav_snapshots (the raw body FormFav sent).
 * Meetings and race cards that were stored only as catalog rows are read separately.
 * A published racing card is used only when one track matches the date, race, and horse names on file.
 */
import { classify } from "./formFavArchive";
import { claimingFromCondition, presentRaceMoney, purseFromFormFav, resolveClaiming } from "./raceMoney";
import { sexRestrictionOf } from "./sexRestriction";
import { sourceLicensed } from "./racingFeed/licence";
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { canonicalTrack } from "./trackNames";
import { yieldLoop } from "./yieldLoop";

const SAVED_READ_CACHE_MS = 60_000;
const SAVED_READ_CACHE_MAX = 400;
const savedReadCache = new Map<string, { at: number; value: SavedBody | null }>();

const PUBLISHED_DAY_MS = 30_000;
const PUBLISHED_DAY_MAX = 40;
const publishedDays = new Map<string, { at: number; value: { days: Record<string, unknown>[]; tracks: Record<string, unknown>[] } | null }>();
const RACE_SOURCE_MS = 30_000;
const RACE_SOURCE_MAX = 200;
const catalogRaceCache = new Map<string, { at: number; value: SavedRace | null }>();
const racingRaceCache = new Map<string, { at: number; value: SavedRace | null }>();
const archiveResultsCache = new Map<string, { at: number; value: ArchiveRaceResults | null }>();

function sourceCacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
}

function raceSourceKey(w: { date: string; track: string; race: number; raceCode: string; country: string; timezone: string }) {
  return `${w.date}|${w.track}|${w.race}|${w.raceCode}|${w.country}|${w.timezone}`;
}

function rememberSource<T>(map: Map<string, { at: number; value: T }>, key: string, value: T, max: number) {
  map.set(key, { at: Date.now(), value });
  while (map.size > max) map.delete(map.keys().next().value as string);
}

function cachedSource<T>(map: Map<string, { at: number; value: T }>, key: string, ttl: number): T | undefined {
  if (!sourceCacheOn()) return undefined;
  const hit = map.get(key);
  if (!hit || Date.now() - hit.at > ttl) return undefined;
  return hit.value;
}

/** Tests and a FormFav cache clear drop the short saved-body memory. */
export function clearSavedReadCache() {
  savedReadCache.clear();
  publishedDays.clear();
  catalogRaceCache.clear();
  racingRaceCache.clear();
  archiveResultsCache.clear();
  meetingsRangeCache = null;
}

/** Published racing days and tracks for one date. Two reads, then reused for 30 seconds. */
export async function publishedRacingIndex(date: string): Promise<{ days: Record<string, unknown>[]; tracks: Record<string, unknown>[] } | null> {
  if (!DAY.test(date)) return null;
  const cached = cachedSource(publishedDays, date, PUBLISHED_DAY_MS);
  if (cached !== undefined) return cached;
  try {
    const daysRead = await supabase.from("racing_days").select("id,track_id,updated_at,published_at").eq("race_date", date).eq("status", "published").limit(80);
    if (daysRead.error || !daysRead.data?.length) {
      if (daysRead.error && !schemaMissing(daysRead.error)) warnOnce("formfav-saved-racing-days", "[formfav] saved racing data could not be read.");
      if (sourceCacheOn() && !daysRead.error) rememberSource(publishedDays, date, null, PUBLISHED_DAY_MAX);
      return null;
    }
    const days = daysRead.data as Record<string, unknown>[];
    const trackIds = [...new Set(days.map((row) => String(row.track_id)))];
    const tracksRead = await supabase.from("racing_tracks").select("id,name,code,country,source").in("id", trackIds).limit(80);
    if (tracksRead.error || !tracksRead.data) {
      if (tracksRead.error && !schemaMissing(tracksRead.error)) warnOnce("formfav-saved-racing-tracks", "[formfav] saved racing data could not be read.");
      return null;
    }
    const value = { days, tracks: tracksRead.data as Record<string, unknown>[] };
    if (sourceCacheOn()) rememberSource(publishedDays, date, value, PUBLISHED_DAY_MAX);
    return value;
  } catch {
    warnOnce("formfav-saved-racing-days", "[formfav] saved racing data could not be read.");
    return null;
  }
}

function rememberSaved(url: string, value: SavedBody | null) {
  savedReadCache.set(url, { at: Date.now(), value });
  while (savedReadCache.size > SAVED_READ_CACHE_MAX) savedReadCache.delete(savedReadCache.keys().next().value as string);
}

function cachedSaved(url: string): SavedBody | null | undefined {
  const hit = savedReadCache.get(url);
  if (!hit || Date.now() - hit.at > SAVED_READ_CACHE_MS) return undefined;
  return hit.value;
}

export function savedReadsEnabled() {
  const flag = process.env.FORMFAV_SAVED?.trim().toLowerCase();
  if (flag === "off") return false;
  if (process.env.NODE_ENV === "test") return flag === "on";
  return true;
}

export type SavedSource = "archive" | "snapshot" | "catalog" | "racing" | "history";

export interface SavedBody {
  body: unknown;
  savedAt: string;
  source: "archive" | "snapshot";
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function clip(value: string | null | undefined, max: number) {
  if (!value) return null;
  const text = value.trim();
  if (!text || text.length > max) return null;
  return text;
}

function decodePath(path: string) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function fromUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const endpoint = clip(decodePath(parsed.pathname.replace(/^\/v1(?=\/)/, "")), 200);
  if (!endpoint || !endpoint.startsWith("/")) return null;
  const params: Record<string, string> = {};
  parsed.searchParams.forEach((value, key) => {
    if (key.length <= 40 && value.length <= 300) params[key] = value;
  });
  return { endpoint, params };
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const text = String(value);
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return new Date(at).toISOString();
}

function earlier(times: Array<string | null | undefined>) {
  const kept = times.filter((time): time is string => !!time).sort();
  return kept[0] ?? null;
}

async function quiet<T>(label: string, read: () => Promise<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  if (!savedReadsEnabled()) return null;
  try {
    const { data, error } = await read();
    if (error) {
      if (!schemaMissing(error)) warnOnce(`formfav-saved-${label}`, "[formfav] saved racing data could not be read.");
      return null;
    }
    return data;
  } catch {
    warnOnce(`formfav-saved-${label}`, "[formfav] saved racing data could not be read.");
    return null;
  }
}

function newerSaved(archive: { body: unknown; savedAt: string } | null, snapshot: { body: unknown; savedAt: string } | null): SavedBody | null {
  if (archive && (!snapshot || archive.savedAt >= snapshot.savedAt)) return { body: archive.body, savedAt: archive.savedAt, source: "archive" };
  if (snapshot) return { body: snapshot.body, savedAt: snapshot.savedAt, source: "snapshot" };
  return null;
}

async function readSavedOrThrow<T>(
  read: () => Promise<{ data: T | null; error: { code?: string; message?: string } | null }>,
): Promise<T | null> {
  if (!savedReadsEnabled()) return null;
  const { data, error } = await read();
  if (error) {
    if (schemaMissing(error)) return null;
    throw error;
  }
  return data;
}

/** The newest raw FormFav body saved for this exact request, or null. Lookup failures throw. */
export async function readSavedResponse(url: string): Promise<SavedBody | null> {
  const parsed = fromUrl(url);
  if (!parsed || !savedReadsEnabled()) return null;
  const fields = classify(parsed.endpoint, parsed.params);
  if (!fields.entityKey) return null;
  const cached = cachedSaved(url);
  if (cached !== undefined) return cached;
  const [archive, snapshots] = await Promise.all([
    readSavedOrThrow<Array<{ response: unknown; fetched_at: string }>>(async () =>
      supabase
        .from("formfav_archive")
        .select("response,fetched_at")
        .eq("endpoint", parsed.endpoint)
        .eq("entity_key", fields.entityKey)
        .order("fetched_at", { ascending: false })
        .limit(1),
    ),
    readSavedOrThrow<Array<{ payload: unknown; last_seen_at: string }>>(async () =>
      supabase
        .from("formfav_snapshots")
        .select("payload,last_seen_at")
        .eq("source_endpoint", parsed.endpoint)
        .eq("entity_key", fields.entityKey)
        .order("last_seen_at", { ascending: false })
        .limit(1),
    ),
  ]);
  const archived = archive?.[0];
  const snapped = snapshots?.[0];
  const archivedAt = archived ? iso(archived.fetched_at) : null;
  const snappedAt = snapped ? iso(snapped.last_seen_at) : null;
  const saved = newerSaved(
    archived && archivedAt ? { body: archived.response, savedAt: archivedAt } : null,
    snapped && snappedAt ? { body: snapped.payload, savedAt: snappedAt } : null,
  );
  rememberSaved(url, saved);
  return saved;
}

function meetingsEntityKey(date: string, raceCode: string, timezone: string) {
  return [date, raceCode, timezone].filter(Boolean).join("|");
}

/**
 * Newest stored `/form/meetings` bodies for a date range, keyed by `date|race_code|timezone`.
 * One archive read and one snapshot read replace a lookup per day, code, and zone.
 */
const MEETINGS_RANGE_CACHE_MS = 30_000;
let meetingsRangeCache: { key: string; at: number; value: Map<string, SavedBody> } | null = null;

export async function savedMeetingsRange(from: string, to: string): Promise<Map<string, SavedBody>> {
  const out = new Map<string, SavedBody>();
  if (!savedReadsEnabled() || !DAY.test(from) || !DAY.test(to)) return out;
  const cacheKey = `${from}|${to}`;
  if (meetingsRangeCache && meetingsRangeCache.key === cacheKey && Date.now() - meetingsRangeCache.at < MEETINGS_RANGE_CACHE_MS) {
    return meetingsRangeCache.value;
  }
  // Snapshots keep one newest body per entity. Archive keeps every fetch, so read
  // keys first and only then the newest payload for a key the snapshot missed.
  const snapshots = await quiet<Array<{ entity_key: string | null; payload: unknown; last_seen_at: string }>>("snapshot-meetings", async () =>
    supabase
      .from("formfav_snapshots")
      .select("entity_key,payload,last_seen_at")
      .eq("source_endpoint", "/form/meetings")
      .gte("race_date", from)
      .lte("race_date", to)
      .order("last_seen_at", { ascending: false })
      .limit(500),
  );
  const snapped = new Map<string, { body: unknown; savedAt: string }>();
  for (const row of snapshots ?? []) {
    const key = typeof row.entity_key === "string" ? row.entity_key : "";
    const savedAt = iso(row.last_seen_at);
    if (!key || !savedAt || snapped.has(key)) continue;
    snapped.set(key, { body: row.payload, savedAt });
  }
  const archiveKeys = await quiet<Array<{ entity_key: string | null; fetched_at: string }>>("archive-meetings-keys", async () =>
    supabase
      .from("formfav_archive")
      .select("entity_key,fetched_at")
      .eq("endpoint", "/form/meetings")
      .gte("race_date", from)
      .lte("race_date", to)
      .order("fetched_at", { ascending: false })
      .limit(500),
  );
  const newestArchive = new Map<string, string>();
  for (const row of archiveKeys ?? []) {
    const key = typeof row.entity_key === "string" ? row.entity_key : "";
    const savedAt = iso(row.fetched_at);
    if (!key || !savedAt || newestArchive.has(key)) continue;
    newestArchive.set(key, savedAt);
  }
  const missing = [...newestArchive.entries()].filter(([key, savedAt]) => {
    const snap = snapped.get(key);
    return !snap || savedAt > snap.savedAt;
  });
  const archived = new Map<string, { body: unknown; savedAt: string }>();
  for (let i = 0; i < missing.length; i += 20) {
    const chunk = missing.slice(i, i + 20);
    const keys = chunk.map(([key]) => key);
    const rows = await quiet<Array<{ entity_key: string | null; response: unknown; fetched_at: string }>>("archive-meetings", async () =>
      supabase
        .from("formfav_archive")
        .select("entity_key,response,fetched_at")
        .eq("endpoint", "/form/meetings")
        .in("entity_key", keys)
        .order("fetched_at", { ascending: false })
        .limit(40),
    );
    for (const row of rows ?? []) {
      const key = typeof row.entity_key === "string" ? row.entity_key : "";
      const savedAt = iso(row.fetched_at);
      if (!key || !savedAt || archived.has(key)) continue;
      archived.set(key, { body: row.response, savedAt });
    }
  }
  for (const key of new Set([...archived.keys(), ...snapped.keys()])) {
    const saved = newerSaved(archived.get(key) ?? null, snapped.get(key) ?? null);
    if (saved) out.set(key, saved);
  }
  meetingsRangeCache = { key: cacheKey, at: Date.now(), value: out };
  return out;
}

export function savedMeetingsKey(date: string, raceCode: string, timezone: string) {
  return meetingsEntityKey(date, raceCode, timezone);
}

export interface CatalogMeetingQuery {
  from: string;
  to: string;
  raceCodes: string[];
  timezones: string[];
  countries: string[];
}

interface CatalogMeeting {
  track: string | null;
  slug: string;
  country: string;
  abandoned: boolean;
  races: Record<string, unknown>[];
  date: string;
  raceCode: string;
  timezone: string;
  savedAt: string | null;
}

function moneyFields(prize: unknown, country: string | null, raceClass: unknown, name: unknown) {
  const purse = purseFromFormFav(prize, country);
  const claiming = resolveClaiming({ texts: [raceClass, name], runnerPrices: [] });
  return presentRaceMoney({
    purse: purse.amount,
    purseCurrency: purse.currency,
    claimingPrice: claiming.race.price,
    claimingPriceMin: claiming.race.min,
    claimingPriceMax: claiming.race.max,
  });
}

async function readRangePages(
  label: string,
  table: "formfav_meetings" | "formfav_cards",
  columns: string,
  from: string,
  to: string,
  pageSize: number,
  maxRows: number,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const end = Math.min(offset + pageSize, maxRows) - 1;
    const page = await quiet<Record<string, unknown>[]>(label, async () => {
      const result = await supabase.from(table).select(columns).gte("race_date", from).lte("race_date", to).order("race_date").order("id").range(offset, end);
      return { data: (result.data ?? null) as Record<string, unknown>[] | null, error: result.error };
    });
    if (!page?.length) break;
    out.push(...page);
    if (page.length < pageSize) break;
  }
  return out;
}

function catalogCountry(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "usa") return "us";
  if (raw === "can") return "ca";
  return raw;
}

/** Meetings and race headers stored in the catalog. No horse is added here. */
export async function catalogMeetings(q: CatalogMeetingQuery): Promise<{ meetings: CatalogMeeting[]; savedAt: string | null } | null> {
  if (!savedReadsEnabled() || !DAY.test(q.from) || !DAY.test(q.to)) return null;
  const [meetings, cards] = await Promise.all([
    readRangePages(
      "catalog-meetings",
      "formfav_meetings",
      "code,race_date,slug,timezone,country,track,abandoned,last_seen_at",
      q.from,
      q.to,
      500,
      4000,
    ),
    readRangePages(
      "catalog-cards",
      "formfav_cards",
      "code,race_date,slug,race_number,race_name,distance,race_class,conditions,abandoned,start_time,timezone,field_size,prize_money,last_seen_at",
      q.from,
      q.to,
      1000,
      16000,
    ),
  ]);
  if (!meetings.length) return null;
  const racesByMeeting = new Map<string, Record<string, unknown>[]>();
  let seenCards = 0;
  for (const card of cards ?? []) {
    if (++seenCards % 500 === 0) await yieldLoop();
    const date = iso(card.race_date)?.slice(0, 10) ?? String(card.race_date ?? "").slice(0, 10);
    const slug = typeof card.slug === "string" ? card.slug : "";
    const code = typeof card.code === "string" ? card.code : "";
    if (!date || !slug || !code) continue;
    const list = racesByMeeting.get(`${code}|${date}|${slug}`) ?? [];
    list.push(card);
    racesByMeeting.set(`${code}|${date}|${slug}`, list);
  }
  const out: CatalogMeeting[] = [];
  const times: Array<string | null> = [];
  for (const row of meetings) {
    const date = String(row.race_date ?? "").slice(0, 10);
    const slug = typeof row.slug === "string" ? row.slug : "";
    const code = typeof row.code === "string" ? row.code : "";
    const timezone = typeof row.timezone === "string" ? row.timezone : "";
    const country = catalogCountry(row.country);
    if (!DAY.test(date) || !slug || !q.raceCodes.includes(code) || !q.timezones.includes(timezone) || !q.countries.includes(country)) continue;
    const savedAt = iso(row.last_seen_at);
    times.push(savedAt);
    const races = (racesByMeeting.get(`${code}|${date}|${slug}`) ?? [])
      .map((card) => {
        times.push(iso(card.last_seen_at));
        const number = Number(card.race_number);
        return {
          number: Number.isInteger(number) ? number : null,
          name: typeof card.race_name === "string" ? card.race_name : null,
          distance: typeof card.distance === "string" ? card.distance : null,
          raceClass: typeof card.race_class === "string" ? card.race_class : null,
          abandoned: card.abandoned === true,
          startTime: iso(card.start_time),
          timezone: typeof card.timezone === "string" ? card.timezone : timezone,
          runners: Number.isInteger(Number(card.field_size)) ? Number(card.field_size) : null,
          ...moneyFields(card.prize_money, country, card.race_class, card.race_name),
          conditions: typeof card.conditions === "string" && card.conditions.trim() ? card.conditions : null,
          sexRestriction: sexRestrictionOf({
            conditions: card.conditions,
            raceClass: card.race_class,
            name: card.race_name,
          }),
        };
      })
      .sort((a, b) => (a.number ?? 99) - (b.number ?? 99));
    out.push({
      track: typeof row.track === "string" ? row.track : null,
      slug,
      country,
      abandoned: row.abandoned === true,
      races,
      date,
      raceCode: code,
      timezone,
      savedAt,
    });
  }
  if (!out.length) return null;
  return { meetings: out, savedAt: earlier(times) };
}

interface RaceWhere {
  date: string;
  track: string;
  race: number;
  raceCode: string;
  country: string;
  timezone: string;
}

function text(value: unknown, max: number) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function runnerFromEntry(row: Record<string, unknown>) {
  const name = text(row.horse_name, 120);
  if (!name) return null;
  const program = Number(row.program);
  return {
    number: Number.isInteger(program) ? program : null,
    name,
    jockey: text(row.jockey_name, 120),
    trainer: text(row.trainer_name, 120),
    weight: typeof row.weight === "number" ? row.weight : null,
    claim: typeof row.claim === "number" ? row.claim : null,
    claimingPrice: null,
    barrier: Number.isInteger(Number(row.barrier)) ? Number(row.barrier) : null,
    age: Number.isInteger(Number(row.age)) ? Number(row.age) : null,
    sex: text(row.sex, 40),
    sire: text(row.sire, 120),
    dam: text(row.dam, 120),
    careerPrizeMoney: null,
    form: text(row.form, 40),
    last20Starts: text(row.last20, 80),
    scratched: row.scratched === true,
    stats: null,
    speedMap: null,
    classProfile: null,
    badges: [] as { label: string | null; sentiment: string | null; detail: string | null }[],
  };
}

export interface SavedRace {
  form: Record<string, unknown>;
  predictions: Record<string, unknown> | null;
  results: Record<string, unknown> | null;
  savedAt: string | null;
  source: string;
}

/** One race card from catalog rows Stayblz stored. Null when that race was not stored. */
export async function catalogRace(w: RaceWhere): Promise<SavedRace | null> {
  if (!savedReadsEnabled() || !DAY.test(w.date)) return null;
  const key = raceSourceKey(w);
  const cached = cachedSource(catalogRaceCache, key, RACE_SOURCE_MS);
  if (cached !== undefined) return cached;
  const [cards, entries, predictions] = await Promise.all([
    quiet<Record<string, unknown>[]>("catalog-race", async () =>
      supabase
        .from("formfav_cards")
        .select("*")
        .eq("code", w.raceCode)
        .eq("race_date", w.date)
        .eq("slug", w.track)
        .eq("race_number", w.race)
        .limit(1),
    ),
    quiet<Record<string, unknown>[]>("catalog-entries", async () =>
      supabase.from("formfav_entries").select("*").eq("code", w.raceCode).eq("race_date", w.date).eq("slug", w.track).eq("race_number", w.race).limit(40),
    ),
    quiet<Record<string, unknown>[]>("catalog-predictions", async () =>
      supabase.from("formfav_predictions").select("*").eq("code", w.raceCode).eq("race_date", w.date).eq("slug", w.track).eq("race_number", w.race).limit(1),
    ),
  ]);
  const card = cards?.[0];
  if (!card) {
    if (sourceCacheOn()) rememberSource(catalogRaceCache, key, null, RACE_SOURCE_MAX);
    return null;
  }
  const runners = (entries ?? []).map(runnerFromEntry).filter((row): row is NonNullable<typeof row> => !!row);
  const times = [iso(card.last_seen_at), ...(entries ?? []).map((row) => iso(row.last_seen_at))];
  const country = text(card.country, 8) ?? w.country;
  const form = {
    date: w.date,
    track: text(card.track, 120),
    raceNumber: w.race,
    raceName: text(card.race_name, 300),
    distance: text(card.distance, 40),
    condition: text(card.condition, 80),
    weather: text(card.weather, 80),
    raceClass: text(card.race_class, 300),
    abandoned: card.abandoned === true,
    startTime: iso(card.start_time),
    timezone: text(card.timezone, 64) ?? w.timezone,
    prizeMoney: text(card.prize_money, 80),
    numberOfRunners: runners.length || (Number.isInteger(Number(card.field_size)) ? Number(card.field_size) : null),
    ...moneyFields(card.prize_money, country, card.race_class, card.race_name),
    surface: null,
    runners,
  };
  const prediction = predictions?.[0];
  const predictionRunners = Array.isArray(prediction?.runners) ? prediction.runners : [];
  const results =
    (entries ?? []).some((row) => row.position != null)
      ? {
          status: text(card.status, 40),
          updatedAt: iso(card.last_seen_at),
          revised: false,
          ...moneyFields(card.prize_money, country, card.race_class, card.race_name),
          placings: (entries ?? [])
            .filter((row) => text(row.horse_name, 120))
            .map((row) => ({
              number: Number.isInteger(Number(row.program)) ? Number(row.program) : null,
              name: text(row.horse_name, 120),
              jockey: text(row.jockey_name, 120),
              trainer: text(row.trainer_name, 120),
              barrier: Number.isInteger(Number(row.barrier)) ? Number(row.barrier) : null,
              position: Number.isInteger(Number(row.position)) ? Number(row.position) : null,
              margin: text(row.margin, 40),
              scratched: row.scratched === true,
              startingPrice: typeof row.starting_price === "number" ? row.starting_price : null,
              claimingPrice: null,
            })),
        }
      : null;
  const predicted =
    prediction && predictionRunners.length
      ? {
          confidence: text(prediction.confidence, 40),
          modelVersion: text(prediction.model_version, 80),
          predictedAt: iso(prediction.predicted_at),
          runners: predictionRunners.slice(0, 40).map((runner) => {
            const row = runner && typeof runner === "object" ? (runner as Record<string, unknown>) : {};
            return {
              number: typeof row.number === "number" ? row.number : null,
              name: text(row.name, 120),
              winProb: typeof row.winProb === "number" ? row.winProb : null,
              placeProb: typeof row.placeProb === "number" ? row.placeProb : null,
              rank: typeof row.rank === "number" ? row.rank : typeof row.modelRank === "number" ? row.modelRank : null,
            };
          }),
        }
      : null;
  if (prediction) times.push(iso(prediction.last_seen_at));
  const saved = { form, predictions: predicted, results, savedAt: earlier(times), source: "catalog" };
  if (sourceCacheOn()) rememberSource(catalogRaceCache, key, saved, RACE_SOURCE_MAX);
  return saved;
}

function foldTrack(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** One published racing card. Two tracks that fold to the same name are not used. */
export async function racingRace(w: RaceWhere): Promise<SavedRace | null> {
  if (!savedReadsEnabled() || !DAY.test(w.date) || (w.country !== "us" && w.country !== "ca")) return null;
  if (w.raceCode === "greyhounds") return null;
  const key = raceSourceKey(w);
  const cached = cachedSource(racingRaceCache, key, RACE_SOURCE_MS);
  if (cached !== undefined) return cached;
  const index = await publishedRacingIndex(w.date);
  if (!index) {
    if (sourceCacheOn()) rememberSource(racingRaceCache, key, null, RACE_SOURCE_MAX);
    return null;
  }
  const days = index.days;
  const tracks = index.tracks;
  const want = foldTrack(w.track);
  const wantKey = canonicalTrack(w.track)?.key ?? "";
  const matched = tracks.filter((track) => {
    const country = String(track.country ?? "").toLowerCase();
    if (country && country !== w.country) return false;
    const name = foldTrack(String(track.name ?? ""));
    const code = foldTrack(String(track.code ?? ""));
    if (want === name || (code.length >= 3 && want === code)) return true;
    const nameKey = canonicalTrack(String(track.name ?? ""))?.key ?? "";
    const codeKey = canonicalTrack(String(track.code ?? ""))?.key ?? "";
    return !!wantKey && (wantKey === nameKey || wantKey === codeKey);
  });
  if (matched.length !== 1) return null;
  const provider = typeof matched[0].source === "string" ? matched[0].source : "";
  if (!sourceLicensed(provider)) return null;
  const day = days.find((row) => String(row.track_id) === String(matched[0].id));
  if (!day) return null;
  const races = await quiet<Record<string, unknown>[]>("racing-races", async () =>
    supabase
      .from("racing_races")
      .select("id,name,surface,breed,post_time,distance_value,distance_unit,purse,currency,status,updated_at")
      .eq("day_id", day.id)
      .eq("race_number", w.race)
      .limit(2),
  );
  if (!races || races.length !== 1) return null;
  const race = races[0];
  const breed = String(race.breed ?? "");
  if (w.raceCode === "harness" && breed !== "harness") return null;
  if (w.raceCode === "gallops" && breed === "harness") return null;
  const runners = await quiet<Record<string, unknown>[]>("racing-runners", async () =>
    supabase.from("racing_runners").select("horse_id,jockey_id,trainer_id,program_number,scratched,finish_position,morning_line,updated_at").eq("race_id", race.id).limit(40),
  );
  if (!runners?.length) return null;
  const horseIds = [...new Set(runners.map((row) => String(row.horse_id)))];
  const personIds = [...new Set(runners.flatMap((row) => [row.jockey_id, row.trainer_id]).filter((id): id is string => typeof id === "string"))];
  const [horses, people] = await Promise.all([
    quiet<Record<string, unknown>[]>("racing-horses", async () =>
      supabase.from("racing_horses").select("id,name,sire,dam").in("id", horseIds).limit(40),
    ),
    personIds.length
      ? quiet<Record<string, unknown>[]>("racing-people", async () => supabase.from("racing_people").select("id,name").in("id", personIds).limit(80))
      : Promise.resolve([] as Record<string, unknown>[]),
  ]);
  if (!horses) return null;
  const horseById = new Map(horses.map((row) => [String(row.id), row]));
  const personById = new Map((people ?? []).map((row) => [String(row.id), text(row.name, 120)]));
  const cardRunners = runners
    .map((row) => {
      const horse = horseById.get(String(row.horse_id));
      const name = text(horse?.name, 120);
      if (!name) return null;
      const program = Number(String(row.program_number ?? "").replace(/[^0-9].*$/, ""));
      return {
        number: Number.isInteger(program) ? program : null,
        name,
        jockey: typeof row.jockey_id === "string" ? personById.get(row.jockey_id) ?? null : null,
        trainer: typeof row.trainer_id === "string" ? personById.get(row.trainer_id) ?? null : null,
        weight: null,
        claim: null,
        claimingPrice: null,
        barrier: null,
        age: null,
        sex: null,
        sire: text(horse?.sire, 120),
        dam: text(horse?.dam, 120),
        careerPrizeMoney: null,
        form: null,
        last20Starts: null,
        scratched: row.scratched === true,
        stats: null,
        speedMap: null,
        classProfile: null,
        badges: [] as { label: string | null; sentiment: string | null; detail: string | null }[],
        position: Number.isInteger(Number(row.finish_position)) ? Number(row.finish_position) : null,
      };
    })
    .filter((row): row is NonNullable<typeof row> => !!row);
  if (!cardRunners.length) return null;
  const purse = typeof race.purse === "number" ? race.purse : null;
  const currency = text(race.currency, 3);
  const form = {
    date: w.date,
    track: text(matched[0].name, 120),
    raceNumber: w.race,
    raceName: text(race.name, 300),
    distance: race.distance_value != null ? `${race.distance_value}${race.distance_unit ?? ""}` : null,
    condition: null,
    weather: null,
    raceClass: null,
    abandoned: race.status === "cancelled",
    startTime: null,
    timezone: w.timezone,
    prizeMoney: purse != null ? String(purse) : null,
    numberOfRunners: cardRunners.length,
    ...presentRaceMoney({ purse, purseCurrency: currency, claimingPrice: null, claimingPriceMin: null, claimingPriceMax: null }),
    surface: text(race.surface, 20),
    runners: cardRunners.map(({ position: _position, ...runner }) => runner),
  };
  const finished = cardRunners.some((runner) => runner.position != null);
  const results = finished
    ? {
        status: "final",
        updatedAt: iso(race.updated_at),
        revised: false,
        ...presentRaceMoney({ purse, purseCurrency: currency, claimingPrice: null, claimingPriceMin: null, claimingPriceMax: null }),
        placings: cardRunners.map((runner) => ({
          number: runner.number,
          name: runner.name,
          jockey: runner.jockey,
          trainer: runner.trainer,
          barrier: null,
          position: runner.position,
          margin: null,
          scratched: runner.scratched,
          startingPrice: null,
          claimingPrice: null,
        })),
      }
    : null;
  const saved = {
    form,
    predictions: null,
    results,
    savedAt: earlier([iso(day.updated_at), iso(day.published_at), iso(race.updated_at), ...runners.map((row) => iso(row.updated_at))]),
    source: provider || "stayblz",
  };
  if (sourceCacheOn()) rememberSource(racingRaceCache, key, saved, RACE_SOURCE_MAX);
  return saved;
}

export interface ArchiveRaceResults {
  results: Record<string, unknown>;
  savedAt: string | null;
}

function finishOf(value: unknown) {
  const position = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isInteger(position) && position >= 1 ? position : null;
}

function programOf(value: unknown) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
  if (typeof value !== "string") return null;
  const program = Number(value.replace(/[^0-9].*$/, ""));
  return Number.isInteger(program) && program >= 1 ? program : null;
}

function priceOf(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const price = Number(trimmed);
  return Number.isFinite(price) ? price : null;
}

function archiveTrackMatch(row: Record<string, unknown>, w: RaceWhere) {
  const slug = text(row.track_slug, 80);
  if (slug && slug === w.track) return true;
  const want = foldTrack(w.track);
  const wantKey = canonicalTrack(w.track)?.key ?? "";
  const name = foldTrack(String(row.track_name ?? ""));
  const slugFold = foldTrack(slug ?? "");
  if (want && (want === name || want === slugFold)) return true;
  const nameKey = canonicalTrack(String(row.track_name ?? ""))?.key ?? "";
  const slugKey = canonicalTrack(slug ?? "")?.key ?? "";
  return !!wantKey && (wantKey === nameKey || wantKey === slugKey);
}

/**
 * Official finish Stayblz already stored in results_archive_races.
 * Null when that race has no stored finish. A missing table is an empty answer.
 * Nothing here calls FormFav or invents a horse, a finish, or a price.
 */
export async function archiveRaceResults(w: RaceWhere): Promise<ArchiveRaceResults | null> {
  if (!savedReadsEnabled() || !DAY.test(w.date)) return null;
  const key = raceSourceKey(w);
  const cached = cachedSource(archiveResultsCache, key, RACE_SOURCE_MS);
  if (cached !== undefined) return cached;
  const rows = await quiet<Record<string, unknown>[]>("archive-race-results", async () =>
    supabase
      .from("results_archive_races")
      .select("race_date,track_slug,track_name,country,code,race_number,race_class,purse,finishing_order,scratches,updated_at")
      .eq("race_date", w.date)
      .eq("code", w.raceCode)
      .eq("race_number", w.race)
      .limit(8),
  );
  const matched = (rows ?? []).filter((row) => {
    const country = text(row.country, 8);
    if (country && country !== w.country) return false;
    return archiveTrackMatch(row, w);
  });
  if (matched.length !== 1) {
    if (sourceCacheOn()) rememberSource(archiveResultsCache, key, null, RACE_SOURCE_MAX);
    return null;
  }
  const row = matched[0];
  const order = Array.isArray(row.finishing_order) ? row.finishing_order : [];
  const placings: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const item of order) {
    const runner = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    if (!runner) continue;
    const name = text(runner.name, 120);
    const position = finishOf(runner.finish);
    if (!name || position == null) continue;
    seen.add(name.toLowerCase());
    placings.push({
      number: programOf(runner.program),
      name,
      jockey: text(runner.jockey, 120),
      trainer: text(runner.trainer, 120),
      barrier: programOf(runner.post),
      position,
      margin: text(runner.margin, 40),
      scratched: false,
      startingPrice: priceOf(runner.odds),
      claimingPrice: null,
    });
  }
  if (!placings.length) {
    if (sourceCacheOn()) rememberSource(archiveResultsCache, key, null, RACE_SOURCE_MAX);
    return null;
  }
  const scratches = Array.isArray(row.scratches) ? row.scratches : [];
  for (const item of scratches) {
    const name = text(item, 120);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    placings.push({
      number: null,
      name,
      jockey: null,
      trainer: null,
      barrier: null,
      position: null,
      margin: null,
      scratched: true,
      startingPrice: null,
      claimingPrice: null,
    });
  }
  const country = text(row.country, 8) ?? w.country;
  const saved = {
    results: {
      status: "final",
      updatedAt: iso(row.updated_at),
      revised: false,
      ...moneyFields(row.purse, country, row.race_class, null),
      placings,
    },
    savedAt: iso(row.updated_at),
  };
  if (sourceCacheOn()) rememberSource(archiveResultsCache, key, saved, RACE_SOURCE_MAX);
  return saved;
}

/** True when a stored FormFav /results body already has an official finish. */
export function storedResultsAreOfficial(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const root = body as Record<string, unknown>;
  const status = String(root.resultStatus ?? root.status ?? "").toLowerCase();
  if (status === "final" || status === "abandoned") return true;
  const placings = Array.isArray(root.placings) ? root.placings : [];
  return placings.some((item) => {
    const row = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    return !!row && finishOf(row.position) != null;
  });
}

const COUNTRY_CODE: Record<string, string> = {
  us: "us",
  usa: "us",
  ca: "ca",
  can: "ca",
  gb: "gb",
  gbr: "gb",
  uk: "gb",
  ie: "ie",
  ire: "ie",
  fr: "fr",
  fra: "fr",
  hk: "hk",
  hkg: "hk",
};

function countryCode(value: unknown) {
  const text = String(value ?? "").trim().toLowerCase();
  return COUNTRY_CODE[text] ?? null;
}

function publishedCode(breed: unknown): "gallops" | "harness" | null {
  if (breed === "harness") return "harness";
  if (breed === "thoroughbred" || breed === "quarter_horse") return "gallops";
  return null;
}

function publishedSlug(name: string, code: string) {
  const kebab = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (kebab.length >= 2 && kebab.length <= 80) return kebab;
  return code.toLowerCase();
}

export interface OwnMeeting {
  track: string | null;
  slug: string;
  country: string;
  abandoned: boolean;
  races: Record<string, unknown>[];
  date: string;
  raceCode: string;
  timezone: string;
  savedAt: string | null;
  source: string;
}

/** Published Stayblz cards whose source is allowed to be shown. Drafts, including an unlicensed Equibase file, are left out. */
export async function ownMeetings(q: CatalogMeetingQuery): Promise<{ meetings: OwnMeeting[]; savedAt: string | null } | null> {
  if (!savedReadsEnabled() || !DAY.test(q.from) || !DAY.test(q.to)) return null;
  const days = await quiet<Record<string, unknown>[]>("own-days", async () =>
    supabase.from("racing_days").select("id,track_id,race_date,status,source,published_at,updated_at").gte("race_date", q.from).lte("race_date", q.to).eq("status", "published").limit(200),
  );
  if (!days?.length) return null;
  const licensed = days.filter((day) => sourceLicensed(typeof day.source === "string" ? day.source : ""));
  if (!licensed.length) return null;
  const trackIds = [...new Set(licensed.map((day) => String(day.track_id)))];
  const dayIds = licensed.map((day) => String(day.id));
  const [tracks, races] = await Promise.all([
    quiet<Record<string, unknown>[]>("own-tracks", async () =>
      supabase.from("racing_tracks").select("id,name,code,country,source,breed").in("id", trackIds).limit(200),
    ),
    quiet<Record<string, unknown>[]>("own-races", async () =>
      supabase.from("racing_races").select("day_id,race_number,name,breed,post_time,distance_value,distance_unit,surface,purse,currency,status,conditions,updated_at").in("day_id", dayIds).limit(2000),
    ),
  ]);
  if (!tracks || !races) return null;
  const trackById = new Map(tracks.map((track) => [String(track.id), track]));
  const racesByDay = new Map<string, Record<string, unknown>[]>();
  for (const race of races) {
    const list = racesByDay.get(String(race.day_id)) ?? [];
    list.push(race);
    racesByDay.set(String(race.day_id), list);
  }
  const meetings: OwnMeeting[] = [];
  const times: Array<string | null> = [];
  for (const day of licensed) {
    const track = trackById.get(String(day.track_id));
    if (!track || !sourceLicensed(typeof track.source === "string" ? track.source : "")) continue;
    const country = countryCode(track.country);
    const name = text(track.name, 80);
    const code = text(track.code, 6);
    if (!country || !name || !code || !q.countries.includes(country)) continue;
    const date = String(day.race_date ?? "").slice(0, 10);
    if (!DAY.test(date)) continue;
    const provider = (typeof day.source === "string" && day.source) || (typeof track.source === "string" && track.source) || "stayblz";
    const savedAt = iso(day.published_at) ?? iso(day.updated_at);
    times.push(savedAt);
    const grouped = new Map<"gallops" | "harness", Record<string, unknown>[]>();
    for (const race of racesByDay.get(String(day.id)) ?? []) {
      const kind = publishedCode(race.breed) ?? publishedCode(track.breed);
      if (!kind || !q.raceCodes.includes(kind)) continue;
      const number = Number(race.race_number);
      if (!Number.isInteger(number)) continue;
      times.push(iso(race.updated_at));
      const claiming = claimingFromCondition(typeof race.conditions === "string" ? race.conditions : null);
      const purse = typeof race.purse === "number" ? race.purse : null;
      const currency = text(race.currency, 3);
      const list = grouped.get(kind) ?? [];
      list.push({
        number,
        name: text(race.name, 120),
        distance: race.distance_value != null ? `${race.distance_value}${text(race.distance_unit, 12) ?? ""}` : null,
        raceClass: text(race.conditions, 120),
        abandoned: race.status === "cancelled",
        startTime: null,
        timezone: q.timezones[0] ?? "",
        runners: null,
        surface: text(race.surface, 20),
        ...presentRaceMoney({
          purse,
          purseCurrency: currency,
          claimingPrice: claiming?.price ?? null,
          claimingPriceMin: claiming?.min ?? null,
          claimingPriceMax: claiming?.max ?? null,
        }),
        conditions: text(race.conditions, 300),
        sexRestriction: sexRestrictionOf({
          conditions: race.conditions,
          name: race.name,
        }),
      });
      grouped.set(kind, list);
    }
    for (const [raceCode, raceList] of grouped) {
      if (!raceList.length) continue;
      raceList.sort((a, b) => Number(a.number) - Number(b.number));
      meetings.push({
        track: name,
        slug: publishedSlug(name, code),
        country,
        abandoned: raceList.every((race) => race.abandoned === true),
        races: raceList,
        date,
        raceCode,
        timezone: q.timezones[0] ?? "",
        savedAt,
        source: provider,
      });
    }
  }
  if (!meetings.length) return null;
  return { meetings, savedAt: earlier(times) };
}

/** A day for the A–Z index, built only from catalog rows. Null when that day was not stored. */
export async function catalogIndexDay(date: string, code: "gallops" | "harness") {
  const found = await catalogMeetings({ from: date, to: date, raceCodes: [code], timezones: ["America/New_York", "America/Los_Angeles"], countries: ["us", "ca"] });
  if (!found) return null;
  const entries = await quiet<Record<string, unknown>[]>("catalog-index-entries", async () =>
    supabase.from("formfav_entries").select("*").eq("code", code).eq("race_date", date).limit(4000),
  );
  const byRace = new Map<string, Record<string, unknown>[]>();
  for (const row of entries ?? []) {
    const slug = typeof row.slug === "string" ? row.slug : "";
    const number = Number(row.race_number);
    if (!slug || !Number.isInteger(number)) continue;
    const list = byRace.get(`${slug}|${number}`) ?? [];
    list.push(row);
    byRace.set(`${slug}|${number}`, list);
  }
  const meetings = found.meetings
    .filter((meeting) => meeting.timezone === "America/New_York" || !found.meetings.some((other) => other.slug === meeting.slug && other.country === meeting.country && other.timezone === "America/New_York"))
    .map((meeting) => ({
      track: meeting.track,
      slug: meeting.slug,
      country: meeting.country,
      races: meeting.races.map((race) => {
        const number = typeof race.number === "number" ? race.number : null;
        const stored = number == null ? [] : (byRace.get(`${meeting.slug}|${number}`) ?? []);
        const runners = stored
          .map((row) => {
            const name = text(row.horse_name, 120);
            if (!name) return null;
            return {
              name,
              jockey: text(row.jockey_name, 120),
              trainer: text(row.trainer_name, 120),
              number: Number.isInteger(Number(row.program)) ? Number(row.program) : null,
              position: Number.isInteger(Number(row.position)) ? Number(row.position) : null,
              scratched: row.scratched === true,
              claimingPrice: null,
            };
          })
          .filter((row): row is NonNullable<typeof row> => !!row);
        return {
          number,
          name: typeof race.name === "string" ? race.name : null,
          distance: typeof race.distance === "string" ? race.distance : null,
          raceClass: typeof race.raceClass === "string" ? race.raceClass : null,
          startTime: typeof race.startTime === "string" ? race.startTime : null,
          status: runners.some((runner) => runner.position != null) ? "final" : null,
          abandoned: race.abandoned === true,
          purse: typeof race.purse === "number" ? race.purse : null,
          purseCurrency: typeof race.purseCurrency === "string" ? race.purseCurrency : null,
          purseFormatted: typeof race.purseFormatted === "string" ? race.purseFormatted : null,
          claimingPrice: typeof race.claimingPrice === "number" ? race.claimingPrice : null,
          claimingPriceMin: typeof race.claimingPriceMin === "number" ? race.claimingPriceMin : null,
          claimingPriceMax: typeof race.claimingPriceMax === "number" ? race.claimingPriceMax : null,
          conditions: typeof race.conditions === "string" && race.conditions ? race.conditions : null,
          sexRestriction: sexRestrictionOf(race),
          runners,
        };
      }),
    }));
  return {
    v: 1 as const,
    date,
    code,
    complete: false,
    money: true,
    meetings,
    fromSaved: true,
    savedAt: found.savedAt,
  };
}
