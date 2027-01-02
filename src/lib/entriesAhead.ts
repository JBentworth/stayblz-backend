/**
 * Entries & Results days FormFav does not list.
 *
 * FormFav's North American gallops cards stop about a day ahead (on 2026-12-21 it had Mahoning Valley
 * and not Parx or Delta Downs). Horse Racing Nation's entries pages, the same host the purse fill
 * already reads, publish the later thoroughbred cards, including days past a week when they appear.
 * Equibase is never requested.
 *
 * This does not replace a meeting FormFav already returned, and it does not run for a day before
 * today in Utah. Harness and greyhounds are not on those pages. A meeting is kept only when a race
 * has at least one named runner.
 *
 * FEATURE_ENTRIES_AHEAD must be exactly "on". The schedule starts 15 seconds after boot and then
 * every 30 minutes. A day index is reused for 30 minutes. Cards for today and tomorrow are
 * reread on that same pass. Later cards are reused for 6 hours, unless the index lists a new track.
 * A card stored by an older parser is not reused; it is fetched again.
 * The scan always looks at least 10 days ahead, keeps going through empty days, and stops after
 * 7 empty North American days or 28 days ahead, whichever comes first. Three failed days in a row
 * stop the walk so a down host is not polled out to the cap.
 */
import {
  applyEnrichment,
  enrichmentIndex,
  fetchTurfArchiveEntries,
  foldHorse,
  normalizeRunnerSex,
  sexFromRaceConditions,
  storedRunnerFacts,
  type PersonStats,
} from "./entriesEnrich";
import { entriesAheadOn } from "./features";
import { claimingFromCondition, presentRaceMoney, purseFromFormFav } from "./raceMoney";
import { sexRestrictionOf, type SexRestriction } from "./sexRestriction";
import { supabase } from "./supabase";
import { trackTimezone } from "./trackTimezone";
import { fetchLosAlamitosIndex, fetchLosAlamitosProgram, type ProgramRace } from "./losAlamitosProgram";
import { fetchMeadowlandsCard, fetchMohawkCard, type HarnessRace } from "./harnessEntries";
import { canonicalTrackName, hrnSlug } from "./hrnRaceMoney";
import { htmlRows } from "./htmlScan";

const ORIGIN = "https://entries.horseracingnation.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FETCH_MS = 8_000;
const DAY_MS = 86_400_000;

/** Days after today a request may name. today+28 is allowed; today+29 is not. */
export const ENTRIES_AHEAD_HARD_CAP = 28;
/** Calendar days one meetings request may cover (today through today+28). */
export const ENTRIES_AHEAD_RANGE_DAYS = 29;
/** FormFav is still asked through this many UTC days ahead. Further days are not sent to FormFav. */
export const FORMFAV_FETCH_AHEAD_DAYS = 8;

export const ENTRIES_AHEAD_REFRESH_MS = 30 * 60_000;
export const ENTRIES_AHEAD_INDEX_FRESH_MS = 30 * 60_000;
export const ENTRIES_AHEAD_NEAR_CARD_MS = 30 * 60_000;
export const ENTRIES_AHEAD_FAR_CARD_MS = 6 * 60 * 60_000;
/**
 * Stored cards from an older parser are not reused. Version 2 keeps Race 1 horses that have no
 * profile link, and it does not use the post time as the race name.
 */
export const ENTRIES_PARSER_VERSION = 2;
export const ENTRIES_AHEAD_MIN_DAYS = 10;
export const ENTRIES_AHEAD_EMPTY_STOP = 7;
export const ENTRIES_AHEAD_FIRST_RUN_MS = 15_000;
const REQUEST_WAIT_MS = 8_000;
const FAIL_STOP = 3;
const CARD_POOL = 2;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SLUG = /^[a-z0-9-]{2,80}$/;

const FOREIGN_NAME = /^(hong kong|australia|japan|france|great britain|united kingdom|england|ireland|new zealand|germany|south africa|dubai|united arab emirates|saudi arabia|argentina|chile|brazil|korea|south korea|singapore|macau|mexico)\b/i;
const FOREIGN_SLUG = /^(hong-kong|australia|japan|france|great-britain|united-kingdom|england|ireland|new-zealand|germany|south-africa|dubai|saudi|argentina|chile|brazil|korea|singapore|macau|mexico)(?:-|$)/;
const CANADA = new Set(["woodbine", "woodbine-mohawk", "fort-erie", "hastings-park", "century-mile", "century-downs", "assiniboia-downs", "ajax-downs"]);

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher | null = null;
let clock: () => Date = () => new Date();

export interface AheadRunner {
  number: number | null;
  name: string;
  jockey: string | null;
  trainer: string | null;
  barrier: number | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  sex: string | null;
  age: number | null;
  ownBlackType: boolean;
  ownBlackTypeText: string | null;
  damBlackType: boolean;
  damBlackTypeText: string | null;
  scratched: boolean;
  morningLine: string | null;
  claimingPrice: number | null;
  weight: string | null;
  medication: string | null;
  equipment: string | null;
  jockeyStats: PersonStats | null;
  trainerStats: PersonStats | null;
  recentFigures: number[] | null;
  color?: string | null;
  owner?: string | null;
  breeder?: string | null;
  changes?: string | null;
  stateBred?: string | null;
  badges: { label: string; sentiment: null; detail: null }[];
}

export interface AheadRace {
  number: number;
  /** Set when the card was parsed. Older stored cards omit it and are fetched again. */
  parserVersion: number;
  name: string | null;
  distance: string | null;
  surface: string | null;
  raceClass: string | null;
  conditions: string | null;
  wagers: string | null;
  abandoned: false;
  startTime: string | null;
  timezone: string;
  runners: AheadRunner[];
  runnerCount: number;
  purse: number | null;
  purseCurrency: string | null;
  purseFormatted: string | null;
  claimingPrice: number | null;
  claimingPriceMin: number | null;
  claimingPriceMax: number | null;
  sexRestriction: SexRestriction | null;
}

export interface AheadCard {
  at: number;
  slug: string;
  date: string;
  country: "us" | "ca";
  track: string;
  races: AheadRace[];
  code: "gallops" | "harness";
  source: "hrn" | "los-alamitos" | "meadowlands" | "mohawk";
  enrichedAt?: number;
}

export interface DayTrack {
  slug: string;
  name: string;
  country: "us" | "ca";
  startTime: string | null;
}

interface Scan {
  at: number;
  ok: boolean;
  count: number;
}

const cards = new Map<string, AheadCard>();
const scans = new Map<string, Scan>();
const misses = new Map<string, number>();
const MISS_MS = 10 * 60_000;
let running: Promise<RefreshStats> | null = null;
let started = false;
let lastStats: RefreshStats | null = null;

export interface RefreshStats {
  startedAt: string;
  finishedAt: string | null;
  indexFetches: number;
  cardFetches: number;
  daysWithMeetings: number;
  furthestDate: string | null;
}

/** Tests stand in for Horse Racing Nation. Passing null drops the memory. */
export function setEntriesAheadFetch(fn: Fetcher | null) {
  fetcher = fn;
  resetEntriesAhead();
}

export function setEntriesAheadClock(fn: (() => Date) | null) {
  clock = fn ?? (() => new Date());
}

export function resetEntriesAhead() {
  cards.clear();
  scans.clear();
  misses.clear();
  running = null;
  lastStats = null;
}

export function entriesAheadStats() {
  return lastStats;
}

function cardKey(slug: string, date: string, code: "gallops" | "harness" = "gallops") {
  return `${code}|${slug}|${date}`;
}

function findCard(slug: string, date: string, code?: "gallops" | "harness") {
  const want = hrnSlug(slug) ?? slug;
  const codes: Array<"gallops" | "harness"> = code ? [code] : ["gallops", "harness"];
  for (const item of codes) {
    const direct = cards.get(cardKey(slug, date, item)) ?? cards.get(cardKey(want, date, item));
    if (direct) return direct;
  }
  for (const card of cards.values()) {
    if (card.date !== date) continue;
    if (code && card.code !== code) continue;
    if (hrnSlug(card.slug) === want || card.slug === want || hrnSlug(card.track) === want) return card;
  }
  return undefined;
}

function shift(iso: string, n: number) {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function entriesAheadToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(clock());
}

function utcToday() {
  return clock().toISOString().slice(0, 10);
}

/** United States or Canada, or null when the name or slug is a foreign meeting. */
export function aheadCountry(name: string, slug: string): "us" | "ca" | null {
  const label = name.trim();
  const key = slug.trim().toLowerCase();
  if (!SLUG.test(key)) return null;
  if (FOREIGN_SLUG.test(key) || (label && FOREIGN_NAME.test(label))) return null;
  return CANADA.has(key) ? "ca" : "us";
}

function decodeHtml(value: string) {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:nbsp|amp|quot|apos|#39|#x27);/gi, (entity) => {
      switch (entity.toLowerCase()) {
        case "&nbsp;":
          return " ";
        case "&amp;":
          return "&";
        case "&quot;":
          return '"';
        default:
          return "'";
      }
    })
    .replace(/\s+/g, " ")
    .trim();
}

function block(html: string, className: string) {
  const found = html.match(new RegExp(`<div\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>([\\s\\S]*?)</div>`, "i"));
  return found ? decodeHtml(found[1]) : "";
}

/** Tracks from one Horse Racing Nation day index. Foreign meetings are left out. */
export function parseEntriesDay(html: string, date: string): DayTrack[] {
  const start = html.search(/<h2>\s*Tracks\s*<\/h2>/i);
  if (start < 0) return [];
  const next = html.slice(start + 1).search(/<h2\b/i);
  const section = html.slice(start, next < 0 ? html.length : start + 1 + next);
  const tracks: DayTrack[] = [];
  const seen = new Set<string>();
  for (const row of htmlRows(section)) {
    const href = row.match(new RegExp(`href="/entries-results/([a-z0-9-]{2,80})/${date}"`, "i"));
    if (!href) continue;
    const slug = href[1].toLowerCase();
    if (seen.has(slug)) continue;
    const name = decodeHtml(row.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i)?.[1] ?? "");
    const country = aheadCountry(name, slug);
    if (!country || !name) continue;
    seen.add(slug);
    const startTime = row.match(/\bdatetime="([^"]+)"/i)?.[1] ?? null;
    tracks.push({ slug, name, country, startTime: startTime && !Number.isNaN(Date.parse(startTime)) ? new Date(startTime).toISOString() : null });
  }
  return tracks;
}

function htmlWagers(slice: string) {
  const found = slice.match(/<p\b[^>]*class="[^"]*\brace-wager-text\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
  return found ? decodeHtml(found[1]) || null : null;
}

function splitCondition(text: string) {
  const parts = text.split(/,(?!\s*\d{3}\b)/).map((part) => part.trim()).filter(Boolean);
  let distance: string | null = null;
  let surface: string | null = null;
  const rest: string[] = [];
  for (const part of parts) {
    if (!distance && /\d/.test(part) && !/\$/.test(part) && /(?:furlongs?|miles?|yards?|[fmy])\s*$/i.test(part)) {
      distance = part.replace(/\s+/g, " ");
      continue;
    }
    if (!surface && /^(?:dirt|turf|synth(?:etic)?|all[- ]weather|inner turf|outer turf)$/i.test(part)) {
      surface = part;
      continue;
    }
    rest.push(part);
  }
  return { distance, surface, raceClass: rest.join(", ") || null };
}

function integer(value: string | null | undefined) {
  if (!value || !/^\d{1,2}$/.test(value.trim())) return null;
  const n = Number(value.trim());
  return n >= 1 && n <= 40 ? n : null;
}

function horseNameFromRow(row: string, horseCell: string) {
  const link = row.match(/<a\b[^>]*class="[^"]*\bhorse-link\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
  if (link) return decodeHtml(link[1]);
  // Early and mixed cards list a horse with no Horse Racing Nation profile as plain text in the h4.
  const heading = horseCell.match(/<h4\b[^>]*>([\s\S]*?)<\/h4>/i);
  return heading ? decodeHtml(heading[1]) : "";
}

function parseRunner(row: string, claimingPrice: number | null): AheadRunner | null {
  const horseCell = row.match(/data-label="[^"]*Horse[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "";
  const name = horseNameFromRow(row, horseCell);
  if (!name) return null;
  const peopleCell = row.match(/data-label="[^"]*Trainer[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "";
  const people = [...peopleCell.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((item) => decodeHtml(item[1])).filter(Boolean);
  const sire = decodeHtml(horseCell.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "") || null;
  const lastFigure = horseCell.match(/<span\b[^>]*class="[^"]*\bsmall\b[^"]*"[^>]*>\s*\((\d{1,3})\)\s*<\/span>/i)?.[1];
  const scratch = decodeHtml(row.match(/data-label="[^"]*Scratch[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "");
  const line = decodeHtml(row.match(/data-label="[^"]*Morning Line[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "");
  const morning = line.match(/\d{1,3}\s*\/\s*\d{1,2}/)?.[0]?.replace(/\s+/g, "") ?? null;
  const program = row.match(/data-label="Program Number:\s*([^"]+)"/i)?.[1] ?? "";
  const post = decodeHtml(row.match(/data-label="[^"]*Post Position[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "");
  const rowText = decodeHtml(row);
  const scratched = /\bscr\b|scratch/i.test(scratch) || /\(scratched\)/i.test(rowText);
  const badges: AheadRunner["badges"] = [];
  if (/also-eligible/i.test(rowText)) badges.push({ label: "Also eligible", sentiment: null, detail: null });
  if (/\bmain track only\b|\bmto\b/i.test(rowText)) badges.push({ label: "Main track only", sentiment: null, detail: null });
  return {
    number: integer(program),
    name,
    jockey: people[1] ?? null,
    trainer: people[0] ?? null,
    barrier: integer(post),
    sire,
    dam: null,
    damSire: null,
    sex: null,
    age: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    damBlackType: false,
    damBlackTypeText: null,
    scratched,
    morningLine: scratched ? null : morning,
    claimingPrice: scratched ? null : claimingPrice,
    weight: null,
    medication: null,
    equipment: decodeHtml(row.match(/data-label="[^"]*Equipment[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "") || null,
    breeder: decodeHtml(row.match(/data-label="[^"]*Breeder[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "") || null,
    changes: scratched ? "Scratched" : null,
    jockeyStats: null,
    trainerStats: null,
    recentFigures: lastFigure ? [Number(lastFigure)] : null,
    badges,
    owner: decodeHtml(row.match(/data-label="[^"]*Owner[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "") || null,
  };
}

/** Races and runners from one track card. A race with no named horse is left out. */
export function parseEntriesCard(html: string, country: "us" | "ca", slug = ""): AheadRace[] {
  const timezone = trackTimezone(slug, country);
  const marks = [...html.matchAll(/<a\b[^>]*\bid="race-(\d+)"[^>]*>/gi)];
  const races: AheadRace[] = [];
  for (let i = 0; i < marks.length; i++) {
    const number = Number(marks[i][1]);
    if (!Number.isInteger(number) || number < 1 || number > 20) continue;
    const slice = html.slice(marks[i].index ?? 0, marks[i + 1]?.index ?? html.length);
    const header = slice.match(/<a\b[^>]*\bid="race-\d+"[^>]*>([\s\S]*?)<\/a>/i)?.[1] ?? "";
    const named = raceTitle(header);
    const condition = block(slice, "race-distance");
    const split = splitCondition(condition);
    const conditions = block(slice, "race-restrictions") || null;
    const wagers = block(slice, "race-wager-text") || htmlWagers(slice);
    const purseText = block(slice, "race-purse").match(/purse\s*:\s*([^<(]+)/i)?.[1] ?? null;
    const purse = purseFromFormFav(purseText, country);
    const claiming = claimingFromCondition([condition, split.raceClass].filter(Boolean).join(" "));
    const money = presentRaceMoney({
      purse: purse.amount,
      purseCurrency: purse.currency,
      claimingPrice: claiming?.price,
      claimingPriceMin: claiming?.min,
      claimingPriceMax: claiming?.max,
    });
    const startRaw = slice.match(/<time\b[^>]*datetime="([^"]+)"/i)?.[1] ?? null;
    const inferredSex = sexFromRaceConditions(conditions, null);
    const runners = htmlRows(slice)
      .map((row) => parseRunner(row, money.claimingPrice))
      .filter((row): row is AheadRunner => !!row)
      .map((runner) => ({ ...runner, sex: runner.sex ?? inferredSex }));
    if (!runners.length) continue;
    races.push({
      number,
      parserVersion: ENTRIES_PARSER_VERSION,
      name: named,
      distance: split.distance,
      surface: split.surface,
      raceClass: split.raceClass,
      conditions,
      wagers,
      abandoned: false,
      startTime: startRaw && !Number.isNaN(Date.parse(startRaw)) ? new Date(startRaw).toISOString() : null,
      timezone,
      runners,
      runnerCount: runners.filter((runner) => !runner.scratched).length,
      ...money,
      sexRestriction: sexRestrictionOf({ conditions, raceClass: split.raceClass, name: named }),
    });
  }
  return races;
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
  return host === "entries.horseracingnation.com";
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
    if (/captcha|access denied|just a moment/i.test(html.slice(0, 4000)) && !/entries/i.test(html.slice(0, 4000))) return null;
    return html;
  } catch {
    return null;
  }
}

function rememberCard(card: AheadCard) {
  cards.set(cardKey(card.slug, card.date, card.code), card);
}

/** Cards already in memory for this date window, including a card whose database write has not landed. */
export function listAheadCards(from: string, to: string): AheadCard[] {
  if (!DAY.test(from) || !DAY.test(to) || from > to) return [];
  const out: AheadCard[] = [];
  for (const card of cards.values()) {
    if (card.date < from || card.date > to || !card.races.length) continue;
    out.push(card);
  }
  out.sort((a, b) => a.date.localeCompare(b.date) || a.track.localeCompare(b.track) || a.slug.localeCompare(b.slug) || a.code.localeCompare(b.code));
  return out;
}

async function invalidateClaimBoard() {
  try {
    const { refreshClaimBoardCache } = await import("./claimGame.js");
    refreshClaimBoardCache();
  } catch {
    // The entries refresh still finishes when the board cache cannot be cleared.
  }
}

function meetingsOn(date: string) {
  const rows = [...cards.values()].filter((card) => card.date === date && card.races.length);
  rows.sort((a, b) => (a.races[0]?.startTime ?? a.date).localeCompare(b.races[0]?.startTime ?? b.date) || a.track.localeCompare(b.track));
  return rows.map((card) => ({
    track: card.track,
    slug: card.slug,
    country: card.country,
    abandoned: false,
    races: card.races.map((race) => ({
      number: race.number,
      name: race.name,
      distance: race.distance,
      surface: race.surface,
      raceClass: race.raceClass,
      conditions: race.conditions ?? null,
      wagers: race.wagers ?? null,
      abandoned: false,
      startTime: race.startTime,
      timezone: race.timezone,
      runners: race.runnerCount,
      purse: race.purse,
      purseCurrency: race.purseCurrency,
      purseFormatted: race.purseFormatted,
      claimingPrice: race.claimingPrice,
      claimingPriceMin: race.claimingPriceMin,
      claimingPriceMax: race.claimingPriceMax,
      sexRestriction: race.sexRestriction ?? sexRestrictionOf(race),
    })),
    date: card.date,
    raceCode: card.code,
    timezone: card.races[0]?.timezone ?? trackTimezone(card.slug, card.country),
  }));
}

function nearDay(date: string) {
  return date <= shift(entriesAheadToday(), 1);
}

function cardFresh(date: string, slug: string) {
  const card = findCard(slug, date);
  if (!card || card.races[0]?.parserVersion !== ENTRIES_PARSER_VERSION) return false;
  const limit = nearDay(date) ? ENTRIES_AHEAD_NEAR_CARD_MS : ENTRIES_AHEAD_FAR_CARD_MS;
  return clock().getTime() - card.at < limit;
}

function indexFresh(date: string) {
  const scan = scans.get(date);
  return !!scan?.ok && clock().getTime() - scan.at < ENTRIES_AHEAD_INDEX_FRESH_MS;
}

async function persistCard(card: AheadCard) {
  if (process.env.NODE_ENV === "test") return;
  try {
    await supabase.from("entries_ahead_cards").upsert(
      {
        race_date: card.date,
        code: card.code,
        track_slug: card.slug,
        country: card.country,
        track_name: card.track,
        races: card.races,
        fetched_at: new Date(card.at).toISOString(),
      },
      { onConflict: "race_date,code,track_slug" },
    );
  } catch {
    // The table is applied by hand. A missing table keeps the card in memory.
  }
}

async function persistScan(date: string, scan: Scan) {
  if (process.env.NODE_ENV === "test") return;
  try {
    await supabase.from("entries_ahead_scans").upsert(
      { race_date: date, na_count: scan.count, ok: scan.ok, fetched_at: new Date(scan.at).toISOString() },
      { onConflict: "race_date" },
    );
  } catch {
    // Same as the card table.
  }
}

async function forgetStoredBefore(today: string) {
  if (process.env.NODE_ENV === "test") return;
  try {
    await supabase.from("entries_ahead_cards").delete().lt("race_date", today);
    await supabase.from("entries_ahead_scans").delete().lt("race_date", today);
  } catch {
    // Keeping yesterday's rows does not change today's answer.
  }
}

function asRaces(value: unknown, slug: string, country: "us" | "ca"): AheadRace[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if ((value[0] as { parserVersion?: unknown })?.parserVersion !== ENTRIES_PARSER_VERSION) return null;
  const races: AheadRace[] = [];
  const zone = trackTimezone(slug, country);
  for (const row of value) {
    if (!row || typeof row !== "object") return null;
    const race = row as AheadRace;
    if (!Number.isInteger(race.number) || !Array.isArray(race.runners)) return null;
    const runners = race.runners.filter((runner) => runner && typeof runner.name === "string" && runner.name);
    if (!runners.length) continue;
    races.push({
      ...race,
      parserVersion: ENTRIES_PARSER_VERSION,
      conditions: race.conditions ?? null,
      wagers: race.wagers ?? null,
      timezone: zone,
      runners,
      runnerCount: runners.filter((runner) => !runner.scratched).length,
      sexRestriction: sexRestrictionOf(race),
    });
  }
  return races;
}

/** Keep a stored card only when this parser wrote it. An older card is left out so the next read fetches the page. */
export function acceptStoredCards(rows: Array<Record<string, unknown>>) {
  for (const row of rows) {
    const date = String(row.race_date ?? "").slice(0, 10);
    const slug = String(row.track_slug ?? "");
    const code = row.code === "harness" ? "harness" : row.code === "gallops" ? "gallops" : null;
    const country = row.country === "ca" ? "ca" : row.country === "us" ? "us" : null;
    const at = Date.parse(String(row.fetched_at ?? ""));
    if (!code || !DAY.test(date) || !country || !Number.isFinite(at)) continue;
    const races = asRaces(row.races, slug, country);
    if (!races?.length) continue;
    if (cards.has(cardKey(slug, date, code))) continue;
    rememberCard({ at, slug, date, country, track: String(row.track_name ?? slug), races, code, source: code === "harness" ? (slug === "woodbine-mohawk" ? "mohawk" : "meadowlands") : slug === "los-alamitos" ? "los-alamitos" : "hrn" });
  }
}

async function loadStored(from: string, to: string) {
  if (process.env.NODE_ENV === "test") return;
  try {
    const { data, error } = await supabase
      .from("entries_ahead_cards")
      .select("race_date,code,track_slug,country,track_name,races,fetched_at")
      .in("code", ["gallops", "harness"])
      .gte("race_date", from)
      .lte("race_date", to);
    if (error || !data) return;
    acceptStoredCards(data as Array<Record<string, unknown>>);
  } catch {
    // Memory stays as it is.
  }
}

async function fetchCard(track: DayTrack, date: string, fetches: { cards: number }): Promise<void> {
  if (cardFresh(date, track.slug)) return;
  const html = await pull(`${ORIGIN}/entries-results/${track.slug}/${date}`);
  fetches.cards += 1;
  if (!html) return;
  const races = parseEntriesCard(html, track.country, track.slug);
  if (!races.length) {
    cards.delete(cardKey(track.slug, date, "gallops"));
    return;
  }
  const card: AheadCard = { at: clock().getTime(), slug: track.slug, date, country: track.country, track: track.name, races, code: "gallops", source: "hrn" };
  rememberCard(card);
  await persistCard(card);
}

async function enrichCard(card: AheadCard) {
  try {
    const extras = await fetchTurfArchiveEntries(hrnSlug(card.slug) ?? card.slug, card.date);
    const index = extras ? enrichmentIndex(extras) : new Map();
    const mergedRaces = card.races.map((race) => {
      const runners = race.runners.map((runner) => {
        const extra = index.get(`${race.number}|${foldHorse(runner.name)}`);
        return applyEnrichment(runner as unknown as Record<string, unknown>, extra) as unknown as AheadRunner;
      });
      const present = new Set(runners.map((runner) => foldHorse(runner.name)));
      for (const extra of extras ?? []) {
        if (extra.raceNumber !== race.number || !extra.scratched || present.has(foldHorse(extra.name))) continue;
        present.add(foldHorse(extra.name));
        runners.push({
          ...emptyRunner(0, extra.name),
          number: null,
          barrier: null,
          scratched: true,
          changes: extra.changes ?? "Scratched",
          owner: extra.owner,
          breeder: extra.breeder,
        });
      }
      return { ...race, runners, runnerCount: runners.filter((runner) => !runner.scratched).length };
    });
    const stored = await storedRunnerFacts(
      mergedRaces.flatMap((race) => race.runners.map((runner) => ({ name: runner.name, sire: runner.sire, dam: runner.dam }))),
      card.date,
    );
    const races = mergedRaces.map((race) => ({
      ...race,
      runners: race.runners.map((runner) => {
        const facts = stored.get(foldHorse(runner.name));
        const age = runner.age ?? facts?.age ?? null;
        const storedSex = normalizeRunnerSex(facts?.sex) ?? normalizeRunnerSex(runner.sex);
        return {
          ...runner,
          dam: runner.dam ?? facts?.dam ?? null,
          damSire: runner.damSire ?? facts?.damSire ?? null,
          breeder: runner.breeder ?? facts?.breeder ?? null,
          sire: runner.sire ?? facts?.sire ?? null,
          age,
          sex: storedSex ?? sexFromRaceConditions(race.conditions, age) ?? null,
          ownBlackType: facts?.ownBlackType === true || runner.ownBlackType === true,
          ownBlackTypeText: facts?.ownBlackTypeText ?? runner.ownBlackTypeText ?? null,
          damBlackType: facts?.damBlackType === true || runner.damBlackType === true,
          damBlackTypeText: facts?.damBlackTypeText ?? runner.damBlackTypeText ?? null,
        };
      }),
    }));
    const next = { ...card, races, enrichedAt: clock().getTime() };
    rememberCard(next);
    await persistCard(next);
  } catch {
    // Enrichment is optional. The Horse Racing Nation card stays.
  }
}

function emptyRunner(number: number, name: string): AheadRunner {
  return {
    number,
    name,
    jockey: null,
    trainer: null,
    barrier: number,
    sire: null,
    dam: null,
    damSire: null,
    sex: null,
    age: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    damBlackType: false,
    damBlackTypeText: null,
    scratched: false,
    morningLine: null,
    claimingPrice: null,
    weight: null,
    medication: null,
    equipment: null,
    breeder: null,
    changes: null,
    jockeyStats: null,
    trainerStats: null,
    recentFigures: null,
    badges: [],
  };
}

/** The text after "Race #N" is the post time on Horse Racing Nation, not a race name. Trip comments are not on this page. */
function raceTitle(headerHtml: string) {
  const named = decodeHtml(headerHtml).match(/race\s*#\s*\d+\s*,\s*(.+)$/i)?.[1]?.trim() ?? "";
  if (!named || /^\d{1,2}:\d{2}\s*(?:a|p)\.?m\.?$/i.test(named)) return null;
  return named;
}

function raceShell(number: number, timezone: string, runners: AheadRunner[], extra: Partial<AheadRace> = {}): AheadRace {
  return {
    number,
    parserVersion: ENTRIES_PARSER_VERSION,
    name: extra.name ?? null,
    distance: extra.distance ?? null,
    surface: extra.surface ?? null,
    raceClass: extra.raceClass ?? null,
    conditions: extra.conditions ?? null,
    wagers: extra.wagers ?? null,
    abandoned: false,
    startTime: extra.startTime ?? null,
    timezone,
    runners,
    runnerCount: runners.filter((runner) => !runner.scratched).length,
    purse: extra.purse ?? null,
    purseCurrency: extra.purse != null ? "USD" : null,
    purseFormatted: extra.purse != null ? `$${extra.purse.toLocaleString("en-US")}` : null,
    claimingPrice: extra.claimingPrice ?? null,
    claimingPriceMin: null,
    claimingPriceMax: null,
    sexRestriction: sexRestrictionOf(extra),
  };
}

function programToRaces(races: ProgramRace[], timezone: string): AheadRace[] {
  return races.map((race) =>
    raceShell(
      race.number,
      timezone,
      race.runners.map((runner) => ({
        ...emptyRunner(runner.number, runner.name),
        jockey: runner.jockey,
        trainer: runner.trainer,
        sire: runner.sire,
        dam: runner.dam,
        damSire: runner.damSire,
        sex: runner.sex,
        age: runner.age,
        morningLine: runner.morningLine,
        claimingPrice: runner.claimingPrice,
        weight: runner.weight,
        medication: runner.medication,
        color: runner.color,
        owner: runner.owner,
        stateBred: runner.stateBred,
      })),
      {
        conditions: race.conditions,
        distance: race.distance,
        purse: race.purse,
        startTime: race.startTime,
        claimingPrice: race.runners.find((runner) => runner.claimingPrice)?.claimingPrice ?? null,
      },
    ),
  );
}

function harnessToRaces(races: HarnessRace[], timezone: string): AheadRace[] {
  return races.map((race) =>
    raceShell(
      race.number,
      timezone,
      race.runners.map((runner) => ({
        ...emptyRunner(runner.number, runner.name),
        jockey: runner.driver,
        trainer: runner.trainer,
        sire: runner.sire,
        dam: runner.dam,
        damSire: runner.damSire,
        sex: runner.sex,
        age: runner.age,
        morningLine: runner.morningLine,
      })),
      {
        name: race.name,
        distance: race.distance,
        raceClass: race.raceClass,
        conditions: race.conditions,
        purse: race.purse,
        startTime: race.startTime,
      },
    ),
  );
}

function mergeProgram(card: AheadCard, races: AheadRace[]) {
  const byRace = new Map(races.map((race) => [race.number, race]));
  return card.races.map((race) => {
    const extra = byRace.get(race.number);
    if (!extra) return race;
    const byName = new Map(extra.runners.map((runner) => [foldHorse(runner.name), runner]));
    const conditions = race.conditions ?? extra.conditions;
    return {
      ...race,
      conditions,
      sexRestriction: sexRestrictionOf({ ...race, conditions }),
      distance: race.distance ?? extra.distance,
      purse: race.purse ?? extra.purse,
      runners: race.runners.map((runner) => {
        const found = byName.get(foldHorse(runner.name));
        if (!found) return runner;
        return {
          ...runner,
          jockey: runner.jockey ?? found.jockey,
          trainer: runner.trainer ?? found.trainer,
          sire: runner.sire ?? found.sire,
          dam: runner.dam ?? found.dam,
          damSire: runner.damSire ?? found.damSire,
          sex: runner.sex ?? found.sex,
          age: runner.age ?? found.age,
          morningLine: runner.morningLine ?? found.morningLine,
          claimingPrice: runner.claimingPrice ?? found.claimingPrice,
          weight: runner.weight ?? found.weight,
          medication: runner.medication ?? found.medication,
          color: runner.color ?? found.color ?? null,
          owner: runner.owner ?? found.owner ?? null,
          stateBred: runner.stateBred ?? found.stateBred ?? null,
        };
      }),
    };
  });
}

async function saveExtra(card: AheadCard) {
  rememberCard(card);
  await persistCard(card);
}

async function dropExtra(slug: string, date: string, code: "gallops" | "harness") {
  cards.delete(cardKey(slug, date, code));
  if (process.env.NODE_ENV === "test") return;
  try {
    await supabase.from("entries_ahead_cards").delete().eq("race_date", date).eq("code", code).eq("track_slug", slug);
  } catch {
    // A missing table leaves memory as the source.
  }
}

/** Los Alamitos, Meadowlands, and Mohawk. Each source is isolated from the others and from Horse Racing Nation. */
async function refreshExtraCards() {
  const today = entriesAheadToday();
  const through = shift(today, ENTRIES_AHEAD_HARD_CAP);
  try {
    const listed = await fetchLosAlamitosIndex();
    const dates = listed.length
      ? listed.filter((date) => date >= today && date <= through)
      : Array.from({ length: 8 }, (_, step) => shift(today, step));
    for (const date of dates) {
      try {
        const program = await fetchLosAlamitosProgram(date);
        if (!program) continue;
        const races = programToRaces(program, trackTimezone("los-alamitos", "us"));
        if (!races.length) continue;
        const existing = findCard("los-alamitos", date, "gallops");
        if (existing && existing.source !== "los-alamitos" && !existing.races.some((race) => /y$/i.test(race.distance ?? ""))) {
          await saveExtra({ at: clock().getTime(), slug: "los-alamitos-qh", date, country: "us", track: "Los Alamitos Quarter Horse", races, code: "gallops", source: "los-alamitos" });
        } else if (existing) await saveExtra({ ...existing, races: mergeProgram(existing, races), at: clock().getTime(), source: existing.source });
        else await saveExtra({ at: clock().getTime(), slug: "los-alamitos", date, country: "us", track: "Los Alamitos", races, code: "gallops", source: "los-alamitos" });
      } catch {
        // One missing Los Alamitos PDF does not stop the other days.
      }
    }
  } catch {
    // Los Alamitos is optional.
  }
  try {
    for (let date = today; date <= through; date = shift(date, 1)) {
      try {
        const card = await fetchMeadowlandsCard(date);
        if (!card.read) continue;
        if (!card.races.length) {
          await dropExtra("meadowlands", date, "harness");
          continue;
        }
        await saveExtra({
          at: clock().getTime(),
          slug: "meadowlands",
          date,
          country: "us",
          track: "Meadowlands",
          races: harnessToRaces(card.races, "America/New_York"),
          code: "harness",
          source: "meadowlands",
        });
      } catch {
        // One Meadowlands day does not stop the next.
      }
    }
  } catch {
    // Meadowlands is optional.
  }
  try {
    for (let date = today; date <= through; date = shift(date, 1)) {
      try {
        const races = await fetchMohawkCard(date);
        if (!races?.length) continue;
        await saveExtra({
          at: clock().getTime(),
          slug: "woodbine-mohawk",
          date,
          country: "ca",
          track: "Woodbine Mohawk Park",
          races: harnessToRaces(races, "America/Toronto"),
          code: "harness",
          source: "mohawk",
        });
      } catch {
        // One Mohawk day does not stop the next.
      }
    }
  } catch {
    // Mohawk is optional.
  }
}

async function enrichCards() {
  const pending = [...cards.values()].filter((card) => card.code !== "harness" && (!card.enrichedAt || clock().getTime() - card.enrichedAt > ENTRIES_AHEAD_NEAR_CARD_MS));
  await mapPool(pending, (card) => enrichCard(card));
}

async function mapPool<T>(items: T[], fn: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Math.min(CARD_POOL, items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const item = items[next++];
        await fn(item);
      }
    }),
  );
}

async function run(): Promise<RefreshStats> {
  const stats: RefreshStats = {
    startedAt: clock().toISOString(),
    finishedAt: null,
    indexFetches: 0,
    cardFetches: 0,
    daysWithMeetings: 0,
    furthestDate: null,
  };
  lastStats = stats;
  if (!entriesAheadOn()) {
    stats.finishedAt = clock().toISOString();
    return stats;
  }
  try {
    const today = entriesAheadToday();
    for (const [key, card] of [...cards.entries()]) if (card.date < today) cards.delete(key);
    for (const date of [...scans.keys()]) if (date < today) scans.delete(date);
    await forgetStoredBefore(today);
    await loadStored(today, shift(today, ENTRIES_AHEAD_HARD_CAP));
    let empty = 0;
    let failed = 0;
    const fetches = { cards: 0 };
    for (let step = 0; step <= ENTRIES_AHEAD_HARD_CAP; step++) {
      const date = shift(today, step);
      if (indexFresh(date)) {
        const count = scans.get(date)?.count ?? 0;
        if (count > 0) {
          empty = 0;
          stats.daysWithMeetings += 1;
          stats.furthestDate = date;
        } else {
          empty += 1;
        }
        if (step >= ENTRIES_AHEAD_MIN_DAYS && empty >= ENTRIES_AHEAD_EMPTY_STOP) break;
        continue;
      }
      const html = await pull(`${ORIGIN}/entries-results/${date}`);
      stats.indexFetches += 1;
      if (!html) {
        failed += 1;
        scans.set(date, { at: clock().getTime(), ok: false, count: scans.get(date)?.count ?? 0 });
        if (failed >= FAIL_STOP && step >= ENTRIES_AHEAD_MIN_DAYS) break;
        continue;
      }
      failed = 0;
      const tracks = parseEntriesDay(html, date);
      const scan: Scan = { at: clock().getTime(), ok: true, count: tracks.length };
      scans.set(date, scan);
      await persistScan(date, scan);
      const listed = new Set(tracks.map((track) => track.slug));
      // A page without the tracks heading is not an empty day. Leave the cards already stored.
      if (/<h2>\s*Tracks\s*<\/h2>/i.test(html)) {
        for (const [key, card] of [...cards.entries()]) {
          if (card.date === date && card.source === "hrn" && !listed.has(card.slug)) cards.delete(key);
        }
      }
      await mapPool(tracks, (track) => fetchCard(track, date, fetches));
      stats.cardFetches = fetches.cards;
      if (tracks.length) {
        empty = 0;
        stats.daysWithMeetings += 1;
        stats.furthestDate = date;
      } else {
        empty += 1;
      }
      if (step >= ENTRIES_AHEAD_MIN_DAYS && empty >= ENTRIES_AHEAD_EMPTY_STOP) break;
    }
    await refreshExtraCards();
    await enrichCards();
    stats.finishedAt = clock().toISOString();
    return stats;
  } finally {
    await invalidateClaimBoard();
  }
}

/** One scan at a time. A second caller shares the scan already running. */
export function refreshEntriesAhead(): Promise<RefreshStats> {
  if (running) return running;
  running = run().finally(() => {
    running = null;
    void import("./claimPedigreeEnrich.js").then((mod) => mod.noteEntriesAheadRefreshed()).catch(() => undefined);
  });
  return running;
}

/** 15 seconds after boot, then every 30 minutes, and only when the flag is exactly on. */
export function startEntriesAhead() {
  if (started || process.env.NODE_ENV === "test") return false;
  if (!entriesAheadOn()) return false;
  started = true;
  const tick = () => void refreshEntriesAhead().catch(() => undefined);
  setTimeout(tick, ENTRIES_AHEAD_FIRST_RUN_MS).unref?.();
  setInterval(tick, ENTRIES_AHEAD_REFRESH_MS).unref?.();
  return true;
}

function datesOf(from: string, to: string) {
  const today = entriesAheadToday();
  const out: string[] = [];
  const start = from > today ? from : today;
  for (let date = start; date <= to && out.length < ENTRIES_AHEAD_RANGE_DAYS; date = shift(date, 1)) out.push(date);
  return out;
}

async function ensure(dates: string[], waitMs = REQUEST_WAIT_MS) {
  const missing = dates.filter((date) => !scans.get(date)?.ok && !meetingsOn(date).length);
  if (!missing.length) {
    if (dates.some((date) => !indexFresh(date))) void refreshEntriesAhead().catch(() => undefined);
    return;
  }
  const job = refreshEntriesAhead();
  const wait = Math.max(0, waitMs);
  if (!wait) {
    void job.catch(() => undefined);
    return;
  }
  await Promise.race([job, new Promise((resolve) => setTimeout(resolve, wait))]);
}

function firstStart(meeting: { date?: string; races?: Array<{ startTime?: string | null }> }) {
  return meeting.races?.find((race) => race.startTime)?.startTime ?? meeting.date ?? "";
}

/** Canonical track slug so FormFav "parx" and Horse Racing Nation "parx-racing" are one meeting. */
export function aheadMeetingKey(meeting: { date?: unknown; raceCode?: unknown; slug?: unknown; track?: unknown }) {
  const slug = hrnSlug(meeting.slug) ?? hrnSlug(meeting.track) ?? String(meeting.slug ?? "");
  return `${meeting.date}|${meeting.raceCode}|${slug}`;
}

/** Races the meetings list can show. A listed track with no race, or every race scratched down to nobody, is empty. */
export function meetingRaceCount(meeting: { races?: unknown }) {
  if (!Array.isArray(meeting.races)) return 0;
  return meeting.races.filter((race) => {
    if (!race || typeof race !== "object") return false;
    const runners = (race as { runners?: unknown }).runners;
    if (typeof runners === "number") return runners > 0;
    if (Array.isArray(runners)) return runners.some((runner) => runner && typeof runner === "object" && String((runner as { name?: unknown }).name ?? "").trim());
    return true;
  }).length;
}

function richerMeeting(current: Record<string, unknown>, next: Record<string, unknown>) {
  return meetingRaceCount(next) > meetingRaceCount(current) ? next : current;
}

function namedMeeting(meeting: Record<string, unknown>) {
  const track = canonicalTrackName(meeting.slug) ?? canonicalTrackName(meeting.track);
  if (!track || meeting.track === track) return meeting;
  return { ...meeting, track };
}

function dedupeMeetings(rows: Array<Record<string, unknown>>) {
  const byKey = new Map<string, Record<string, unknown>>();
  const order: string[] = [];
  for (const meeting of rows) {
    const key = aheadMeetingKey(meeting);
    const named = namedMeeting(meeting);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, named);
      order.push(key);
      continue;
    }
    byKey.set(key, richerMeeting(prev, named));
  }
  return order.map((key) => byKey.get(key)!).filter((meeting) => meetingRaceCount(meeting) > 0);
}

function raceNumberOf(race: Record<string, unknown>) {
  const raw = race.number ?? race.raceNumber;
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : null;
}

function raceConditionsText(race: Record<string, unknown>) {
  for (const key of ["conditions", "raceConditions", "race_conditions", "conditionBook", "restrictions"]) {
    const value = race[key];
    if (typeof value !== "string" && typeof value !== "number") continue;
    const trimmed = String(value).replace(/\s+/g, " ").trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function missingSexFields(race: Record<string, unknown>) {
  const sex = race.sexRestriction;
  return !raceConditionsText(race) || sex == null || sex === "";
}

/** Copy Horse Racing Nation conditions onto a FormFav/catalog race that has none, then recompute sexRestriction. */
function enrichRaceFromAhead(race: unknown, ahead: Record<string, unknown> | undefined) {
  if (!race || typeof race !== "object") return race;
  const row = race as Record<string, unknown>;
  const copiedStart = !row.startTime && typeof ahead?.startTime === "string" && ahead.startTime ? ahead.startTime : null;
  if (!missingSexFields(row) && !copiedStart) return row;
  const copied = !raceConditionsText(row) ? raceConditionsText(ahead ?? {}) : null;
  const next: Record<string, unknown> = { ...(copied ? { ...row, conditions: copied } : row), ...(copiedStart ? { startTime: copiedStart } : {}) };
  const sexRestriction = sexRestrictionOf(next);
  if (next.startTime === row.startTime && sexRestriction === (row.sexRestriction ?? null) && (row.conditions ?? null) === (next.conditions ?? null) && next === row) return row;
  return { ...next, sexRestriction };
}

function enrichMeetingFromAhead(meeting: Record<string, unknown>, ahead: Record<string, unknown> | undefined) {
  if (!Array.isArray(meeting.races)) return meeting;
  const byNumber = new Map<number, Record<string, unknown>>();
  if (ahead && Array.isArray(ahead.races)) {
    for (const race of ahead.races) {
      if (!race || typeof race !== "object") continue;
      const number = raceNumberOf(race as Record<string, unknown>);
      if (number != null) byNumber.set(number, race as Record<string, unknown>);
    }
  }
  let changed = false;
  const races = meeting.races.map((race) => {
    if (!race || typeof race !== "object") return race;
    const row = race as Record<string, unknown>;
    const number = raceNumberOf(row);
    const next = enrichRaceFromAhead(row, number != null ? byNumber.get(number) : undefined);
    if (next !== race) changed = true;
    return next;
  });
  return changed ? { ...meeting, races } : meeting;
}

/**
 * Add thoroughbred meetings FormFav did not already return, and fill missing
 * conditions / sexRestriction on a meeting FormFav or the catalog already listed.
 * Matching uses the same track+date key as deduplication. Past days and an off
 * flag stay as they were. Cards already in memory or `entries_ahead_cards` are
 * reused; this does not fetch a race page per meeting.
 */
export async function mergeEntriesAhead<T extends { from?: string; to?: string; meetings: Array<Record<string, unknown>> }>(
  body: T,
  waitMs = REQUEST_WAIT_MS,
): Promise<T> {
  if (!entriesAheadOn()) return body;
  const from = typeof body.from === "string" ? body.from : "";
  const to = typeof body.to === "string" ? body.to : from;
  if (!DAY.test(from) || !DAY.test(to)) return body;
  const dates = datesOf(from, to);
  if (!dates.length) return body;
  await loadStored(dates[0], dates[dates.length - 1]);
  await ensure(dates, waitMs);
  const kept = dedupeMeetings(body.meetings);
  const aheadByKey = new Map<string, Record<string, unknown>>();
  for (const date of dates) {
    for (const meeting of meetingsOn(date)) aheadByKey.set(aheadMeetingKey(meeting), meeting);
  }
  const enriched = kept.map((meeting) => enrichMeetingFromAhead(meeting, aheadByKey.get(aheadMeetingKey(meeting))));
  const seen = new Set(enriched.map((meeting) => aheadMeetingKey(meeting)));
  const extra = dates.flatMap((date) => meetingsOn(date)).filter((meeting) => !seen.has(aheadMeetingKey(meeting))).map((meeting) => namedMeeting(meeting));
  const unchanged = !extra.length && enriched.every((meeting, index) => meeting === kept[index]) && kept.every((meeting, index) => meeting === body.meetings[index]);
  if (unchanged) return body;
  const meetings = [...enriched, ...extra].sort(
    (a, b) => firstStart(a).localeCompare(firstStart(b)) || String(a.track ?? "").localeCompare(String(b.track ?? "")),
  );
  return { ...body, meetings };
}

/** The race card when FormFav has no form for it. Null for past days, harness, greyhounds, and an off flag. */
export async function aheadRace(where: { date: string; track: string; race: number; raceCode: string; country: string }) {
  if (!entriesAheadOn()) return null;
  if (where.raceCode !== "gallops" && where.raceCode !== "harness") return null;
  if (!DAY.test(where.date) || where.date < entriesAheadToday()) return null;
  const country = aheadCountry("", where.track);
  if (!country) return null;
  const code = where.raceCode === "harness" ? "harness" : "gallops";
  const key = cardKey(hrnSlug(where.track) ?? where.track, where.date, code);
  let card = findCard(where.track, where.date, code);
  if (!card) {
    await loadStored(where.date, where.date);
    card = findCard(where.track, where.date, code);
  }
  const missedAt = misses.get(key) ?? 0;
  if (code === "gallops" && (!card || !cardFresh(where.date, where.track)) && clock().getTime() - missedAt >= MISS_MS) {
    const html = await pull(`${ORIGIN}/entries-results/${where.track}/${where.date}`);
    if (!html) misses.set(key, clock().getTime());
    if (html) {
      misses.delete(key);
      const races = parseEntriesCard(html, card?.country ?? country, where.track);
      if (!races.length) misses.set(key, clock().getTime());
      if (races.length) {
        card = {
          at: clock().getTime(),
          slug: where.track,
          date: where.date,
          country: card?.country ?? country,
          track: card?.track ?? where.track,
          races,
          code: "gallops",
          source: "hrn",
        };
        rememberCard(card);
        await persistCard(card);
      }
    }
  }
  const race = card?.races.find((item) => item.number === where.race);
  if (!race || !race.runners.length) return null;
  const form = {
    date: where.date,
    track: card!.track,
    raceNumber: race.number,
    raceName: race.name,
    distance: race.distance,
    surface: race.surface,
    condition: null,
    weather: null,
    raceClass: race.raceClass,
    conditions: race.conditions ?? null,
    wagers: race.wagers ?? null,
    abandoned: false,
    startTime: race.startTime,
    timezone: race.timezone,
    prizeMoney: race.purse != null ? String(race.purse) : null,
    numberOfRunners: race.runnerCount,
    purse: race.purse,
    purseCurrency: race.purseCurrency,
    purseFormatted: race.purseFormatted,
    claimingPrice: race.claimingPrice,
    claimingPriceMin: race.claimingPriceMin,
    claimingPriceMax: race.claimingPriceMax,
    sexRestriction: race.sexRestriction ?? sexRestrictionOf(race),
    runners: race.runners.map((runner) => ({
      number: runner.number,
      name: runner.name,
      jockey: runner.jockey,
      trainer: runner.trainer,
      weight: runner.weight ?? null,
      claim: null,
      claimingPrice: runner.claimingPrice,
      barrier: runner.barrier,
      age: runner.age ?? null,
      sex: runner.sex ?? null,
      sire: runner.sire,
      dam: runner.dam ?? null,
      damSire: runner.damSire ?? null,
      medication: runner.medication ?? null,
      equipment: runner.equipment ?? null,
      breeder: runner.breeder ?? null,
      changes: runner.changes ?? null,
      jockeyStats: runner.jockeyStats ?? null,
      trainerStats: runner.trainerStats ?? null,
      recentFigures: runner.recentFigures ?? null,
      morningLine: runner.morningLine,
      scratched: runner.scratched,
      color: runner.color ?? null,
      owner: runner.owner ?? null,
      stateBred: runner.stateBred ?? null,
      badges: runner.badges,
    })),
  };
  return { form, predictions: null, results: null };
}

/** Copy already-enriched optional fields onto a FormFav race. Does not fetch. */
export async function attachAheadDetails<T extends { form?: { runners?: Array<Record<string, unknown>>; conditions?: unknown; wagers?: unknown; timezone?: unknown } }>(
  body: T,
  where: { date: string; track: string; race: number; raceCode?: string },
): Promise<T> {
  if (!entriesAheadOn() || !body.form?.runners?.length) return body;
  const code = where.raceCode === "harness" ? "harness" : "gallops";
  let card = findCard(where.track, where.date, where.raceCode ? code : undefined);
  if (!card) {
    await loadStored(where.date, where.date);
    card = findCard(where.track, where.date, where.raceCode ? code : undefined);
  }
  const race = card?.races.find((item) => item.number === where.race);
  if (!race) return body;
  const byName = new Map(race.runners.map((runner) => [foldHorse(runner.name), runner]));
  const runners = body.form.runners.map((runner) => {
    const extra = byName.get(foldHorse(String(runner.name ?? "")));
    if (!extra) return runner;
    return {
      ...runner,
      weight: runner.weight ?? extra.weight ?? null,
      dam: runner.dam ?? extra.dam ?? null,
      damSire: runner.damSire ?? extra.damSire ?? null,
      sex: runner.sex ?? extra.sex ?? null,
      age: runner.age ?? extra.age ?? null,
      medication: runner.medication ?? extra.medication ?? null,
      equipment: runner.equipment ?? extra.equipment ?? null,
      owner: runner.owner ?? extra.owner ?? null,
      breeder: runner.breeder ?? extra.breeder ?? null,
      changes: runner.changes ?? extra.changes ?? null,
      scratched: runner.scratched === true || extra.scratched === true,
      claimingPrice: runner.claimingPrice ?? extra.claimingPrice ?? null,
      jockeyStats: runner.jockeyStats ?? extra.jockeyStats ?? null,
      trainerStats: runner.trainerStats ?? extra.trainerStats ?? null,
      recentFigures: runner.recentFigures ?? extra.recentFigures ?? null,
    };
  });
  return {
    ...body,
    form: {
      ...body.form,
      runners,
      conditions: body.form.conditions ?? race.conditions ?? null,
      wagers: body.form.wagers ?? race.wagers ?? null,
      timezone: body.form.timezone ?? race.timezone,
    },
  };
}
