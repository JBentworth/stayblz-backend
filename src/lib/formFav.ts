/**
 * FormFav (https://formfav.com/docs): racing form, results, model predictions and jockey/trainer/runner/track stats,
 * shown in Stayblz Data → FormFav. The browser never talks to FormFav: it asks our server, which adds the key
 * (FORMFAV_API_KEY, kept on Render) and returns trimmed shapes. Without a key the tab says the data isn't available.
 *
 * The quota is per FormFav account (Premium: 100,000 requests per rolling 24 h, 250 per 10 s), shared by every
 * member, so answers are cached in memory and identical requests in flight share one call. Live prices are not used.
 * Each successful body is copied into the private formfav_archive and formfav_snapshots tables
 * (lib/formFavArchive.ts) without another FormFav call, and the races, entries and people in it are upserted.
 * Tests never reach FormFav (see setFormFavFetch).
 */
import { noteFormFavResponse } from "./formFavArchive";
import { applyHrnMeetings, applyHrnRace } from "./hrnRaceMoney";
import { applyFormFavCardFields, attachStoredCardFields } from "./formFavCardFields";
import { moneyAmount, presentRaceMoney, purseFromFormFav, resolveClaiming } from "./raceMoney";
const API = "https://api.formfav.com/v1";
const TIMEOUT_MS = 8000;
const MAX_CACHE = 500;
const MIN = 60_000;

/** A FormFav answer we can't use: 400 = FormFav refused the request, 404 = no such race/person/venue, 503 = unavailable. */
export class FormFavError extends Error {
  constructor(readonly status: number) {
    super(`formfav_${status}`);
  }
}

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher | null = null;
/** For tests: stand in for FormFav. */
export function setFormFavFetch(fn: Fetcher | null) {
  fetcher = fn;
  keyAnswer = null;
  cache.clear();
  inflight.clear();
  dayHold.clear();
}

/** Drop the short FormFav answers. The last good meeting day is kept. */
export function clearFormFavReadCache() {
  cache.clear();
  inflight.clear();
}

/**
 * The FormFav quota is shared by every member, so each person gets 60 FormFav-backed requests a minute (cached answers
 * count too), across Stayblz Data and Virtual Stayblz's Racing horses.
 */
const recent = new Map<string, number[]>();
export function formFavAllowed(id: string) {
  const now = Date.now();
  const hits = (recent.get(id) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= 60) return false;
  hits.push(now);
  recent.set(id, hits);
  if (recent.size > 5000) recent.delete(recent.keys().next().value as string);
  return true;
}

export function formFavKey() {
  if (process.env.NODE_ENV === "test" && !fetcher) return null;
  const key = process.env.FORMFAV_API_KEY?.trim();
  return key || null;
}

/**
 * What FormFav last said about our key: "refused" after a 401 (wrong, expired or switched off), "ok" after any good
 * answer, null before the first one. A dead key used to look fine ("enabled") while every page failed (2026-12-16).
 */
let keyAnswer: "ok" | "refused" | null = null;
function noteKeyAnswer(status: number, ok: boolean) {
  const next = ok ? "ok" : status === 401 ? "refused" : keyAnswer;
  if (next === "refused" && keyAnswer !== "refused")
    console.error("[formfav] FormFav refuses our access (401). How to replace it: docs/production-config.md, Changing a setting.");
  keyAnswer = next;
}
/** For GET /api/status: off = no key, checking = not used yet since the start, failing = FormFav refuses the key. */
export const raceDataState = (): "on" | "off" | "checking" | "failing" =>
  !formFavKey() ? "off" : keyAnswer === "refused" ? "failing" : keyAnswer === "ok" ? "on" : "checking";

const STALE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; until: number; value: unknown }>();
const inflight = new Map<string, Promise<unknown>>();

export type Params = Record<string, string | number | undefined>;

function urlFor(path: string, params: Params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
  const query = qs.toString();
  return `${API}${path}${query ? `?${query}` : ""}`;
}

async function fetchUrl(url: string): Promise<any> {
  const key = formFavKey();
  if (!key) throw new FormFavError(503);
  let res: Response;
  try {
    res = await (fetcher ?? fetch)(url, { headers: { "X-API-Key": key, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new FormFavError(503);
  }
  noteKeyAnswer(res.status, res.ok);
  if (!res.ok) throw new FormFavError(res.status === 404 ? 404 : res.status === 400 || res.status === 422 ? 400 : 503);
  try {
    const body = await res.json();
    // Copy the raw body aside. A failed copy must not turn a good FormFav answer into an error.
    try {
      noteFormFavResponse(url, res.status, body);
    } catch (error) {
      const detail = ((error as { message?: string })?.message ?? "no detail").replace(/fk_[A-Za-z0-9_-]+/g, "[redacted]");
      console.error("[formfav-archive] save failed:", detail.slice(0, 180));
    }
    return body;
  } catch (error) {
    if (error instanceof FormFavError) throw error;
    throw new FormFavError(503);
  }
}

/** One uncached GET (for the A–Z index in lib/formFavIndex.ts, which keeps its own copy of what it reads). */
export const fetchJson = (path: string, params: Params) => fetchUrl(urlFor(path, params));

/** GET path?params → shape(body), cached for ttl(body) ms. */
async function call<T>(path: string, params: Params, ttl: number | ((body: any) => number), shape: (body: any) => T): Promise<T> {
  if (!formFavKey()) throw new FormFavError(503);
  const url = urlFor(path, params);
  const hit = cache.get(url);
  if (hit && Date.now() < hit.until) return hit.value as T;
  const running = inflight.get(url);
  if (running) return running as Promise<T>;
  const job = (async () => {
    const body = await fetchUrl(url);
    const value = shape(body);
    const life = typeof ttl === "function" ? ttl(body) : ttl;
    cache.set(url, { at: Date.now(), until: Date.now() + life, value });
    while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value as string);
    return value;
  })();
  inflight.set(url, job);
  try {
    return await job;
  } catch (error) {
    // Upstream timeout or quota: serve the last good body for a few minutes instead of 503.
    const stale = cache.get(url);
    if (error instanceof FormFavError && error.status === 503 && stale && Date.now() - stale.at < STALE_MS) return stale.value as T;
    throw error;
  } finally {
    inflight.delete(url);
  }
}

// ── small helpers: copy only what we expect, with the type we expect ──────────────────────────────────────────────
export const str = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 300) : null);
export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const bool = (v: unknown) => v === true;
export const list = (v: unknown, max = 200): any[] => (Array.isArray(v) ? v.slice(0, max) : []);
const obj = (v: unknown): Record<string, any> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null);
/** A plain JSON stats block (numbers/strings/bools, nested once), or null. */
function block(v: unknown, depth = 2): any {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") return v.slice(0, 300);
  if (typeof v === "boolean") return v;
  if (depth <= 0) return null;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => block(x, depth - 1));
  const o = obj(v);
  if (!o) return null;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o).slice(0, 60)) out[k] = block(o[k], depth - 1);
  return out;
}

export type RaceCode = "gallops" | "harness" | "greyhounds";
export interface Where {
  date: string;
  raceCode: RaceCode;
  timezone: string;
}
export interface RaceWhere extends Where {
  track: string;
  race: number;
  country: string;
}

/** A published claiming tag on a runner. FormFav's `claim` is an apprentice weight allowance and is not read here. */
function runnerClaimTag(r: any): number | null {
  if (!r || typeof r !== "object") return null;
  for (const key of ["claimingPrice", "claimPrice", "claim_price", "claim_price_usd"]) {
    if (key in r) return moneyAmount(r[key]);
  }
  return null;
}

function raceMoneyFields(input: { prizeMoney: unknown; country?: string | null; raceClass?: unknown; name?: unknown; runnerPrices?: unknown[] }) {
  const purse = purseFromFormFav(input.prizeMoney, input.country);
  const claiming = resolveClaiming({
    texts: [input.raceClass, input.name],
    runnerPrices: input.runnerPrices ?? [],
  });
  return {
    fields: presentRaceMoney({
      purse: purse.amount,
      purseCurrency: purse.currency,
      claimingPrice: claiming.race.price,
      claimingPriceMin: claiming.race.min,
      claimingPriceMax: claiming.race.max,
    }),
    perRunner: claiming.perRunner,
  };
}

function raceHead(b: any) {
  return {
    date: str(b?.date),
    track: str(b?.track),
    raceNumber: num(b?.raceNumber),
    raceName: str(b?.raceName),
    distance: str(b?.distance),
    condition: str(b?.condition),
    weather: str(b?.weather),
    raceClass: str(b?.raceClass),
    abandoned: bool(b?.abandoned),
    startTime: str(b?.startTime),
    timezone: str(b?.timezone),
    prizeMoney: str(b?.prizeMoney),
    numberOfRunners: num(b?.numberOfRunners),
  };
}

export async function status() {
  // A key FormFav refuses is as good as none. The index keeps trying, so this turns back on by itself.
  return { enabled: !!formFavKey() && keyAnswer !== "refused" };
}

/** Meetings on a day for one race code; `timezone` decides which racing falls on `date`. */
function meetingsOn(w: Where) {
  // A day that's over doesn't change much any more; today and later can (scratchings, abandonments).
  const past = w.date < new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  return call("/form/meetings", { date: w.date, race_code: w.raceCode, timezone: w.timezone }, past ? 60 * MIN : 5 * MIN, (b) => ({
    date: str(b?.date),
    raceCode: str(b?.raceType),
    meetings: list(b?.meetings, 300).map((m) => ({
      track: str(m?.track),
      slug: str(m?.slug),
      country: str(m?.country),
      abandoned: bool(m?.abandoned),
      races: list(m?.races, 30).map((r) => ({
        number: num(r?.raceNumber),
        name: str(r?.raceName),
        distance: str(r?.distance),
        raceClass: str(r?.raceClass),
        abandoned: bool(r?.abandoned),
        startTime: str(r?.startTime),
        timezone: str(r?.timezone),
        runners: num(r?.numberOfRunners),
        ...raceMoneyFields({
          prizeMoney: r?.prizeMoney,
          country: str(m?.country),
          raceClass: r?.raceClass,
          name: r?.raceName,
        }).fields,
      })),
    })),
  }));
}

/** Stayblz Data shows North American racing only, by New York or Los Angeles days. */
export const COUNTRIES = ["us", "ca"] as const;
/**
 * Stayblz only shows United States and Canada racing. FormFav writes countries as "us"/"ca" on meetings and as
 * "USA"/"CAN" on runners; both count, any case.
 */
export const isNorthAmerica = (country: unknown) => typeof country === "string" && ["us", "ca", "usa", "can"].includes(country.trim().toLowerCase());
export const TIMEZONES = ["America/New_York", "America/Los_Angeles"] as const;
export const RACE_CODES = ["gallops", "harness", "greyhounds"] as const;
/** Longest range of days one request may cover (days × codes × zones FormFav calls). */
export const MAX_RANGE_DAYS = 7;
const DAY_HOLD_MS = 24 * 60 * 60 * 1000;
type HeldMeeting = {
  track: string | null;
  slug: string;
  country: string;
  abandoned: boolean;
  races: unknown[];
  date: string;
  raceCode: string;
  timezone: string;
};
type DayHold = { at: number; meetings: HeldMeeting[] };
const dayHold = new Map<string, DayHold>();

function dayKey(date: string, q: MeetingsQuery) {
  return [date, [...q.raceCodes].join(","), [...q.timezones].join(","), [...q.countries].join(",")].join("|");
}

/** The public meeting only. Odds, prices and anything else FormFav sent are not kept. */
function heldMeetings(rows: HeldMeeting[]): HeldMeeting[] {
  return rows.map((row) => ({
    track: row.track,
    slug: row.slug,
    country: row.country,
    abandoned: row.abandoned,
    races: row.races.map((race) => {
      const item = race as Record<string, unknown>;
      return {
        number: item.number ?? null,
        name: item.name ?? null,
        distance: item.distance ?? null,
        raceClass: item.raceClass ?? null,
        abandoned: item.abandoned === true,
        startTime: item.startTime ?? null,
        timezone: item.timezone ?? null,
        runners: item.runners ?? null,
        purse: item.purse ?? null,
        purseCurrency: item.purseCurrency ?? null,
        purseFormatted: item.purseFormatted ?? null,
        claimingPrice: item.claimingPrice ?? null,
        claimingPriceMin: item.claimingPriceMin ?? null,
        claimingPriceMax: item.claimingPriceMax ?? null,
      };
    }),
    date: row.date,
    raceCode: row.raceCode,
    timezone: row.timezone,
  }));
}

function rememberDay(date: string, q: MeetingsQuery, meetings: HeldMeeting[]) {
  dayHold.set(dayKey(date, q), { at: Date.now(), meetings: heldMeetings(meetings) });
  while (dayHold.size > 400) dayHold.delete(dayHold.keys().next().value as string);
}

function heldDay(date: string, q: MeetingsQuery): HeldMeeting[] | null {
  const hit = dayHold.get(dayKey(date, q));
  if (!hit || Date.now() - hit.at > DAY_HOLD_MS) return null;
  return hit.meetings;
}

export interface MeetingsQuery {
  from: string;
  to: string;
  raceCodes: RaceCode[];
  timezones: string[];
  countries: string[];
}

function days(from: string, to: string) {
  const out: string[] = [];
  for (let at = Date.parse(`${from}T12:00:00Z`); out.length < MAX_RANGE_DAYS; at += 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    if (day > to) break;
    out.push(day);
  }
  return out;
}

/**
 * Meetings for every day in from…to, every chosen code and time zone, kept to the chosen countries. The same meeting
 * seen under both zones (or both sides of midnight) is listed once, under the first day/zone it was found. Each meeting
 * carries the date, code and zone FormFav knows it by, which is what opening one of its races needs.
 * Some lookups failing still returns the rest (`partial: true`); all failing is an error.
 */
export async function meetings(q: MeetingsQuery) {
  const jobs: Where[] = [];
  for (const date of days(q.from, q.to))
    for (const raceCode of q.raceCodes) for (const timezone of q.timezones) jobs.push({ date, raceCode, timezone });
  // Every code and zone for these days starts together. A pool that waited on each call made one slow day block the next.
  const settled = await Promise.all(
    jobs.map((job) =>
      meetingsOn(job).then(
        (value) => ({ status: "fulfilled" as const, value, job }),
        (reason) => ({ status: "rejected" as const, reason, job }),
      ),
    ),
  );
  const failed = settled.filter((row) => row.status === "rejected");
  if (jobs.length && failed.length === jobs.length) {
    const recovered: HeldMeeting[] = [];
    for (const date of days(q.from, q.to)) {
      const held = heldDay(date, q);
      if (held) recovered.push(...held);
    }
    if (!recovered.length) throw (failed[0] as { reason: unknown }).reason;
    return applyHrnMeetings({ from: q.from, to: q.to, partial: true, stale: true, meetings: recovered });
  }

  const seen = new Set<string>();
  const out: Array<HeldMeeting & { slug: string; country: string; firstStart: string }> = [];
  for (const row of settled) {
    if (row.status !== "fulfilled") continue;
    for (const m of row.value.meetings) {
      if (!m.slug || !m.country || !q.countries.includes(m.country)) continue;
      const first = m.races.find((r) => r.startTime)?.startTime ?? row.job.date;
      const key = `${row.job.raceCode}|${m.country}|${m.slug}|${first.slice(0, 13)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        track: m.track,
        slug: m.slug,
        country: m.country,
        abandoned: m.abandoned,
        races: m.races,
        date: row.job.date,
        raceCode: row.job.raceCode,
        timezone: row.job.timezone,
        firstStart: first,
      });
    }
  }
  out.sort((a, b) => a.firstStart.localeCompare(b.firstStart) || (a.track ?? "").localeCompare(b.track ?? ""));
  const byDate = new Map<string, HeldMeeting[]>();
  for (const row of out) {
    const { firstStart: _first, ...meeting } = row;
    const list = byDate.get(meeting.date) ?? [];
    list.push(meeting);
    byDate.set(meeting.date, list);
  }
  for (const date of days(q.from, q.to)) {
    const dayJobs = settled.filter((row) => row.job.date === date);
    if (dayJobs.some((row) => row.status === "fulfilled")) rememberDay(date, q, byDate.get(date) ?? []);
  }
  return applyHrnMeetings({
    from: q.from,
    to: q.to,
    partial: failed.length > 0,
    meetings: out.map(({ firstStart: _first, ...meeting }) => meeting),
  });
}

const raceParams = (w: RaceWhere): Params => ({ date: w.date, track: w.track, race: w.race, race_code: w.raceCode, country: w.country, timezone: w.timezone });

function form(w: RaceWhere) {
  return call("/form", raceParams(w), 5 * MIN, (b) => {
    const rawRunners = list(b?.runners, 40);
    const money = raceMoneyFields({
      prizeMoney: b?.prizeMoney,
      country: w.country,
      raceClass: b?.raceClass,
      name: b?.raceName,
      runnerPrices: rawRunners.map(runnerClaimTag),
    });
    const runners = rawRunners.map((r, index) => ({
      number: num(r?.number),
      name: str(r?.name),
      jockey: str(r?.jockey),
      trainer: str(r?.trainer),
      weight: num(r?.weight),
      claim: num(r?.claim),
      claimingPrice: money.perRunner[index] ?? null,
      barrier: num(r?.barrier),
      age: num(r?.age),
      sex: str(r?.sex),
      sire: str(r?.sire),
      dam: str(r?.dam),
      careerPrizeMoney: str(r?.careerPrizeMoney),
      form: str(r?.form),
      last20Starts: str(r?.last20Starts),
      scratched: bool(r?.scratched),
      stats: block(r?.stats, 3),
      speedMap: block(r?.speedMap, 1),
      classProfile: block(r?.classProfile, 1),
      badges: list(r?.decorators, 12).map((d) => ({ label: str(d?.label), sentiment: str(d?.sentiment), detail: str(d?.detail) })),
    }));
    const card = {
      ...raceHead(b),
      ...money.fields,
      surface: applyFormFavCardFields(b, runners, rawRunners),
      runners,
    };
    return card;
  });
}

function predictions(w: RaceWhere) {
  return call("/predictions", raceParams(w), 5 * MIN, (b) => ({
    confidence: str(b?.confidence),
    modelVersion: str(b?.modelVersion),
    predictedAt: str(b?.predictedAt),
    runners: list(b?.predictions, 40).map((p) => ({
      number: num(p?.number),
      name: str(p?.name),
      winProb: num(p?.winProb),
      placeProb: num(p?.placeProb),
      rank: num(p?.modelRank),
    })),
  }));
}

function results(w: RaceWhere) {
  // A race still running changes quickly; a final result practically never does.
  const ttl = (b: any) => (b?.resultStatus === "final" ? 60 * MIN : MIN);
  return call("/results", raceParams(w), ttl, (b) => {
    const placings = list(b?.placings, 40);
    const money = raceMoneyFields({
      prizeMoney: b?.prizeMoney,
      country: w.country,
      raceClass: b?.raceClass,
      name: b?.raceName,
      runnerPrices: placings.map(runnerClaimTag),
    });
    return {
    status: str(b?.resultStatus),
    updatedAt: str(b?.resultUpdatedAt),
    revised: bool(b?.resultRevised),
    ...money.fields,
    placings: placings.map((p, index) => ({
      number: num(p?.number),
      name: str(p?.name),
      jockey: str(p?.jockey),
      trainer: str(p?.trainer),
      barrier: num(p?.barrier),
      position: num(p?.position),
      margin: str(p?.margin),
      scratched: bool(p?.scratched),
      startingPrice: num(p?.startingPrice),
      claimingPrice: money.perRunner[index] ?? null,
    })),
  };
  });
}

/** The race card alone (cached like the rest): what lib/formFavSync.ts reads a horse's sex, age and pedigree from. */
export const raceCard = (w: RaceWhere) => form(w);

/** One race: form (required) plus predictions and results when FormFav has them (else null). */
export async function race(w: RaceWhere) {
  const [f, p, r] = await Promise.allSettled([form(w), predictions(w), results(w)]);
  if (f.status === "rejected") throw f.reason;
  // Predictions and results are extras: missing (404), not on the plan, or a hiccup there shouldn't hide the form.
  const optional = <T>(s: PromiseSettledResult<T>) => (s.status === "fulfilled" ? s.value : null);
  const body = await applyHrnRace({ form: f.value, predictions: optional(p), results: optional(r) }, w);
  return attachStoredCardFields(body, w);
}

export type SearchKind = "jockey" | "trainer" | "runner";

export function search(kind: SearchKind, q: string, raceCode?: RaceCode) {
  const params: Params = { q };
  // Jockey/trainer stats exist for gallops and harness only.
  if (raceCode && (kind === "runner" || raceCode !== "greyhounds")) params.race_code = raceCode;
  return call(`/stats/${kind}/search`, params, 60 * MIN, (b) => ({
    query: str(b?.query),
    results: list(b?.results, 50).map((x) =>
      kind === "runner"
        ? { id: num(x?.runnerId), name: str(x?.name), country: str(x?.country), totalStarts: num(x?.totalStarts), lastRaceDate: str(x?.lastRaceDate), sire: str(x?.sire), dam: str(x?.dam) }
        : { name: str(x?.name), totalStarts: num(x?.totalStarts), ambiguous: bool(x?.isAmbiguous) },
    ).filter((x: any) => kind !== "runner" || isNorthAmerica(x.country)), // FormFav's runner search is worldwide
  }));
}

const sortByStarts = (rows: any[]) => [...rows].sort((a, b) => (b?.totalStarts ?? 0) - (a?.totalStarts ?? 0));

function person(kind: "jockey" | "trainer", name: string, raceCode?: RaceCode, window?: number) {
  const params: Params = { window };
  if (raceCode && raceCode !== "greyhounds") params.race_code = raceCode;
  return call(`/stats/${kind}/${encodeURIComponent(name)}`, params, 60 * MIN, (b) => ({
    kind,
    name: str(kind === "jockey" ? b?.jockeyName : b?.trainerName),
    raceCode: str(b?.raceType),
    totalStarts: num(b?.totalStarts),
    totalWins: num(b?.totalWins),
    winRate: num(b?.overallWinRate),
    placeRate: num(b?.overallPlaceRate),
    ambiguous: bool(b?.isAmbiguous),
    bestCondition: str(b?.bestCondition),
    worstCondition: str(b?.worstCondition),
    tracks: block(sortByStarts(list(b?.trackStats)).slice(0, 40), 2),
    conditions: block(list(b?.conditionStats, 20), 2),
    recent: block(b?.recentStats, 2),
  }));
}
export const jockey = (name: string, raceCode?: RaceCode, window?: number) => person("jockey", name, raceCode, window);
export const trainer = (name: string, raceCode?: RaceCode, window?: number) => person("trainer", name, raceCode, window);

/** One runner's career stats; a runner from outside the US and Canada is "not found" here. */
export async function runner(id: number, window?: number) {
  const stats = await runnerStats(id, window);
  if (!isNorthAmerica((stats.runner as any)?.country)) throw new FormFavError(404);
  return stats;
}
function runnerStats(id: number, window?: number) {
  return call(`/stats/runner/${id}`, { window }, 60 * MIN, (b) => ({
    runner: block(b?.runner, 1),
    career: block(b?.career, 1),
    distances: block(list(b?.distanceStats, 40), 2),
    conditions: block(list(b?.conditionStats, 20), 2),
    venues: block(sortByStarts(list(b?.venueStats)).slice(0, 30), 2),
    spells: block(list(b?.spellStats, 10), 2),
    jockeys: block(sortByStarts(list(b?.jockeyStats)).slice(0, 20), 2),
    classProfile: block(b?.classProfile, 1),
    runningStyle: block(b?.runningStyle, 1),
    formTrend: block(b?.formTrend, 1),
    trialForm: block(b?.trialForm, 1),
    sire: block(b?.sireProfile, 1),
    recent: block(b?.recentStats, 2),
  }));
}

export function trackBias(track: string, o: { raceCode?: RaceCode; country?: string; window?: number; distance?: string }) {
  const params: Params = { race_code: o.raceCode, country: o.country, window: o.window, distance: o.distance };
  return call(`/stats/track-bias/${encodeURIComponent(track)}`, params, 60 * MIN, (b) => ({
    venue: str(b?.venue),
    raceCode: str(b?.raceType),
    totalRaces: num(b?.totalRaces),
    expectedWinRate: num(b?.expectedWinRate),
    strongestBarrier: num(b?.strongestBarrier),
    weakestBarrier: num(b?.weakestBarrier),
    biasStrength: str(b?.biasStrength),
    barriers: block(list(b?.barrierStats, 30), 2),
    distances: list(b?.distanceStats, 10).map((d) => ({
      category: str(d?.category),
      minDistance: num(d?.minDistance),
      maxDistance: num(d?.maxDistance),
      totalRaces: num(d?.totalRaces),
      strongestBarrier: num(d?.strongestBarrier),
      weakestBarrier: num(d?.weakestBarrier),
      biasStrength: str(d?.biasStrength),
    })),
  }));
}
