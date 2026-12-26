/**
 * Stayblz Data Results archive.
 *
 * Turf Archive publishes one daily results page with every track's chart.
 * Horse Racing Nation fills a missing track or a thin chart and is the $2 exotic check.
 * Meadowlands publishes full harness charts for the latest race days.
 * Other harness tracks use the FormFav index already held in this process.
 * Equibase is never requested.
 *
 * FEATURE_RESULTS_ARCHIVE must be exactly "on". Past results are served even when
 * FEATURE_ENTRIES_AHEAD is off. Today refreshes about once a minute. A settled past
 * day is not scraped again.
 */
import { resultsArchiveOn } from "./features";
import { yieldLoop } from "./yieldLoop";
import { indexedMeetings } from "./formFavIndex";
import { formatUsRaceDistance } from "./usRaceDistance";
import { supabase } from "./supabase";
import {
  compactUsDistance,
  exoticKey,
  mergeCharts,
  parseHrnDayTracks,
  parseHrnResults,
  parseMeadowlandsResults,
  parseTurfArchiveDay,
  parseTurfArchiveTrack,
  searchBlob,
  winnerStrip,
  type ResultRace,
} from "./resultsParse";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FETCH_MS = 10_000;
const MAX_HTML = 4_000_000;
const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SLUG = /^[a-z0-9-]{2,80}$/;

export const RESULTS_LOOKBACK_DAYS = 14;
export const RESULTS_DEFAULT_DAYS = 7;
export const RESULTS_TODAY_REFRESH_MS = 60_000;
export const RESULTS_FIRST_RUN_MS = 20_000;
const GAP_MS = 350;
const ALLOWED_HOSTS = new Set(["turfarchive.com", "entries.horseracingnation.com", "playmeadowlands.com"]);

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher | null = null;
let clock: () => Date = () => new Date();
let started = false;
let running: Promise<RefreshStats> | null = null;

const races = new Map<string, ResultRace>();
const days = new Map<string, { at: number; finalized: boolean; trackCount: number; raceCount: number }>();
const hrnMerged = new Set<string>();
const hrnIndex = new Map<string, Array<{ slug: string; name: string; country: "us" | "ca" }>>();
let meadowlandsHtml: { at: number; html: string } | null = null;

export interface RefreshStats {
  startedAt: string;
  finishedAt: string | null;
  fetches: number;
  days: number;
  races: number;
}

let lastStats: RefreshStats | null = null;

export function setResultsArchiveFetch(fn: Fetcher | null) {
  fetcher = fn;
  resetResultsArchive();
}

export function setResultsArchiveClock(fn: (() => Date) | null) {
  clock = fn ?? (() => new Date());
}

export function resetResultsArchive() {
  races.clear();
  days.clear();
  hrnMerged.clear();
  hrnIndex.clear();
  meadowlandsHtml = null;
  running = null;
  lastStats = null;
}

/** Stored charts already held or saved for this date window. Does not scrape. */
export async function loadPostedResults(from: string, to: string) {
  if (!DAY.test(from) || !DAY.test(to) || from > to) return;
  await loadStored(from, to);
}

export function listPostedResults() {
  return [...races.values()].map((race) => ({
    date: race.date,
    trackSlug: race.trackSlug,
    trackName: race.trackName,
    raceNumber: race.raceNumber,
    code: race.code,
  }));
}

export function resultsArchiveStats() {
  return lastStats;
}

function shift(iso: string, n: number) {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function resultsToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(clock());
}

function raceKey(race: Pick<ResultRace, "date" | "trackSlug" | "code" | "raceNumber">) {
  return `${race.date}|${race.trackSlug}|${race.code}|${race.raceNumber}`;
}

function allowedUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "equibase.com" || host.endsWith(".equibase.com")) return false;
  return ALLOWED_HOSTS.has(host);
}

async function pull(url: string): Promise<string | null> {
  if (!allowedUrl(url)) return null;
  const read = fetcher ?? (process.env.NODE_ENV === "test" ? null : fetch);
  if (!read) return null;
  let res: Response;
  try {
    res = await read(url, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_MS),
    });
  } catch {
    return null;
  }
  if (res.status >= 300 && res.status < 400) return null;
  if (!res.ok) return null;
  try {
    const html = await res.text();
    if (html.length > MAX_HTML) return null;
    if (/captcha|access denied|just a moment/i.test(html.slice(0, 4000)) && !/results|entries/i.test(html.slice(0, 4000))) return null;
    return html;
  } catch {
    return null;
  }
}

function wait(ms: number) {
  if (process.env.NODE_ENV === "test") return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function remember(race: ResultRace) {
  races.set(raceKey(race), race);
}

function richer(current: ResultRace | undefined, next: ResultRace) {
  if (!current) return next;
  if (current.source === "turfarchive" && next.source !== "turfarchive") {
    return fillGaps(current, next);
  }
  if (next.finishingOrder.length > current.finishingOrder.length) return fillGaps(next, current);
  if (next.exoticPayouts.length > current.exoticPayouts.length && current.source !== "turfarchive") return fillGaps(next, current);
  return fillGaps(current, next);
}

function fillGaps(primary: ResultRace, extra: ResultRace): ResultRace {
  return mergeCharts(primary, extra);
}

function needsHrnChart(race: ResultRace) {
  const later = race.finishingOrder.filter((runner) => (runner.finish ?? 99) >= 4 && runner.name);
  if (later.some((runner) => !runner.jockey && !runner.trainer)) return true;
  const keys = new Set(race.exoticPayouts.map((row) => exoticKey(row.betType)));
  const hasPick = [...keys].some((key) => key.startsWith("pick "));
  if (race.finishingOrder.length >= 4 && race.exoticPayouts.length > 0 && !keys.has("superfecta") && !hasPick) return true;
  if (race.finishingOrder.length >= 4 && !race.exoticPayouts.length) return true;
  return false;
}

function dayRaces(date: string) {
  return [...races.values()].filter((race) => race.date === date);
}

function dayFinalized(date: string) {
  if (date >= resultsToday()) return false;
  const held = days.get(date);
  if (held?.finalized) return true;
  const rows = dayRaces(date);
  return rows.length > 0 && rows.every((race) => race.finishingOrder.some((runner) => runner.finish === 1));
}

function todayNeedsRefresh(date: string) {
  if (date !== resultsToday()) return !dayRaces(date).length;
  if (!dayRaces(date).length) return true;
  const held = days.get(date);
  return !held || clock().getTime() - held.at >= RESULTS_TODAY_REFRESH_MS;
}

async function persistRace(race: ResultRace, finalized: boolean) {
  try {
    await supabase.from("results_archive_races").upsert(
      {
        race_date: race.date,
        track_slug: race.trackSlug,
        track_code: race.trackCode,
        track_name: race.trackName,
        country: race.country,
        code: race.code,
        breed: race.breed,
        race_number: race.raceNumber,
        distance: race.distance,
        surface: race.surface,
        track_condition: race.trackCondition,
        race_class: race.raceClass,
        purse: race.purse,
        off_time: race.offTime,
        fractional_splits: race.fractionalSplits,
        final_time: race.finalTime,
        starters: race.starters,
        finishing_order: race.finishingOrder,
        wps_payouts: race.wpsPayouts,
        exotic_payouts: race.exoticPayouts,
        scratches: race.scratches,
        trip_note: race.tripNote,
        chart_url: race.chartUrl,
        source: race.source,
        search_text: searchBlob(race),
        finalized,
        updated_at: clock().toISOString(),
      },
      { onConflict: "race_date,track_slug,code,race_number" },
    );
  } catch {
    // The table is applied by hand. A missing table keeps the chart in memory.
  }
}

async function persistDay(date: string, finalized: boolean, source: string) {
  const rows = dayRaces(date);
  const trackCount = new Set(rows.map((race) => race.trackSlug)).size;
  days.set(date, { at: clock().getTime(), finalized, trackCount, raceCount: rows.length });
  try {
    await supabase.from("results_archive_days").upsert(
      {
        race_date: date,
        track_count: trackCount,
        race_count: rows.length,
        finalized,
        source,
        fetched_at: clock().toISOString(),
      },
      { onConflict: "race_date" },
    );
  } catch {
    // Same as the race table.
  }
}

function rowToRace(row: Record<string, unknown>): ResultRace | null {
  const date = typeof row.race_date === "string" ? row.race_date.slice(0, 10) : "";
  const slug = typeof row.track_slug === "string" ? row.track_slug : "";
  const number = Number(row.race_number);
  if (!DAY.test(date) || !SLUG.test(slug) || !Number.isInteger(number)) return null;
  return {
    date,
    trackSlug: slug,
    trackCode: typeof row.track_code === "string" ? row.track_code : null,
    trackName: typeof row.track_name === "string" ? row.track_name : slug,
    country: row.country === "ca" ? "ca" : "us",
    code: row.code === "harness" || row.code === "greyhounds" ? row.code : "gallops",
    breed: typeof row.breed === "string" ? row.breed : null,
    raceNumber: number,
    distance: typeof row.distance === "string" ? row.distance : null,
    surface: typeof row.surface === "string" ? row.surface : null,
    trackCondition: typeof row.track_condition === "string" ? row.track_condition : null,
    raceClass: typeof row.race_class === "string" ? row.race_class : null,
    purse: typeof row.purse === "string" ? row.purse : null,
    offTime: typeof row.off_time === "string" ? row.off_time : null,
    fractionalSplits: Array.isArray(row.fractional_splits) ? row.fractional_splits.map(String) : [],
    finalTime: typeof row.final_time === "string" ? row.final_time : null,
    starters: typeof row.starters === "number" ? row.starters : null,
    finishingOrder: Array.isArray(row.finishing_order) ? (row.finishing_order as ResultRace["finishingOrder"]) : [],
    wpsPayouts: Array.isArray(row.wps_payouts) ? (row.wps_payouts as ResultRace["wpsPayouts"]) : [],
    exoticPayouts: Array.isArray(row.exotic_payouts) ? (row.exotic_payouts as ResultRace["exoticPayouts"]) : [],
    scratches: Array.isArray(row.scratches) ? row.scratches.map(String) : [],
    tripNote: typeof row.trip_note === "string" ? row.trip_note : null,
    chartUrl: typeof row.chart_url === "string" ? row.chart_url : null,
    source: typeof row.source === "string" ? row.source : "stored",
  };
}

async function loadStored(from: string, to: string) {
  try {
    const { data, error } = await supabase
      .from("results_archive_races")
      .select("*")
      .gte("race_date", from)
      .lte("race_date", to)
      .order("race_date", { ascending: false })
      .limit(4000);
    if (error || !data) return;
    for (const row of data as Record<string, unknown>[]) {
      const race = rowToRace(row);
      if (race) remember(race);
    }
    const scans = await supabase.from("results_archive_days").select("*").gte("race_date", from).lte("race_date", to);
    for (const row of (scans.data ?? []) as Record<string, unknown>[]) {
      const date = typeof row.race_date === "string" ? row.race_date.slice(0, 10) : "";
      if (!DAY.test(date)) continue;
      days.set(date, {
        at: Date.parse(String(row.fetched_at ?? "")) || clock().getTime(),
        finalized: row.finalized === true,
        trackCount: Number(row.track_count) || 0,
        raceCount: Number(row.race_count) || 0,
      });
    }
  } catch {
    // Memory still answers.
  }
}

function moneyText(amount: number) {
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formFavHarness(date: string): ResultRace[] {
  const meetings = indexedMeetings(date);
  if (!meetings) return [];
  const out: ResultRace[] = [];
  for (const meeting of meetings) {
    if (meeting.code !== "harness") continue;
    if (meeting.slug === "meadowlands") continue;
    const country = meeting.country === "ca" || meeting.country === "can" ? "ca" : meeting.country === "us" || meeting.country === "usa" ? "us" : null;
    if (!country || !SLUG.test(meeting.slug)) continue;
    for (const race of meeting.races) {
      if (!race.number || race.abandoned) continue;
      const placed = race.runners.filter((runner) => runner.position && runner.position >= 1).sort((a, b) => (a.position ?? 99) - (b.position ?? 99));
      if (!placed.length) continue;
      const finishingOrder = placed.map((runner) => ({
        finish: runner.position,
        name: runner.name,
        post: runner.number,
        program: runner.number != null ? String(runner.number) : null,
        margin: null,
        running: null,
        odds: null,
        jockey: runner.jockey,
        trainer: runner.trainer,
        owner: null,
        weight: null,
        sire: null,
        time: null,
      }));
      const wps = (race.wps ?? [])
        .filter((row) => row.win != null || row.place != null || row.show != null)
        .map((row) => ({
          horse: row.horse || "",
          program: String(row.program),
          win: row.win != null ? moneyText(row.win) : null,
          place: row.place != null ? moneyText(row.place) : null,
          show: row.show != null ? moneyText(row.show) : null,
        }));
      const distance = compactUsDistance(formatUsRaceDistance(race.distance, { breed: "standardbred", country }) ?? race.distance);
      out.push({
        date,
        trackSlug: meeting.slug,
        trackCode: null,
        trackName: meeting.track || meeting.slug,
        country,
        code: "harness",
        breed: "standardbred",
        raceNumber: race.number,
        distance,
        surface: null,
        trackCondition: null,
        raceClass: race.raceClass ?? race.name,
        purse: race.purseFormatted ?? null,
        offTime: race.startTime,
        fractionalSplits: [],
        finalTime: null,
        starters: race.runners.filter((runner) => !runner.scratched).length,
        finishingOrder,
        wpsPayouts: wps,
        exoticPayouts: [],
        scratches: race.runners.filter((runner) => runner.scratched).map((runner) => runner.name),
        tripNote: null,
        chartUrl: null,
        source: "formfav",
      });
    }
  }
  return out;
}

async function ingestDay(date: string, stats: RefreshStats) {
  const today = resultsToday();
  if (date < today && dayFinalized(date) && dayRaces(date).length) return;
  const turfHtml = await pull(`https://turfarchive.com/results/${date}/`);
  stats.fetches += 1;
  await wait(GAP_MS);
  if (turfHtml) {
    for (const race of parseTurfArchiveDay(turfHtml, date)) remember(richer(races.get(raceKey(race)), race));
    await yieldLoop();
  }

  let tracks = hrnIndex.get(date);
  if (!tracks) {
    const indexHtml = await pull(`https://entries.horseracingnation.com/entries-results/${date}`);
    stats.fetches += 1;
    await wait(GAP_MS);
    tracks = indexHtml ? parseHrnDayTracks(indexHtml, date) : [];
    if (indexHtml) hrnIndex.set(date, tracks);
  }
  for (const track of tracks) {
    const have = dayRaces(date).filter((race) => race.trackSlug === track.slug && race.code === "gallops");
    if (!have.length) {
      const page = await pull(`https://turfarchive.com/tracks/${track.slug}/${date}/`);
      stats.fetches += 1;
      await wait(GAP_MS);
      if (page) {
        for (const race of parseTurfArchiveTrack(page, date, track.slug, track.name)) {
          remember(richer(races.get(raceKey(race)), race));
        }
        await yieldLoop();
      }
    }
    const mergedKey = `${date}|${track.slug}`;
    if (hrnMerged.has(mergedKey)) continue;
    const current = dayRaces(date).filter((race) => race.trackSlug === track.slug && race.code === "gallops");
    if (current.length && !current.some(needsHrnChart)) {
      hrnMerged.add(mergedKey);
      continue;
    }
    const card = await pull(`https://entries.horseracingnation.com/entries-results/${track.slug}/${date}`);
    stats.fetches += 1;
    await wait(GAP_MS);
    if (!card) continue;
    hrnMerged.add(mergedKey);
    for (const race of parseHrnResults(card, date, track.slug, track.name)) {
      remember(richer(races.get(raceKey(race)), race));
    }
    await yieldLoop();
  }

  if (!meadowlandsHtml || clock().getTime() - meadowlandsHtml.at > RESULTS_TODAY_REFRESH_MS) {
    const meadowHtml = await pull("https://playmeadowlands.com/race-day-information/results/");
    stats.fetches += 1;
    await wait(GAP_MS);
    if (meadowHtml) meadowlandsHtml = { at: clock().getTime(), html: meadowHtml };
  }
  if (meadowlandsHtml) {
    for (const race of parseMeadowlandsResults(meadowlandsHtml.html, date)) remember(richer(races.get(raceKey(race)), race));
  }

  for (const race of formFavHarness(date)) {
    if (races.has(raceKey(race))) continue;
    remember(race);
  }

  const finalized = date < today && dayRaces(date).length > 0;
  for (const race of dayRaces(date)) await persistRace(race, finalized);
  await persistDay(date, finalized, dayRaces(date)[0]?.source ?? "none");
}

async function run(dates: string[]): Promise<RefreshStats> {
  const stats: RefreshStats = { startedAt: clock().toISOString(), finishedAt: null, fetches: 0, days: 0, races: 0 };
  lastStats = stats;
  if (!resultsArchiveOn()) {
    stats.finishedAt = clock().toISOString();
    return stats;
  }
  const today = resultsToday();
  const oldest = shift(today, -(RESULTS_LOOKBACK_DAYS - 1));
  const wanted = dates.filter((date) => DAY.test(date) && date <= today && date >= oldest);
  if (wanted.length) await loadStored(wanted[wanted.length - 1] ?? oldest, wanted[0] ?? today);
  for (const date of wanted) {
    await ingestDay(date, stats);
    stats.days += 1;
  }
  stats.races = [...races.values()].filter((race) => wanted.includes(race.date)).length;
  stats.finishedAt = clock().toISOString();
  return stats;
}

export function refreshResultsArchive(dates?: string[]): Promise<RefreshStats> {
  if (running) return running;
  const today = resultsToday();
  const list = dates?.length ? dates : [today, shift(today, -1)];
  running = run(list).finally(() => {
    running = null;
  });
  return running;
}

export function startResultsArchive() {
  if (started || process.env.NODE_ENV === "test") return false;
  if (!resultsArchiveOn()) return false;
  started = true;
  const tick = () => {
    const today = resultsToday();
    const dates = [today];
    for (let i = 1; i < RESULTS_LOOKBACK_DAYS; i++) {
      const date = shift(today, -i);
      if (!dayFinalized(date)) dates.push(date);
    }
    void refreshResultsArchive(dates).catch(() => undefined);
  };
  setTimeout(tick, RESULTS_FIRST_RUN_MS).unref?.();
  setInterval(() => void refreshResultsArchive([resultsToday()]).catch(() => undefined), RESULTS_TODAY_REFRESH_MS).unref?.();
  return true;
}

function datesBetween(from: string, to: string) {
  const out: string[] = [];
  for (let date = to; date >= from && out.length < RESULTS_LOOKBACK_DAYS; date = shift(date, -1)) out.push(date);
  return out;
}

export function resultsRange(from?: string, to?: string) {
  const today = resultsToday();
  const end = to && DAY.test(to) ? to : today;
  const startDefault = shift(end, -(RESULTS_DEFAULT_DAYS - 1));
  const start = from && DAY.test(from) ? from : startDefault;
  if (start > end) return null;
  const oldest = shift(today, -(RESULTS_LOOKBACK_DAYS - 1));
  const clippedFrom = start < oldest ? oldest : start;
  const clippedTo = end > today ? today : end;
  if (clippedFrom > clippedTo) return null;
  const span = Math.round((Date.parse(`${clippedTo}T12:00:00Z`) - Date.parse(`${clippedFrom}T12:00:00Z`)) / DAY_MS) + 1;
  if (span > RESULTS_LOOKBACK_DAYS) return null;
  return { from: clippedFrom, to: clippedTo, dates: datesBetween(clippedFrom, clippedTo) };
}

function presentRace(race: ResultRace, full: boolean) {
  const winner = winnerStrip(race);
  const base = {
    raceNumber: race.raceNumber,
    distance: race.distance,
    surface: race.surface,
    trackCondition: race.trackCondition,
    raceClass: race.raceClass,
    purse: race.purse,
    offTime: race.offTime,
    finalTime: race.finalTime,
    starters: race.starters,
    winner: winner?.horse ?? null,
    winPayout: winner?.payout ?? null,
    source: race.source,
  };
  if (!full) return base;
  return {
    ...base,
    fractionalSplits: race.fractionalSplits,
    finishingOrder: race.finishingOrder,
    wpsPayouts: race.wpsPayouts,
    exoticPayouts: race.exoticPayouts,
    scratches: race.scratches,
    tripNote: race.tripNote,
    chartUrl: race.chartUrl,
  };
}

export async function listResults(from?: string, to?: string, full = true) {
  const range = resultsRange(from, to);
  if (!range) return null;
  await loadStored(range.from, range.to);
  const missing = range.dates.filter((date) => todayNeedsRefresh(date) || !dayRaces(date).length);
  if (missing.length && resultsArchiveOn()) await refreshResultsArchive(missing);
  const daysOut = range.dates
    .map((date) => {
      const rows = dayRaces(date).sort((a, b) => a.trackName.localeCompare(b.trackName) || a.raceNumber - b.raceNumber);
      const tracks = [...new Set(rows.map((race) => race.trackSlug))].map((slug) => {
        const trackRaces = rows.filter((race) => race.trackSlug === slug);
        const first = trackRaces[0];
        return {
          track: first.trackName,
          slug,
          code: first.trackCode,
          country: first.country,
          breed: first.breed,
          raceCode: first.code,
          raceCount: trackRaces.length,
          winners: trackRaces.map(winnerStrip).filter(Boolean),
          races: trackRaces.map((race) => presentRace(race, full)),
        };
      });
      return {
        date,
        trackCount: tracks.length,
        raceCount: rows.length,
        tracks,
      };
    })
    .filter((day) => day.raceCount > 0);
  return { from: range.from, to: range.to, days: daysOut };
}

export async function trackResults(date: string, slug: string) {
  if (!DAY.test(date) || !SLUG.test(slug)) return null;
  await loadStored(date, date);
  const missingTrack = !dayRaces(date).some((race) => race.trackSlug === slug);
  if ((missingTrack || todayNeedsRefresh(date)) && resultsArchiveOn()) await refreshResultsArchive([date]);
  const rows = dayRaces(date)
    .filter((race) => race.trackSlug === slug)
    .sort((a, b) => a.raceNumber - b.raceNumber);
  if (!rows.length) return null;
  const first = rows[0];
  return {
    date,
    track: first.trackName,
    slug,
    code: first.trackCode,
    country: first.country,
    breed: first.breed,
    raceCode: first.code,
    raceCount: rows.length,
    winners: rows.map(winnerStrip).filter(Boolean),
    races: rows.map((race) => presentRace(race, true)),
  };
}

export async function searchResults(query: string) {
  const q = query.trim().toLowerCase();
  if (q.length < 2 || q.length > 60) return null;
  const today = resultsToday();
  const from = shift(today, -(RESULTS_LOOKBACK_DAYS - 1));
  await loadStored(from, today);
  if (![...races.values()].some((race) => race.date >= from) && resultsArchiveOn()) {
    await refreshResultsArchive(datesBetween(from, today));
  }
  const hits = [...races.values()]
    .filter((race) => race.date >= from && race.date <= today && searchBlob(race).includes(q))
    .sort((a, b) => b.date.localeCompare(a.date) || a.trackName.localeCompare(b.trackName) || a.raceNumber - b.raceNumber)
    .slice(0, 50)
    .map((race) => {
      const blobHorse = race.finishingOrder.find((row) => row.name.toLowerCase().includes(q));
      const blobJockey = race.finishingOrder.find((row) => (row.jockey ?? "").toLowerCase().includes(q));
      const blobTrainer = race.finishingOrder.find((row) => (row.trainer ?? "").toLowerCase().includes(q));
      const match = blobHorse ? "horse" : blobJockey ? "jockey" : blobTrainer ? "trainer" : "track";
      return {
        date: race.date,
        track: race.trackName,
        slug: race.trackSlug,
        raceNumber: race.raceNumber,
        match,
        horse: blobHorse?.name ?? winnerStrip(race)?.horse ?? null,
        jockey: blobJockey?.jockey ?? null,
        trainer: blobTrainer?.trainer ?? null,
        winner: winnerStrip(race),
      };
    });
  return { query: query.trim(), results: hits };
}
