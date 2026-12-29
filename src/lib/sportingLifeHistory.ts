/**
 * Full career starts from public Sporting Life horse profiles.
 * FormFav has no career past-performance endpoint. Sporting Life profile pages
 * embed the career list; result pages add surface, winner time, and post.
 * A field the page did not publish stays null. A lookup that cannot tell two
 * horses apart stores nothing.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { canonicalTrack } from "./trackNames";
import { foldTrackName } from "./tvChannels";
import { loadHoriseStarts, shiftDay } from "./horiseHistory";
import { hrnSlug } from "./hrnRaceMoney";
import { parseHrnResults } from "./resultsParse";
import { dropFreshPrefix } from "./freshCache";
import { yieldLoop } from "./yieldLoop";

export const SPORTING_LIFE_ORIGIN = "https://www.sportinglife.com";
const UA = "Mozilla/5.0 (compatible; StayblzHorseHistory/1.0; +https://stayblz-app.com)";
const FETCH_MS = 8_000;
const FRESH_MS = 24 * 60 * 60_000;
const FAIL_RETRY_MS = 30 * 60_000;
const FIRST_WAIT_MS = 1_500;
const ENRICH_LIMIT = 15;
const ENRICH_PARALLEL = 4;
const LOOKUP_RACE_CAP = 12;
/** A date-only hint has no track, so the horse can be past the first meetings on a full card. */
const LOOKUP_DAY_RACE_CAP = 240;
const LOOKUP_DAY_BUDGET_MS = 20_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Bump when name matching changes so cached `not_found` misses retry once. */
export const SPORTING_LIFE_MATCHER_VERSION = 5;
const MATCHER_ERROR = /^matcher:(\d+):(?:\s*(.*))?$/;

export type CareerHintStart = {
  date: string;
  track: string | null;
  raceNumber: number | null;
};

export type CareerLookupHints = {
  name: string;
  trainer?: string | null;
  sire?: string | null;
  dam?: string | null;
  recentStarts?: CareerHintStart[];
};

export type ParsedCareerStart = {
  raceDate: string;
  trackName: string | null;
  trackNorm: string;
  raceNumber: number;
  raceType: string | null;
  distance: string | null;
  condition: string | null;
  finishPosition: number | null;
  fieldSize: number | null;
  jockey: string | null;
  trainer: string | null;
  odds: string | null;
  weight: string | null;
  rating: number | null;
  beatenLengths: string | null;
  chartUrl: string | null;
  sourceUrl: string | null;
  raceId: number | null;
};

export type ParsedHorseProfile = {
  sourceHorseId: string;
  name: string;
  trainer: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  owner: string | null;
  foaled: string | null;
  age: number | null;
  color: string | null;
  sex: string | null;
  careerStarts: number | null;
  careerWins: number | null;
  careerSeconds: number | null;
  careerThirds: number | null;
  profileUrl: string;
  starts: ParsedCareerStart[];
};

export type ResultEnrichment = {
  surface: string | null;
  condition: string | null;
  winnerTime: string | null;
  fieldSize: number | null;
  postPosition: number | null;
  finishPosition: number | null;
  jockey: string | null;
  trainer: string | null;
  odds: string | null;
  rating: number | null;
  horseId: string | null;
};

export type CachedCareerStart = {
  horseKey: string;
  horseName: string;
  source: string;
  sourceHorseId: string | null;
  raceDate: string;
  trackName: string | null;
  trackNorm: string;
  raceNumber: number;
  raceType: string | null;
  breed: string | null;
  distance: string | null;
  surface: string | null;
  condition: string | null;
  finishPosition: number | null;
  fieldSize: number | null;
  jockey: string | null;
  trainer: string | null;
  odds: string | null;
  weight: string | null;
  postPosition: number | null;
  rating: number | null;
  speedFigure: number | null;
  winnerTime: string | null;
  finalTime: string | null;
  beatenLengths: string | null;
  purse: number | null;
  claimingPrice: number | null;
  chartUrl: string | null;
  sourceUrl: string | null;
};

export type CareerSyncState = {
  horseKey: string;
  source: string;
  sourceHorseId: string | null;
  sourceProfileUrl: string | null;
  lastSyncedAt: string | null;
  status: string;
  lastError: string | null;
};

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
type Row = Record<string, unknown>;

let fetcher: Fetcher | null = null;
const inflight = new Map<string, Promise<void>>();
const enrichInflight = new Map<string, Promise<void>>();
const enrichAttempted = new Map<string, number>();
const refreshStarted = new Map<string, number>();
const ENRICH_COOLDOWN_MS = 30 * 60_000;

function refreshTimeoutMs() {
  const raw = Number(process.env.SPORTING_LIFE_REFRESH_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 30_000;
}

export function setSportingLifeFetch(fn: Fetcher | null) {
  fetcher = fn;
  inflight.clear();
  enrichInflight.clear();
  enrichAttempted.clear();
  refreshStarted.clear();
}

function careerRefreshing(horseKey: string) {
  const started = refreshStarted.get(horseKey);
  if (started != null && Date.now() - started >= refreshTimeoutMs()) {
    inflight.delete(horseKey);
    enrichInflight.delete(horseKey);
    refreshStarted.delete(horseKey);
    return false;
  }
  const busy = inflight.has(horseKey) || enrichInflight.has(horseKey);
  if (!busy) refreshStarted.delete(horseKey);
  return busy;
}

function markRefresh(horseKey: string) {
  if (!refreshStarted.has(horseKey)) refreshStarted.set(horseKey, Date.now());
}

function liveEnabled() {
  if (process.env.SPORTING_LIFE_HISTORY?.trim().toLowerCase() === "off") return false;
  if (process.env.NODE_ENV === "test" && !fetcher) return false;
  return true;
}

function fold(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Compare horse, sire, dam, and trainer names without apostrophes, punctuation, or spaces. */
function foldName(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "");
}

function matcherVersionFromError(lastError: string | null | undefined) {
  const match = String(lastError ?? "").match(MATCHER_ERROR);
  return match ? Number(match[1]) : 1;
}

function withMatcherVersion(message: string | null | undefined) {
  const detail = text(message, 280);
  return detail ? `matcher:${SPORTING_LIFE_MATCHER_VERSION}: ${detail}` : `matcher:${SPORTING_LIFE_MATCHER_VERSION}`;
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
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

export function namesMatch(left: string | null | undefined, right: string | null | undefined) {
  if (!left || !right) return false;
  const a = foldName(left);
  const b = foldName(right);
  if (!a || !b) return false;
  return a === b;
}

export function normalizeTrackKey(track: string | null | undefined): string {
  const raw = text(track, 120);
  if (!raw) return "";
  return canonicalTrack(raw)?.key ?? foldTrackName(raw);
}

export function sportingLifeSlug(value: string): string {
  return fold(value).replace(/ /g, "-");
}

export function parseRaceLabel(raceName: string | null | undefined): { raceNumber: number | null; raceType: string | null } {
  const raw = text(raceName, 160);
  if (!raw) return { raceNumber: null, raceType: null };
  const match = raw.match(/^Race\s+(\d{1,2})\s*[-–:]\s*(.+)$/i) ?? raw.match(/^Race\s+(\d{1,2})\b(.*)$/i);
  if (!match) return { raceNumber: null, raceType: raw };
  const raceNumber = Number(match[1]);
  const raceType = text(match[2]?.replace(/^[-–:\s]+/, "") ?? "", 120);
  return {
    raceNumber: Number.isInteger(raceNumber) && raceNumber >= 1 && raceNumber <= 30 ? raceNumber : null,
    raceType,
  };
}

export function sportingLifeResultUrl(date: string, track: string, raceId: number, raceName: string | null): string {
  const course = sportingLifeSlug(track);
  const slug = sportingLifeSlug(raceName || `race-${raceId}`);
  return `${SPORTING_LIFE_ORIGIN}/racing/results/${date}/${course}/${raceId}/${slug}`;
}

export function sportingLifeProfileUrl(horseId: string | number): string {
  return `${SPORTING_LIFE_ORIGIN}/racing/profiles/horse/${horseId}`;
}

export function parseNextData(html: string): Record<string, unknown> | null {
  const marker = html.search(/id=["']__NEXT_DATA__["']/i);
  let raw: string | null = null;
  if (marker >= 0) {
    const open = html.indexOf(">", marker);
    const close = open >= 0 ? html.indexOf("</script>", open + 1) : -1;
    if (open >= 0 && close > open) raw = html.slice(open + 1, close);
  }
  if (!raw) {
    const match = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    raw = match?.[1] ?? null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function pageProps(html: string): Record<string, unknown> | null {
  const data = parseNextData(html);
  const props = data?.props;
  if (!props || typeof props !== "object") return null;
  const page = (props as Record<string, unknown>).pageProps;
  return page && typeof page === "object" ? (page as Record<string, unknown>) : null;
}

function resultLinks(html: string): string[] {
  const found = [...html.matchAll(/href="(\/racing\/results\/\d{4}-\d{2}-\d{2}\/[^"#]+)"/gi)].map((row) => row[1]);
  return [...new Set(found)];
}

function linkForRace(links: string[], date: string, raceId: number | null): string | null {
  if (!raceId) return null;
  const hit = links.find((href) => href.includes(`/racing/results/${date}/`) && href.includes(`/${raceId}/`));
  return hit ? `${SPORTING_LIFE_ORIGIN}${hit}` : null;
}

function weightText(row: Record<string, unknown>): string | null {
  const pounds = int(row.weight);
  if (pounds && pounds > 0) return String(pounds);
  return text(row.weight_in_stone, 20);
}

function ratingOf(row: Record<string, unknown>): number | null {
  const bha = int(row.bha);
  if (bha && bha > 0) return bha;
  const official = int(row.or) ?? int(row.official_rating);
  return official && official > 0 ? official : null;
}

export function parseHorseProfile(html: string): ParsedHorseProfile | null {
  const props = pageProps(html);
  const profile = props?.profile;
  if (!profile || typeof profile !== "object") return null;
  const row = profile as Record<string, unknown>;
  const name = text(row.name, 120);
  const id = int((row.horse_reference as Record<string, unknown> | undefined)?.id) ?? int(row.horse_id);
  if (!name || !id) return null;
  const links = resultLinks(html);
  const previous = Array.isArray(row.previous_results) ? row.previous_results : [];
  const starts: ParsedCareerStart[] = [];
  for (const item of previous) {
    if (!item || typeof item !== "object") continue;
    const start = item as Record<string, unknown>;
    const raceDate = day(start.date);
    const trackName = text(start.course_name, 120);
    const trackNorm = normalizeTrackKey(trackName);
    const label = parseRaceLabel(text(start.race_name, 160));
    if (!raceDate || !trackNorm || !label.raceNumber) continue;
    const raceId = int(start.race_id);
    const chartUrl =
      linkForRace(links, raceDate, raceId) ??
      (trackName && raceId ? sportingLifeResultUrl(raceDate, trackName, raceId, text(start.race_name, 160)) : null);
    const position = int(start.position);
    starts.push({
      raceDate,
      trackName,
      trackNorm,
      raceNumber: label.raceNumber,
      raceType: label.raceType,
      distance: text(start.distance, 40),
      condition: text(start.going, 40),
      finishPosition: position && position > 0 ? position : null,
      fieldSize: int(start.runner_count),
      jockey: text(start.jockey_name, 120),
      trainer: text(start.trainer_name, 120),
      odds: text(start.odds, 20),
      weight: weightText(start),
      rating: ratingOf(start),
      beatenLengths: text(start.result_between_distance, 40),
      chartUrl,
      sourceUrl: chartUrl,
      raceId,
    });
  }
  const trainer = row.trainer && typeof row.trainer === "object" ? text((row.trainer as Record<string, unknown>).name, 120) : text(row.trainer, 120);
  const sire = row.sire && typeof row.sire === "object" ? text((row.sire as Record<string, unknown>).name, 120) : text(row.sire, 120);
  const dam = row.dam && typeof row.dam === "object" ? text((row.dam as Record<string, unknown>).name, 120) : text(row.dam, 120);
  const damSire = row.damsire && typeof row.damsire === "object" ? text((row.damsire as Record<string, unknown>).name, 120) : text(row.damsire, 120);
  const sexObj = row.sex && typeof row.sex === "object" ? (row.sex as Record<string, unknown>) : null;
  const stats = row.stats && typeof row.stats === "object" ? (row.stats as Record<string, unknown>) : null;
  const total = stats?.total && typeof stats.total === "object" ? (stats.total as Record<string, unknown>) : null;
  return {
    sourceHorseId: String(id),
    name,
    trainer,
    sire,
    dam,
    damSire,
    owner: text(row.owner, 160),
    foaled: day(row.foaled),
    age: int(row.age),
    color: text(row.colour, 20) ?? text(row.color, 20),
    sex: text(sexObj?.type, 20) ?? text(row.sex, 20),
    careerStarts: int(total?.runs),
    careerWins: int(total?.wins),
    careerSeconds: int(total?.seconds),
    careerThirds: int(total?.thirds),
    profileUrl: sportingLifeProfileUrl(id),
    starts,
  };
}

export function parseRaceResult(html: string, horseName: string): ResultEnrichment | null {
  const props = pageProps(html);
  const race = props?.race;
  if (!race || typeof race !== "object") return null;
  const summary = (race as Record<string, unknown>).race_summary;
  const rides = (race as Record<string, unknown>).rides;
  if (!summary || typeof summary !== "object" || !Array.isArray(rides)) return null;
  const raceSummary = summary as Record<string, unknown>;
  const surfaceObj = raceSummary.course_surface;
  const surface =
    surfaceObj && typeof surfaceObj === "object"
      ? text((surfaceObj as Record<string, unknown>).surface, 40)
      : text(raceSummary.course_surface, 40);
  let ride: Record<string, unknown> | null = null;
  for (const item of rides) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const horse = row.horse && typeof row.horse === "object" ? (row.horse as Record<string, unknown>) : null;
    if (horse && namesMatch(String(horse.name ?? ""), horseName)) {
      ride = row;
      break;
    }
  }
  const horse = ride?.horse && typeof ride.horse === "object" ? (ride.horse as Record<string, unknown>) : null;
  const horseId = int((horse?.horse_reference as Record<string, unknown> | undefined)?.id);
  const betting = ride?.betting && typeof ride.betting === "object" ? (ride.betting as Record<string, unknown>) : null;
  const jockey = ride?.jockey && typeof ride.jockey === "object" ? text((ride.jockey as Record<string, unknown>).name, 120) : null;
  const trainer = ride?.trainer && typeof ride.trainer === "object" ? text((ride.trainer as Record<string, unknown>).name, 120) : null;
  const finish = int(ride?.finish_position);
  const post = int(ride?.draw_number) ?? int(ride?.cloth_number);
  return {
    surface,
    condition: text(raceSummary.going, 40),
    winnerTime: text(raceSummary.winning_time, 40),
    fieldSize: int(raceSummary.ride_count),
    postPosition: post && post > 0 ? post : null,
    finishPosition: finish && finish > 0 ? finish : null,
    jockey,
    trainer,
    odds: text(betting?.current_odds, 20),
    rating: ratingOf(ride ?? {}),
    horseId: horseId ? String(horseId) : null,
  };
}

export type ProfileCandidate = {
  sourceHorseId: string;
  name: string;
  trainer: string | null;
  sire: string | null;
  dam: string | null;
  recentStarts?: CareerHintStart[];
};

/**
 * Pick one Sporting Life horse. A known sire or dam that disagrees rejects the
 * candidate. Two remaining candidates with the same score stay unmatched.
 */
export function disambiguateCandidates(candidates: ProfileCandidate[], hints: CareerLookupHints): ProfileCandidate | null {
  const named = candidates.filter((row) => namesMatch(row.name, hints.name));
  if (!named.length) return null;
  const scored = named
    .map((row) => {
      if (hints.sire && row.sire && !namesMatch(hints.sire, row.sire)) return { row, score: -1 };
      if (hints.dam && row.dam && !namesMatch(hints.dam, row.dam)) return { row, score: -1 };
      let score = 1;
      if (hints.sire && namesMatch(hints.sire, row.sire)) score += 4;
      if (hints.dam && namesMatch(hints.dam, row.dam)) score += 4;
      if (hints.trainer && namesMatch(hints.trainer, row.trainer)) score += 2;
      for (const hint of hints.recentStarts ?? []) {
        const track = normalizeTrackKey(hint.track);
        const match = (row.recentStarts ?? []).some(
          (start) => start.date === hint.date && (!track || normalizeTrackKey(start.track) === track),
        );
        if (match) score += 5;
      }
      return { row, score };
    })
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  if (scored.length === 1) return scored[0].row;
  if (scored[0].score === scored[1].score) return null;
  if (scored[0].score < 5 && (hints.sire || hints.dam || hints.trainer || (hints.recentStarts ?? []).length)) return null;
  return scored[0].row;
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) {
      if (schemaMissing(error)) warnOnce("horse-career-starts", "horse_career_starts is not on this database yet.");
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

async function fetchHtml(url: string): Promise<string | null> {
  const get = fetcher ?? fetch;
  try {
    const response = await get(url, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

function tracksMatch(left: string | null | undefined, right: string | null | undefined) {
  const a = normalizeTrackKey(left);
  const b = normalizeTrackKey(right);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

type DayRace = { date: string; track: string; raceNumber: number | null; raceName: string | null; raceId: number | null; url: string | null };

function racesFromDay(html: string, date: string, track: string | null): DayRace[] {
  const props = pageProps(html);
  const meetings = Array.isArray(props?.meetings) ? props!.meetings : [];
  const links = resultLinks(html);
  const out: DayRace[] = [];
  for (const meeting of meetings) {
    if (!meeting || typeof meeting !== "object") continue;
    const row = meeting as Record<string, unknown>;
    const summary = row.meeting_summary && typeof row.meeting_summary === "object" ? (row.meeting_summary as Record<string, unknown>) : {};
    const course = summary.course && typeof summary.course === "object" ? (summary.course as Record<string, unknown>) : {};
    const courseName = text(course.name, 120);
    if (track && !tracksMatch(courseName, track)) continue;
    const races = Array.isArray(row.races) ? row.races : [];
    for (const race of races) {
      if (!race || typeof race !== "object") continue;
      const item = race as Record<string, unknown>;
      const raceName = text(item.name, 160);
      const label = parseRaceLabel(raceName);
      const raceId = int((item.race_summary_reference as Record<string, unknown> | undefined)?.id);
      const raceDate = day(item.date) ?? date;
      const url =
        linkForRace(links, raceDate, raceId) ??
        (courseName && raceId ? sportingLifeResultUrl(raceDate, courseName, raceId, raceName) : null);
      out.push({
        date: raceDate,
        track: courseName ?? track ?? "",
        raceNumber: label.raceNumber,
        raceName,
        raceId,
        url,
      });
    }
  }
  return out;
}

async function horseIdFromRace(url: string, horseName: string): Promise<string | null> {
  const html = await fetchHtml(url);
  if (!html) return null;
  await yieldLoop();
  return parseRaceResult(html, horseName)?.horseId ?? null;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

async function lookupFromStarts(hints: CareerLookupHints): Promise<string | null> {
  const starts = (hints.recentStarts ?? []).filter((row) => day(row.date)).slice(0, 4);
  for (const start of starts) {
    // A future entry date has no result page for this horse.
    if (start.date > todayUtc()) continue;
    const dates = start.track
      ? [start.date, shiftDay(start.date, -1), shiftDay(start.date, 1)].filter((value): value is string => !!value && value <= todayUtc())
      : [start.date];
    for (const date of dates) {
      const dayHtml = await fetchHtml(`${SPORTING_LIFE_ORIGIN}/racing/results/${date}`);
      if (!dayHtml) continue;
      await yieldLoop();
      let races = racesFromDay(dayHtml, date, start.track);
      if (start.raceNumber && date === start.date) {
        const numbered = races.filter((race) => race.raceNumber === start.raceNumber);
        if (numbered.length) races = numbered;
      }
      const cap = start.track ? LOOKUP_RACE_CAP : LOOKUP_DAY_RACE_CAP;
      const batch = races.slice(0, cap);
      const deadline = Date.now() + (start.track ? 12_000 : LOOKUP_DAY_BUDGET_MS);
      for (const race of batch) {
        if (Date.now() >= deadline) break;
        const id = race.url ? await horseIdFromRace(race.url, hints.name) : null;
        if (id) return id;
      }
    }
  }
  return null;
}

function startCovered(starts: ParsedCareerStart[], date: string, track: string) {
  const trackKey = normalizeTrackKey(track);
  return starts.some((start) => {
    if (!tracksMatch(start.trackName, track) && normalizeTrackKey(start.trackName) !== trackKey) return false;
    return start.raceDate === date || start.raceDate === shiftDay(date, -1) || start.raceDate === shiftDay(date, 1);
  });
}

async function startFromResults(date: string, track: string, horseName: string, profile: ParsedHorseProfile, breed: string | null, horseKey: string) {
  const dayHtml = await fetchHtml(`${SPORTING_LIFE_ORIGIN}/racing/results/${date}`);
  if (!dayHtml) return null;
  await yieldLoop();
  const races = racesFromDay(dayHtml, date, track);
  for (const race of races.slice(0, 20)) {
    if (!race.url || !race.raceNumber) continue;
    const html = await fetchHtml(race.url);
    if (!html) continue;
    await yieldLoop();
    const extra = parseRaceResult(html, horseName);
    if (!extra?.horseId || extra.horseId !== profile.sourceHorseId) continue;
    const start: ParsedCareerStart = {
      raceDate: date,
      trackName: race.track || track,
      trackNorm: normalizeTrackKey(race.track || track),
      raceNumber: race.raceNumber,
      raceType: parseRaceLabel(race.raceName).raceType,
      distance: null,
      condition: extra.condition,
      finishPosition: extra.finishPosition,
      fieldSize: extra.fieldSize,
      jockey: extra.jockey,
      trainer: extra.trainer,
      odds: extra.odds,
      weight: null,
      rating: extra.rating,
      beatenLengths: null,
      chartUrl: race.url,
      sourceUrl: race.url,
      raceId: race.raceId,
    };
    return rowFromStart(horseKey, horseName, profile, start, breed);
  }
  return null;
}

async function fetchHrnCard(slug: string, date: string): Promise<string | null> {
  if (!/^[a-z0-9-]{2,80}$/.test(slug) || !DAY.test(date)) return null;
  const url = new URL(`/entries-results/${slug}/${date}`, "https://entries.horseracingnation.com");
  if (url.protocol !== "https:" || url.hostname !== "entries.horseracingnation.com") return null;
  if (url.pathname !== `/entries-results/${slug}/${date}` || url.search || url.hash) return null;
  if (process.env.NODE_ENV === "test" && !fetcher) return null;
  const get = fetcher ?? fetch;
  try {
    const response = await get(url.href, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

async function startFromHrn(
  date: string,
  track: string,
  horseName: string,
  profile: ParsedHorseProfile,
  breed: string | null,
  horseKey: string,
  hint: { finishPosition: number | null; fieldSize: number | null; jockey: string | null },
) {
  const slug = hrnSlug(track);
  if (!slug) return null;
  const html = await fetchHrnCard(slug, date);
  if (!html) return null;
  const races = parseHrnResults(html, date, slug, track);
  for (const race of races) {
    const runner = race.finishingOrder.find((row) => namesMatch(row.name, horseName));
    if (!runner || !race.raceNumber) continue;
    const start: ParsedCareerStart = {
      raceDate: date,
      trackName: race.trackName || track,
      trackNorm: normalizeTrackKey(race.trackName || track),
      raceNumber: race.raceNumber,
      raceType: race.raceClass,
      distance: race.distance,
      condition: race.trackCondition,
      finishPosition: runner.finish ?? hint.finishPosition,
      fieldSize: race.finishingOrder.length || hint.fieldSize,
      jockey: runner.jockey ?? hint.jockey,
      trainer: runner.trainer,
      odds: runner.odds,
      weight: runner.weight,
      rating: null,
      beatenLengths: runner.margin,
      chartUrl: race.chartUrl,
      sourceUrl: race.chartUrl,
      raceId: null,
    };
    const row = rowFromStart(horseKey, horseName, profile, start, breed);
    row.source = "hrn";
    row.surface = race.surface;
    return row;
  }
  return null;
}

async function fillOmittedStarts(horseKey: string, horseName: string, profile: ParsedHorseProfile, breed: string | null) {
  const horise = await loadHoriseStarts(horseName);
  if (!horise.length) return;
  const known = [...profile.starts];
  const extra: Row[] = [];
  for (const hint of horise.slice(0, 40)) {
    if (startCovered(known, hint.date, hint.track)) continue;
    const dates = [hint.date, shiftDay(hint.date, -1), shiftDay(hint.date, 1)].filter((value): value is string => !!value);
    let found: Row | null = null;
    for (const date of dates) {
      found = await startFromResults(date, hint.track, horseName, profile, breed, horseKey);
      if (found) break;
    }
    if (!found) {
      for (const date of dates) {
        found = await startFromHrn(date, hint.track, horseName, profile, breed, horseKey, hint);
        if (found) break;
      }
    }
    if (!found) continue;
    extra.push(found);
    known.push({
      raceDate: String(found.race_date),
      trackName: typeof found.track_name === "string" ? found.track_name : hint.track,
      trackNorm: String(found.track_norm),
      raceNumber: Number(found.race_number),
      raceType: null,
      distance: null,
      condition: null,
      finishPosition: null,
      fieldSize: null,
      jockey: null,
      trainer: null,
      odds: null,
      weight: null,
      rating: null,
      beatenLengths: null,
      chartUrl: null,
      sourceUrl: null,
      raceId: null,
    });
  }
  if (extra.length) await upsertStarts(extra);
}

async function loadProfile(horseId: string): Promise<ParsedHorseProfile | null> {
  const html = await fetchHtml(sportingLifeProfileUrl(horseId));
  if (!html) return null;
  await yieldLoop();
  return parseHorseProfile(html);
}

export async function lookupSportingLifeHorse(
  hints: CareerLookupHints,
  cachedId?: string | null,
  options?: { walkStarts?: boolean },
): Promise<ParsedHorseProfile | null> {
  const ids: string[] = [];
  if (cachedId) ids.push(cachedId);
  if (options?.walkStarts !== false) {
    const fromStarts = await lookupFromStarts(hints);
    if (fromStarts && !ids.includes(fromStarts)) ids.push(fromStarts);
    if (!ids.length) {
      const horise = await loadHoriseStarts(hints.name);
      const recent = horise
        .filter((row) => row.date <= todayUtc() || (shiftDay(row.date, -1) ?? "") <= todayUtc())
        .slice(0, 2)
        .map((row) => ({ date: row.date, track: row.track, raceNumber: null }));
      const fromHorise = recent.length ? await lookupFromStarts({ ...hints, recentStarts: recent }) : null;
      if (fromHorise) ids.push(fromHorise);
    }
  }
  const profiles: ParsedHorseProfile[] = [];
  for (const id of ids) {
    const profile = await loadProfile(id);
    if (profile) profiles.push(profile);
  }
  const picked = disambiguateCandidates(
    profiles.map((profile) => ({
      sourceHorseId: profile.sourceHorseId,
      name: profile.name,
      trainer: profile.trainer,
      sire: profile.sire,
      dam: profile.dam,
      recentStarts: profile.starts.map((start) => ({ date: start.raceDate, track: start.trackName, raceNumber: start.raceNumber })),
    })),
    hints,
  );
  if (!picked) return null;
  return profiles.find((profile) => profile.sourceHorseId === picked.sourceHorseId) ?? null;
}

function rowFromStart(horseKey: string, horseName: string, profile: ParsedHorseProfile, start: ParsedCareerStart, breed: string | null): Row {
  return {
    horse_key: horseKey,
    horse_name: horseName,
    source: "sporting_life",
    source_horse_id: profile.sourceHorseId,
    race_date: start.raceDate,
    track_name: start.trackName,
    track_norm: start.trackNorm,
    race_number: start.raceNumber,
    race_type: start.raceType,
    breed,
    distance: start.distance,
    surface: null,
    condition: start.condition,
    finish_position: start.finishPosition,
    field_size: start.fieldSize,
    jockey: start.jockey,
    trainer: start.trainer,
    odds: start.odds,
    weight: start.weight,
    post_position: null,
    rating: start.rating,
    winner_time: null,
    final_time: null,
    beaten_lengths: start.beatenLengths,
    chart_url: start.chartUrl,
    source_url: start.sourceUrl,
    fetched_at: new Date().toISOString(),
  };
}

async function saveSyncState(state: {
  horseKey: string;
  sourceHorseId: string | null;
  sourceProfileUrl: string | null;
  status: string;
  lastError?: string | null;
  synced?: boolean;
}) {
  await quiet(() =>
    supabase.from("horse_career_sync_state").upsert(
      {
        horse_key: state.horseKey,
        source: "sporting_life",
        source_horse_id: state.sourceHorseId,
        source_profile_url: state.sourceProfileUrl,
        last_synced_at: state.synced ? new Date().toISOString() : null,
        status: state.status,
        last_error: state.synced ? withMatcherVersion(state.lastError) : (state.lastError ?? null),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "horse_key" },
    ),
  );
}

async function upsertStarts(rows: Row[]) {
  if (!rows.length) return;
  await quiet(() => supabase.from("horse_career_starts").upsert(rows, { onConflict: "horse_key,race_date,track_norm,race_number" }));
}

async function careerTablesReady(): Promise<boolean> {
  try {
    const { error } = await supabase.from("horse_career_sync_state").select("horse_key").limit(1);
    if (error && schemaMissing(error)) {
      warnOnce("horse-career-starts", "horse_career_starts is not on this database yet.");
      return false;
    }
    return !error;
  } catch {
    return false;
  }
}

const START_COLUMNS =
  "horse_key,horse_name,source,source_horse_id,race_date,track_name,track_norm,race_number,race_type,breed,distance,surface,condition,finish_position,field_size,jockey,trainer,odds,weight,post_position,rating,winner_time,final_time,beaten_lengths,chart_url,source_url,fetched_at";
const START_COLUMNS_EXTRA = `${START_COLUMNS},speed_figure,purse_amount,claiming_price`;

async function cachedStarts(horseKey: string): Promise<Row[]> {
  const extra = await quiet<Row[]>(() =>
    supabase.from("horse_career_starts").select(START_COLUMNS_EXTRA).eq("horse_key", horseKey).limit(500),
  );
  if (extra) return extra;
  return (
    (await quiet<Row[]>(() =>
      supabase.from("horse_career_starts").select(START_COLUMNS).eq("horse_key", horseKey).limit(500),
    )) ?? []
  );
}

async function enrichStarts(horseName: string, rows: Row[]) {
  const pending = rows
    .filter((row) => text(row.source_url, 400) && (!text(row.surface, 40) || !text(row.winner_time, 40)))
    .sort((a, b) => String(b.race_date).localeCompare(String(a.race_date)))
    .slice(0, ENRICH_LIMIT);
  for (let i = 0; i < pending.length; i += ENRICH_PARALLEL) {
    const batch = pending.slice(i, i + ENRICH_PARALLEL);
    await Promise.all(
      batch.map(async (row) => {
        const url = text(row.source_url, 400);
        if (!url) return;
        const html = await fetchHtml(url);
        if (!html) return;
        await yieldLoop();
        const extra = parseRaceResult(html, horseName);
        if (!extra) return;
        const patch: Row = {
          surface: extra.surface ?? row.surface ?? null,
          condition: extra.condition ?? row.condition ?? null,
          winner_time: extra.winnerTime ?? row.winner_time ?? null,
          field_size: extra.fieldSize ?? row.field_size ?? null,
          post_position: extra.postPosition ?? row.post_position ?? null,
          finish_position: extra.finishPosition ?? row.finish_position ?? null,
          jockey: extra.jockey ?? row.jockey ?? null,
          trainer: extra.trainer ?? row.trainer ?? null,
          odds: extra.odds ?? row.odds ?? null,
          rating: extra.rating ?? row.rating ?? null,
          fetched_at: new Date().toISOString(),
        };
        if (extra.winnerTime && int(row.finish_position) === 1) patch.final_time = extra.winnerTime;
        await quiet(() =>
          supabase
            .from("horse_career_starts")
            .update(patch)
            .eq("horse_key", row.horse_key)
            .eq("race_date", row.race_date)
            .eq("track_norm", row.track_norm)
            .eq("race_number", row.race_number),
        );
      }),
    );
  }
}

export async function readCareerCache(horseKey: string): Promise<{ starts: CachedCareerStart[]; state: CareerSyncState | null }> {
  const [rows, stateRow] = await Promise.all([
    cachedStarts(horseKey),
    quiet<Row>(() =>
      supabase
        .from("horse_career_sync_state")
        .select("horse_key,source,source_horse_id,source_profile_url,last_synced_at,status,last_error")
        .eq("horse_key", horseKey)
        .maybeSingle(),
    ),
  ]);
  const starts = rows.flatMap((row) => {
    const raceDate = day(row.race_date);
    const raceNumber = int(row.race_number);
    const trackNorm = text(row.track_norm, 120);
    if (!raceDate || !raceNumber || !trackNorm) return [];
    return [
      {
        horseKey,
        horseName: text(row.horse_name, 120) ?? "",
        source: text(row.source, 40) ?? "sporting_life",
        sourceHorseId: text(row.source_horse_id, 40),
        raceDate,
        trackName: text(row.track_name, 120),
        trackNorm,
        raceNumber,
        raceType: text(row.race_type, 120),
        breed: text(row.breed, 40),
        distance: text(row.distance, 40),
        surface: text(row.surface, 40),
        condition: text(row.condition, 40),
        finishPosition: int(row.finish_position),
        fieldSize: int(row.field_size),
        jockey: text(row.jockey, 120),
        trainer: text(row.trainer, 120),
        odds: text(row.odds, 20),
        weight: text(row.weight, 20),
        postPosition: int(row.post_position),
        rating: int(row.rating) ?? int(row.speed_figure),
        speedFigure: int(row.speed_figure) ?? int(row.rating),
        winnerTime: text(row.winner_time, 40),
        finalTime: text(row.final_time, 40),
        beatenLengths: text(row.beaten_lengths, 40),
        purse: int(row.purse_amount),
        claimingPrice: int(row.claiming_price),
        chartUrl: text(row.chart_url, 400),
        sourceUrl: text(row.source_url, 400),
      } satisfies CachedCareerStart,
    ];
  });
  const state = stateRow
    ? {
        horseKey,
        source: text(stateRow.source, 40) ?? "sporting_life",
        sourceHorseId: text(stateRow.source_horse_id, 40),
        sourceProfileUrl: text(stateRow.source_profile_url, 400),
        lastSyncedAt: text(stateRow.last_synced_at, 40),
        status: text(stateRow.status, 20) ?? "pending",
        lastError: text(stateRow.last_error, 300),
      }
    : null;
  return { starts, state };
}

function isFresh(state: CareerSyncState | null, starts: CachedCareerStart[]) {
  if (!state?.lastSyncedAt) return false;
  if (state.status === "not_found" && matcherVersionFromError(state.lastError) < SPORTING_LIFE_MATCHER_VERSION) {
    return false;
  }
  const age = Date.now() - Date.parse(state.lastSyncedAt);
  if (!Number.isFinite(age)) return false;
  if (state.status === "ok" && starts.length) return age < FRESH_MS;
  if (state.status === "ok") return age < FRESH_MS;
  return age < FAIL_RETRY_MS;
}

async function runSync(horseKey: string, horseName: string, hints: CareerLookupHints, breed: string | null) {
  const cached = await readCareerCache(horseKey);
  await saveSyncState({
    horseKey,
    sourceHorseId: cached.state?.sourceHorseId ?? null,
    sourceProfileUrl: cached.state?.sourceProfileUrl ?? null,
    status: "pending",
  });
  try {
    const profile = await lookupSportingLifeHorse(hints, cached.state?.sourceHorseId);
    if (!profile) {
      await saveSyncState({
        horseKey,
        sourceHorseId: cached.state?.sourceHorseId ?? null,
        sourceProfileUrl: cached.state?.sourceProfileUrl ?? null,
        status: "not_found",
        lastError: "No Sporting Life profile matched this horse.",
        synced: true,
      });
      return;
    }
    const rows = profile.starts.map((start) => rowFromStart(horseKey, horseName, profile, start, breed));
    const existing = await cachedStarts(horseKey);
    const kept = new Map(existing.map((row) => [`${day(row.race_date)}|${row.track_norm}|${row.race_number}`, row]));
    for (const row of rows) {
      const prior = kept.get(`${row.race_date}|${row.track_norm}|${row.race_number}`);
      if (!prior) continue;
      row.surface = prior.surface ?? null;
      row.winner_time = prior.winner_time ?? null;
      row.final_time = prior.final_time ?? null;
      row.post_position = prior.post_position ?? null;
    }
    await upsertStarts(rows);
    await fillOmittedStarts(horseKey, horseName, profile, breed);
    await saveSyncState({
      horseKey,
      sourceHorseId: profile.sourceHorseId,
      sourceProfileUrl: profile.profileUrl,
      status: "ok",
      synced: true,
    });
    await enrichStarts(horseName, await cachedStarts(horseKey));
  } catch (error) {
    await saveSyncState({
      horseKey,
      sourceHorseId: cached.state?.sourceHorseId ?? null,
      sourceProfileUrl: cached.state?.sourceProfileUrl ?? null,
      status: "failed",
      lastError: error instanceof Error ? error.message.slice(0, 300) : "Sporting Life sync failed.",
      synced: true,
    });
  }
}

function startSync(horseKey: string, horseName: string, hints: CareerLookupHints, breed: string | null) {
  const running = inflight.get(horseKey);
  if (running) return running;
  markRefresh(horseKey);
  const work = runSync(horseKey, horseName, hints, breed).finally(() => {
    if (inflight.get(horseKey) === work) inflight.delete(horseKey);
    const split = horseKey.indexOf("|");
    if (split > 0) dropFreshPrefix(`horse-history:${horseKey.slice(0, split)}:${horseKey.slice(split + 1)}`);
  });
  inflight.set(horseKey, work);
  const timer = setTimeout(() => {
    if (inflight.get(horseKey) === work) inflight.delete(horseKey);
  }, refreshTimeoutMs());
  timer.unref?.();
  return work;
}

function startEnrich(horseKey: string, horseName: string) {
  const running = enrichInflight.get(horseKey);
  if (running) return running;
  const last = enrichAttempted.get(horseKey) ?? 0;
  if (Date.now() - last < ENRICH_COOLDOWN_MS) return Promise.resolve();
  markRefresh(horseKey);
  const work = cachedStarts(horseKey)
    .then((rows) => enrichStarts(horseName, rows))
    .finally(() => {
      enrichAttempted.set(horseKey, Date.now());
      if (enrichInflight.get(horseKey) === work) enrichInflight.delete(horseKey);
    });
  enrichInflight.set(horseKey, work);
  const timer = setTimeout(() => {
    if (enrichInflight.get(horseKey) === work) enrichInflight.delete(horseKey);
  }, refreshTimeoutMs());
  timer.unref?.();
  return work;
}

export async function ensureCareerHistory(input: {
  horseKey: string;
  horseName: string;
  hints: CareerLookupHints;
  breed?: string | null;
  waitMs?: number;
}): Promise<{ starts: CachedCareerStart[]; refreshing: boolean }> {
  if (!(await careerTablesReady())) return { starts: [], refreshing: false };
  const cache = await readCareerCache(input.horseKey);
  if (!liveEnabled()) return { starts: cache.starts, refreshing: false };
  const fresh = isFresh(cache.state, cache.starts);
  if (fresh) {
    if (cache.starts.length) {
      const needsEnrich = cache.starts.some((row) => row.sourceUrl && (!row.surface || !row.winnerTime));
      if (needsEnrich) startEnrich(input.horseKey, input.horseName);
      return { starts: cache.starts, refreshing: careerRefreshing(input.horseKey) };
    }
    return { starts: cache.starts, refreshing: false };
  }
  const work = startSync(input.horseKey, input.horseName, input.hints, input.breed ?? null);
  if (!cache.starts.length) {
    const waitMs = input.waitMs ?? FIRST_WAIT_MS;
    if (waitMs > 0) await Promise.race([work, new Promise((resolve) => setTimeout(resolve, waitMs))]);
    const next = await readCareerCache(input.horseKey);
    return { starts: next.starts, refreshing: careerRefreshing(input.horseKey) };
  }
  return { starts: cache.starts, refreshing: careerRefreshing(input.horseKey) };
}

export function careerSyncInflight(horseKey: string) {
  return inflight.has(horseKey);
}
