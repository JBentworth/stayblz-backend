/**
 * Gemini Google Search fallback for a horse's public career starts.
 * Used only when Sporting Life has no verified career list, and only after a
 * signed-in member asks for the live lookup. Page views never call Gemini.
 * A row is stored only when the date, track, and finish are plausible and the
 * search actually grounded a public page. A race number is copied when a page
 * published one. Nothing is invented.
 *
 * Uses the same key and model as horse web search: GEMINI_API_KEY, then
 * GEMINI_HORSE_SEARCH_MODEL, else GEMINI_MODEL, else gemini-3.8-flash.
 * A 404 on that default tries gemini-3.5-flash-lite once. Tests stay offline
 * unless a fetch stub is installed.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import {
  horseWebComplimentary,
  horseWebLiveDecision,
  horseWebPriceCents,
  horseWebReturnTo,
  recordHorseWebLookupCharge,
  type HorseWebActor,
  type HorseWebBillingMeta,
} from "./horseWebBilling";
import {
  estimateLookupUsd,
  type DamGeminiUsage,
} from "./claimGameDamGemini";
import {
  normalizeTrackKey,
  readCareerCache,
  type CachedCareerStart,
  type CareerLookupHints,
} from "./sportingLifeHistory";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 40_000;
const COOLDOWN_MS = 10 * 24 * 60 * 60_000;
const NOT_FOUND_COOLDOWN_MS = 12 * 60 * 60_000;
const DEFAULT_USER_DAILY_CAP = 10;
const DEFAULT_GEMINI_DAILY_CAP = 200;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE = "gemini_web";
/** Bump when parsing or the prompt changes so cached `not_found` misses retry once. */
export const CAREER_GEMINI_PARSER_VERSION = 2;
/** Stored on `source_horse_id` when a public page did not publish a race number. */
export const UNPUBLISHED_GEMINI_RACE = "norace";
const PARSER_ERROR = /^parser:(\d+):(?:\s*(.*))?$/;
const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
  september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

export type CareerGeminiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type GeminiCareerStart = {
  raceDate: string;
  trackName: string;
  trackNorm: string;
  raceNumber: number | null;
  raceType: string | null;
  distance: string | null;
  surface: string | null;
  finishPosition: number;
  fieldSize: number | null;
  finalTime: string | null;
  speedFigure: number | null;
  jockey: string | null;
  trainer: string | null;
  purse: number | null;
  claimingPrice: number | null;
  chartUrl: string | null;
};

export type GeminiCareerState = {
  horseKey: string;
  horseName: string;
  lastSyncedAt: string | null;
  lastRaceDate: string | null;
  status: string;
  lastError: string | null;
  parserVersion: number;
};

export type CareerBackfillResult = {
  starts: CachedCareerStart[];
  geminiCalled: boolean;
  cached: boolean;
  skippedReason: "sporting_life" | "fresh_cache" | "user_daily_cap" | "provider_daily_cap" | "unavailable" | null;
  billing: HorseWebBillingMeta;
};

type Row = Record<string, unknown>;
type DayCount = { day: string; count: number };

let fetcher: CareerGeminiFetch | null = null;
const inflight = new Map<string, Promise<CareerBackfillResult>>();
const spend = {
  gemini: { day: "", count: 0 } as DayCount,
  users: new Map<string, DayCount>(),
};

export function setCareerGeminiFetch(fn: CareerGeminiFetch | null) {
  fetcher = fn;
  inflight.clear();
}

export function resetCareerGeminiSpendForTests() {
  if (process.env.NODE_ENV !== "test") return;
  spend.gemini = { day: "", count: 0 };
  spend.users.clear();
  inflight.clear();
}

function geminiKey() {
  const key = (process.env.GEMINI_API_KEY ?? "").trim();
  return key || null;
}

function explicitGeminiModel() {
  const chosen = (process.env.GEMINI_HORSE_SEARCH_MODEL || process.env.GEMINI_MODEL || "").trim();
  return chosen || null;
}

function geminiModel() {
  return explicitGeminiModel() || DEFAULT_GEMINI_MODEL;
}

function timeoutMs() {
  const raw = Number(process.env.CAREER_WEB_GEMINI_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 120_000 ? raw : DEFAULT_TIMEOUT_MS;
}

function envCount(name: string, fallback: number) {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function utcDay(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function roll(counter: DayCount, now = Date.now()) {
  const day = utcDay(now);
  if (counter.day !== day) {
    counter.day = day;
    counter.count = 0;
  }
  return counter;
}

function takeProvider() {
  const limit = envCount("CAREER_WEB_GEMINI_DAILY_CAP", DEFAULT_GEMINI_DAILY_CAP);
  if (limit <= 0) return false;
  const counter = roll(spend.gemini);
  if (counter.count >= limit) return false;
  counter.count += 1;
  return true;
}

function takeUserSlot(userId: string) {
  const limit = envCount("CAREER_WEB_USER_DAILY_CAP", DEFAULT_USER_DAILY_CAP);
  if (limit <= 0) return false;
  const existing = spend.users.get(userId);
  const counter = roll(existing ?? { day: "", count: 0 });
  if (counter.count >= limit) {
    spend.users.set(userId, counter);
    return false;
  }
  counter.count += 1;
  spend.users.set(userId, counter);
  return true;
}

/** Compare horse names without country/state suffixes, apostrophes, or punctuation. */
function foldHorseName(value: string) {
  return value
    .replace(/\s*\([A-Za-z]{2,3}\)\s*$/g, "")
    .trim()
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "");
}

function parserVersionFrom(lastError: string | null | undefined, lookupMeta: unknown) {
  if (lookupMeta && typeof lookupMeta === "object") {
    const version = Number((lookupMeta as { parserVersion?: unknown }).parserVersion);
    if (Number.isInteger(version) && version > 0) return version;
  }
  const match = String(lastError ?? "").match(PARSER_ERROR);
  return match ? Number(match[1]) : 1;
}

function withParserVersion(message: string | null | undefined) {
  const detail = text(message, 280);
  return detail ? `parser:${CAREER_GEMINI_PARSER_VERSION}: ${detail}` : `parser:${CAREER_GEMINI_PARSER_VERSION}`;
}

function text(value: unknown, max = 120): string | null {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function isoDay(raw: string): string | null {
  if (!DAY.test(raw)) return null;
  const parsed = Date.parse(`${raw}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return null;
  const year = Number(raw.slice(0, 4));
  if (year < 1980 || year > 2100) return null;
  const tomorrow = new Date(Date.now() + 36 * 60 * 60_000).toISOString().slice(0, 10);
  if (raw > tomorrow) return null;
  const check = new Date(parsed);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== Number(raw.slice(5, 7)) || check.getUTCDate() !== Number(raw.slice(8, 10))) {
    return null;
  }
  return raw;
}

function expandYear(raw: string): number | null {
  if (/^\d{4}$/.test(raw)) return Number(raw);
  if (/^\d{2}$/.test(raw)) {
    const n = Number(raw);
    return n >= 80 ? 1900 + n : 2000 + n;
  }
  return null;
}

function ymd(year: number, month: number, dayNum: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(dayNum)) return null;
  return isoDay(`${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`);
}

function day(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const iso = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return isoDay(iso[1]);
  const dmyName = raw.match(/^(\d{1,2})[\s\-]*([A-Za-z]{3,9})\.?[\s\-,]*(\d{2}|\d{4})$/);
  if (dmyName) {
    const month = MONTHS[dmyName[2].toLowerCase()];
    const year = expandYear(dmyName[3]);
    if (month && year) return ymd(year, month, Number(dmyName[1]));
  }
  const mdyName = raw.match(/^([A-Za-z]{3,9})\.?[\s\-]*(\d{1,2})(?:st|nd|rd|th)?[\s\-,]*(\d{2}|\d{4})$/);
  if (mdyName) {
    const month = MONTHS[mdyName[1].toLowerCase()];
    const year = expandYear(mdyName[3]);
    if (month && year) return ymd(year, month, Number(mdyName[2]));
  }
  const numeric = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2}|\d{4})$/);
  if (numeric) {
    const first = Number(numeric[1]);
    const second = Number(numeric[2]);
    const year = expandYear(numeric[3]);
    if (!year) return null;
    if (first > 12 && second <= 12) return ymd(year, second, first);
    return ymd(year, first, second);
  }
  return isoDay(raw.slice(0, 10));
}

function int(value: unknown, min: number, max: number): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^-?\d+$/.test(value.trim()) ? Number(value) : null;
  return n != null && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function money(value: unknown): number | null {
  if (typeof value === "string") {
    const digits = value.replace(/[^0-9.]/g, "");
    const n = Number(digits);
    return Number.isFinite(n) && n > 0 && n <= 100_000_000 ? Math.round(n) : null;
  }
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 && n <= 100_000_000 ? Math.round(n) : null;
}

function httpsUrl(value: unknown) {
  const url = text(value, 400);
  return url && /^https:\/\//i.test(url) ? url : null;
}

function finishAndField(finishValue: unknown, fieldValue: unknown): { finish: number | null; field: number | null } {
  let field = int(fieldValue, 1, 40);
  if (typeof finishValue === "string") {
    const raw = finishValue.trim();
    if (/^(won|win|w)$/i.test(raw)) return { finish: 1, field };
    const placed = raw.match(/^(\d{1,2})(?:st|nd|rd|th)?\s*(?:\/|\s+of\s+)\s*(\d{1,2})$/i);
    if (placed) {
      const finish = int(Number(placed[1]), 1, 40);
      const size = int(Number(placed[2]), 1, 40);
      return { finish, field: field ?? size };
    }
    const ordinal = raw.match(/^(\d{1,2})(?:st|nd|rd|th)?$/i);
    if (ordinal) return { finish: int(Number(ordinal[1]), 1, 40), field };
  }
  return { finish: int(finishValue, 1, 40), field };
}

function raceNumberOf(value: unknown): number | null {
  const direct = int(value, 1, 30);
  if (direct) return direct;
  const raw = text(value, 40);
  if (!raw) return null;
  const match = raw.match(/^(?:race\s*)?#?\s*(\d{1,2})$/i) ?? raw.match(/\brace\s*#?\s*(\d{1,2})\b/i);
  return match ? int(Number(match[1]), 1, 30) : null;
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) {
      if (schemaMissing(error)) warnOnce("horse-career-gemini", "horse_career_gemini_state is not on this database yet.");
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export async function geminiCareerTablesReady(): Promise<boolean> {
  try {
    const { error } = await supabase.from("horse_career_gemini_state").select("horse_key").limit(1);
    if (error && schemaMissing(error)) {
      warnOnce("horse-career-gemini", "horse_career_gemini_state is not on this database yet.");
      return false;
    }
    return !error;
  } catch {
    return false;
  }
}

export async function readGeminiCareerState(horseKey: string): Promise<GeminiCareerState | null> {
  const row = await quiet<Row>(() =>
    supabase
      .from("horse_career_gemini_state")
      .select("horse_key,horse_name,last_synced_at,last_race_date,status,last_error,lookup_meta")
      .eq("horse_key", horseKey)
      .maybeSingle(),
  );
  if (!row) return null;
  const lastError = text(row.last_error, 300);
  return {
    horseKey,
    horseName: text(row.horse_name, 120) ?? "",
    lastSyncedAt: text(row.last_synced_at, 40),
    lastRaceDate: day(row.last_race_date),
    status: text(row.status, 20) ?? "pending",
    lastError,
    parserVersion: parserVersionFrom(lastError, row.lookup_meta),
  };
}

export function sportingLifeCovered(starts: CachedCareerStart[], sportingStatus: string | null | undefined) {
  if (starts.some((row) => row.source === "sporting_life")) return true;
  return sportingStatus === "ok" && starts.some((row) => row.source === "sporting_life");
}

export function geminiCacheFresh(state: GeminiCareerState | null, newestKnownDate: string | null) {
  if (!state?.lastSyncedAt) return false;
  if (state.status !== "ok" && state.status !== "not_found") return false;
  if (state.status === "not_found" && (state.parserVersion ?? 1) < CAREER_GEMINI_PARSER_VERSION) return false;
  const age = Date.now() - Date.parse(state.lastSyncedAt);
  const cooldown = state.status === "not_found" ? NOT_FOUND_COOLDOWN_MS : COOLDOWN_MS;
  if (!Number.isFinite(age) || age >= cooldown) return false;
  if (newestKnownDate && (!state.lastRaceDate || newestKnownDate > state.lastRaceDate)) return false;
  return true;
}

export function canBackfillCareerWithWeb(input: {
  sportingStarts: number;
  sportingStatus: string | null;
  sportingRefreshing: boolean;
  geminiState: GeminiCareerState | null;
  newestKnownDate: string | null;
  tablesReady: boolean;
}) {
  if (!input.tablesReady) return false;
  if (input.sportingRefreshing) return false;
  if (input.sportingStarts > 0) return false;
  if (geminiCacheFresh(input.geminiState, input.newestKnownDate)) return false;
  return true;
}

function repairJsonText(raw: string) {
  return raw
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/,\s*([}\]])/g, "$1");
}

function asCareerBody(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) return { starts: value };
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const nested = ["result", "data", "history", "career"]
    .map((key) => record[key])
    .find((item) => item && typeof item === "object");
  if (nested && !Array.isArray(record.starts) && !Array.isArray(record.raceHistory)) {
    return asCareerBody(nested) ?? record;
  }
  return record;
}

function careerJsonScore(value: Record<string, unknown>) {
  const rows = Array.isArray(value.starts) ? value.starts : Array.isArray(value.raceHistory) ? value.raceHistory : [];
  return rows.length * 10 + (value.horseName || value.name || value.horse ? 1 : 0);
}

function parseJson(raw: string) {
  const trimmed = repairJsonText(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim());
  const found: Record<string, unknown>[] = [];
  const tryParse = (textValue: string) => {
    try {
      return asCareerBody(JSON.parse(repairJsonText(textValue)));
    } catch {
      return null;
    }
  };
  const whole = tryParse(trimmed);
  if (whole) found.push(whole);
  for (let start = 0; start < trimmed.length; start += 1) {
    const opener = trimmed[start];
    if (opener !== "{" && opener !== "[") continue;
    const closer = opener === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let index = start; index < trimmed.length; index += 1) {
      const ch = trimmed[index];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === opener) depth += 1;
      else if (ch === closer) {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParse(trimmed.slice(start, index + 1));
          if (parsed) found.push(parsed);
          break;
        }
      }
    }
  }
  if (!found.length) return null;
  return found.sort((left, right) => careerJsonScore(right) - careerJsonScore(left))[0] ?? null;
}

function namesMatch(left: string | null | undefined, right: string | null | undefined) {
  if (!left || !right) return false;
  const a = foldHorseName(left);
  const b = foldHorseName(right);
  return !!a && !!b && a === b;
}

export function parseGeminiCareerStarts(raw: unknown, horseName: string, groundedUrls: string[]): GeminiCareerStart[] {
  const body = typeof raw === "string" ? parseJson(raw) : asCareerBody(raw);
  if (!body || typeof body !== "object") return [];
  const record = body as Record<string, unknown>;
  const named = text(record.horseName ?? record.name ?? record.horse, 120);
  if (named && !namesMatch(named, horseName)) return [];
  const rows = Array.isArray(record.starts)
    ? record.starts
    : Array.isArray(record.raceHistory)
      ? record.raceHistory
      : Array.isArray(record.races)
        ? record.races
        : [];
  const grounded = groundedUrls.filter((url) => /^https:\/\//i.test(url));
  if (!grounded.length) return [];
  const out: GeminiCareerStart[] = [];
  const seen = new Set<string>();
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const raceDate = day(row.date ?? row.raceDate ?? row.race_date);
    const trackName = text(row.track ?? row.trackName ?? row.track_name ?? row.course, 120);
    const raceNumber = raceNumberOf(row.raceNumber ?? row.race_number ?? row.raceNo ?? row.race_no) ?? raceNumberOf(row.race);
    const placed = finishAndField(
      row.finishPosition ?? row.finish ?? row.finish_position ?? row.position ?? row.place,
      row.fieldSize ?? row.field_size ?? row.runners ?? row.field,
    );
    const finishPosition = placed.finish;
    if (!raceDate || !trackName || trackName.length < 2 || !finishPosition) continue;
    const fieldSize = placed.field;
    if (fieldSize != null && finishPosition > fieldSize) continue;
    const chartUrl = httpsUrl(row.chartUrl ?? row.chart_url ?? row.sourceUrl ?? row.source_url);
    const trackNorm = normalizeTrackKey(trackName);
    if (!trackNorm) continue;
    const key = `${raceDate}|${trackNorm}|${raceNumber ?? ""}|${finishPosition}|${text(row.distance, 40) ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const raceClass = text(row.raceClass ?? row.raceType ?? row.race_class ?? row.race_type, 120)
      ?? (typeof row.race === "string" && !raceNumberOf(row.race) ? text(row.race, 120) : null);
    out.push({
      raceDate,
      trackName,
      trackNorm,
      raceNumber,
      raceType: raceClass,
      distance: text(row.distance, 40),
      surface: text(row.surface, 40),
      finishPosition,
      fieldSize,
      finalTime: text(row.finalTime ?? row.final_time ?? row.time, 40),
      speedFigure: int(row.speedFigure ?? row.speed_figure ?? row.rating, 0, 200),
      jockey: text(row.jockey, 120),
      trainer: text(row.trainer, 120),
      purse: money(row.purse ?? row.purse_amount),
      claimingPrice: money(row.claimingPrice ?? row.claiming_price),
      chartUrl,
    });
    if (out.length >= 200) break;
  }
  return out;
}

export function publishedCareerRaceNumber(start: { source: string; sourceHorseId: string | null; raceNumber: number }) {
  if (start.source === SOURCE && start.sourceHorseId === UNPUBLISHED_GEMINI_RACE) return null;
  return start.raceNumber;
}

function groundingLinks(body: Record<string, unknown>) {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = candidates[0];
  if (!first || typeof first !== "object") return [] as string[];
  const meta = (first as { groundingMetadata?: unknown }).groundingMetadata;
  if (!meta || typeof meta !== "object") return [] as string[];
  const chunks = (meta as { groundingChunks?: unknown }).groundingChunks;
  if (!Array.isArray(chunks)) return [] as string[];
  const urls: string[] = [];
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue;
    const record = chunk as Record<string, unknown>;
    const web = record.web && typeof record.web === "object" ? (record.web as Record<string, unknown>) : record;
    const retrieved = record.retrievedContext && typeof record.retrievedContext === "object"
      ? (record.retrievedContext as Record<string, unknown>)
      : null;
    const url = httpsUrl(web.uri ?? web.url ?? retrieved?.uri ?? retrieved?.url ?? record.uri ?? record.url);
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

function groundingQueryCount(body: Record<string, unknown>) {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = candidates[0];
  if (!first || typeof first !== "object") return 0;
  const meta = (first as { groundingMetadata?: unknown }).groundingMetadata;
  if (!meta || typeof meta !== "object") return 0;
  const queries = (meta as { webSearchQueries?: unknown }).webSearchQueries;
  if (Array.isArray(queries) && queries.length) return queries.length;
  const chunks = (meta as { groundingChunks?: unknown }).groundingChunks;
  return Array.isArray(chunks) && chunks.length ? 1 : 0;
}

function geminiTexts(body: Record<string, unknown>) {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = candidates[0];
  if (!first || typeof first !== "object") return [] as string[];
  const content = (first as { content?: unknown }).content;
  if (!content || typeof content !== "object") return [] as string[];
  const parts = (content as { parts?: unknown }).parts;
  if (!Array.isArray(parts)) return [] as string[];
  const texts: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if ((part as { thought?: unknown }).thought === true) continue;
    if (typeof (part as { text?: unknown }).text === "string") {
      const piece = (part as { text: string }).text.trim();
      if (piece) texts.push(piece);
    }
  }
  return texts;
}

function promptFor(hints: CareerLookupHints, breed: string | null) {
  const recent = (hints.recentStarts ?? [])
    .slice(0, 6)
    .map((start) => [start.date, start.track, start.raceNumber != null ? `Race ${start.raceNumber}` : null].filter(Boolean).join(" "))
    .filter(Boolean);
  return [
    `Find the public career race starts for the racehorse named ${hints.name}.`,
    breed ? `Breed: ${breed}.` : "",
    hints.sire ? `Sire: ${hints.sire}.` : "",
    hints.dam ? `Dam: ${hints.dam}.` : "",
    hints.trainer ? `Trainer: ${hints.trainer}.` : "",
    recent.length ? `Known recent starts: ${recent.join("; ")}.` : "",
    "Use Google Search. Prefer Equibase public pages, AQHA, official track charts, Racing Post, Sporting Life, PedigreeQuery, and race results.",
    "Use public pages only. Do not bypass a login, captcha, or robots restriction.",
    "Return JSON only with keys: horseName, starts.",
    "starts is [{ date, track, raceNumber, distance, surface, raceClass, finishPosition, fieldSize, finalTime, speedFigure, jockey, trainer, purse, claimingPrice, chartUrl }].",
    "Copy every verified career start you found, including older races. A public summary may publish date, track, finish, and field size without a race number.",
    "date should be YYYY-MM-DD when you can convert a published date such as 18Dec26 or Dec 18, 2026. Keep the published track name.",
    "finishPosition is the placing. If the page printed 3/12, use finishPosition 3 and fieldSize 12.",
    "Include raceNumber only when a public page published that race number. Leave raceNumber null when it was not published.",
    "Copy a start only when a public page you actually found published that date, track, and finish.",
    "horseName is the horse's name. A trailing country or state suffix such as (KY) or (USA) may be omitted.",
    "Leave every unknown field null. If you cannot verify this horse or any start, return horseName and an empty starts array.",
    "Do not invent a race, a finish, a race number, a speed figure, a purse, or a URL.",
  ]
    .filter(Boolean)
    .join(" ");
}

function emptyUsage(model: string, status: number | null): DamGeminiUsage {
  return { inputTokens: 0, outputTokens: 0, groundingQueries: 0, estimatedUsd: 0, model, httpStatus: status };
}

async function callGemini(model: string, prompt: string, key: string, signal: AbortSignal) {
  const endpoint = `${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const send = fetcher ?? fetch;
  return send(endpoint, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
      "User-Agent": "StayblzAI/1.0",
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      tools: [{ google_search: {} }],
      generationConfig: {
        thinkingConfig: { thinkingLevel: "LOW" },
        maxOutputTokens: 8192,
      },
    }),
  });
}

export async function lookupCareerWithGemini(hints: CareerLookupHints, breed: string | null): Promise<{
  starts: GeminiCareerStart[];
  usage: DamGeminiUsage;
  grounded: string[];
  transient: boolean;
  reason: string | null;
}> {
  const model = geminiModel();
  if (process.env.NODE_ENV === "test" && !fetcher) {
    return { starts: [], usage: emptyUsage(model, null), grounded: [], transient: true, reason: "Tests do not call live Gemini." };
  }
  const key = geminiKey();
  if (!key) {
    return { starts: [], usage: emptyUsage(model, null), grounded: [], transient: true, reason: "GEMINI_API_KEY is not set." };
  }

  const run = async (chosen: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs());
    try {
      const response = await callGemini(chosen, promptFor(hints, breed), key, controller.signal);
      if (!response.ok) return { status: response.status, body: null as Record<string, unknown> | null, model: chosen };
      const body = (await response.json()) as Record<string, unknown>;
      return { status: response.status, body, model: chosen };
    } catch (error) {
      const aborted = !!error && typeof error === "object" && (error as { name?: string }).name === "AbortError";
      return { status: aborted ? 408 : null, body: null, model: chosen };
    } finally {
      clearTimeout(timer);
    }
  };

  let answer = await run(model);
  if (answer.status === 404 && !explicitGeminiModel() && model !== GEMINI_NOT_FOUND_FALLBACK) {
    answer = await run(GEMINI_NOT_FOUND_FALLBACK);
  }
  if (!answer.body) {
    return {
      starts: [],
      usage: emptyUsage(answer.model, answer.status),
      grounded: [],
      transient: true,
      reason: answer.status == null ? "Gemini request failed." : `Gemini returned HTTP ${answer.status}.`,
    };
  }

  const usageMeta = answer.body.usageMetadata && typeof answer.body.usageMetadata === "object"
    ? (answer.body.usageMetadata as Record<string, unknown>)
    : {};
  const inputTokens = Number(usageMeta.promptTokenCount ?? 0) || 0;
  const outputTokens = (Number(usageMeta.candidatesTokenCount ?? 0) || 0) + (Number(usageMeta.thoughtsTokenCount ?? 0) || 0);
  const groundingQueries = groundingQueryCount(answer.body);
  const usage: DamGeminiUsage = {
    inputTokens,
    outputTokens,
    groundingQueries,
    estimatedUsd: estimateLookupUsd({ inputTokens, outputTokens, groundingQueries }),
    model: answer.model,
    httpStatus: answer.status,
  };
  const grounded = groundingLinks(answer.body);
  const raw = geminiTexts(answer.body).join("\n");
  if (!grounded.length) {
    return {
      starts: [],
      usage,
      grounded,
      transient: true,
      reason: "Gemini search was not grounded.",
    };
  }
  const starts = parseGeminiCareerStarts(raw, hints.name, grounded);
  return { starts, usage, grounded, transient: false, reason: starts.length ? null : "No verified career starts were found." };
}

async function saveGeminiState(input: {
  horseKey: string;
  horseName: string;
  status: string;
  lastRaceDate: string | null;
  lastError?: string | null;
  lookupMeta?: Record<string, unknown> | null;
  synced?: boolean;
}) {
  await quiet(() =>
    supabase.from("horse_career_gemini_state").upsert(
      {
        horse_key: input.horseKey,
        horse_name: input.horseName,
        last_synced_at: input.synced ? new Date().toISOString() : null,
        last_race_date: input.lastRaceDate,
        status: input.status,
        last_error: input.synced ? withParserVersion(input.lastError) : (input.lastError ?? null),
        lookup_meta: input.lookupMeta ?? null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "horse_key" },
    ),
  );
}

async function persistGeminiStarts(horseKey: string, horseName: string, breed: string | null, starts: GeminiCareerStart[], sourceUrl: string | null) {
  if (!starts.length) return;
  const existing = await readCareerCache(horseKey);
  const sporting = existing.starts.filter((row) => row.source === "sporting_life");
  const kept = new Set(sporting.map((row) => `${row.raceDate}|${row.trackNorm}|${row.raceNumber}`));
  const sportingDays = new Set(sporting.map((row) => `${row.raceDate}|${row.trackNorm}`));
  const used = new Map<string, Set<number>>();
  for (const row of existing.starts) {
    const dayKey = `${row.raceDate}|${row.trackNorm}`;
    const set = used.get(dayKey) ?? new Set<number>();
    set.add(row.raceNumber);
    used.set(dayKey, set);
  }
  const assigned: Array<GeminiCareerStart & { storedRaceNumber: number; unpublished: boolean }> = [];
  for (const start of starts) {
    const dayKey = `${start.raceDate}|${start.trackNorm}`;
    if (start.raceNumber && kept.has(`${start.raceDate}|${start.trackNorm}|${start.raceNumber}`)) continue;
    if (!start.raceNumber && sportingDays.has(dayKey)) continue;
    const taken = used.get(dayKey) ?? new Set<number>();
    let storedRaceNumber = start.raceNumber;
    let unpublished = false;
    if (!storedRaceNumber) {
      storedRaceNumber = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]
        .find((n) => !taken.has(n)) ?? null;
      unpublished = true;
    }
    if (!storedRaceNumber) continue;
    taken.add(storedRaceNumber);
    used.set(dayKey, taken);
    assigned.push({ ...start, storedRaceNumber, unpublished });
  }
  const rows = assigned
    .map((start) => ({
      horse_key: horseKey,
      horse_name: horseName,
      source: SOURCE,
      source_horse_id: start.unpublished ? UNPUBLISHED_GEMINI_RACE : null,
      race_date: start.raceDate,
      track_name: start.trackName,
      track_norm: start.trackNorm,
      race_number: start.storedRaceNumber,
      race_type: start.raceType,
      breed,
      distance: start.distance,
      surface: start.surface,
      condition: null,
      finish_position: start.finishPosition,
      field_size: start.fieldSize,
      jockey: start.jockey,
      trainer: start.trainer,
      odds: null,
      weight: null,
      post_position: null,
      rating: start.speedFigure,
      speed_figure: start.speedFigure,
      winner_time: null,
      final_time: start.finalTime,
      beaten_lengths: null,
      purse_amount: start.purse,
      claiming_price: start.claimingPrice,
      chart_url: start.chartUrl,
      source_url: start.chartUrl ?? sourceUrl,
      fetched_at: new Date().toISOString(),
    }));
  if (!rows.length) return;
  const saved = await supabase.from("horse_career_starts").upsert(rows, { onConflict: "horse_key,race_date,track_norm,race_number" });
  if (saved.error && schemaMissing(saved.error)) {
    const fallback = rows.map(({ speed_figure: _speed, purse_amount: _purse, claiming_price: _claim, ...row }) => row);
    await supabase.from("horse_career_starts").upsert(fallback, { onConflict: "horse_key,race_date,track_norm,race_number" });
  }
}

async function recordLookup(input: {
  userId: string;
  stableId: string | null;
  horseKey: string;
  horseName: string;
  billedCents: number;
  usage: DamGeminiUsage;
}) {
  await quiet(() =>
    supabase.from("horse_career_gemini_lookups").insert({
      user_id: input.userId,
      stable_id: input.stableId,
      horse_key: input.horseKey,
      horse_name: input.horseName.slice(0, 120),
      billed_cents: input.billedCents,
      input_tokens: input.usage.inputTokens,
      output_tokens: input.usage.outputTokens,
      grounding_queries: input.usage.groundingQueries,
      estimated_usd: input.usage.estimatedUsd,
      model: input.usage.model,
    }),
  );
}

function billingMeta(partial: Partial<HorseWebBillingMeta> & Pick<HorseWebBillingMeta, "cached" | "complimentary">): HorseWebBillingMeta {
  return {
    billed: partial.billed ?? false,
    priceCents: partial.priceCents ?? horseWebPriceCents(),
    cached: partial.cached,
    complimentary: partial.complimentary,
  };
}

export async function backfillCareerWithGemini(input: {
  horseKey: string;
  horseName: string;
  hints: CareerLookupHints;
  breed?: string | null;
  newestKnownDate?: string | null;
  actor: HorseWebActor;
  stableId?: string | null;
  returnTo?: string | null;
}): Promise<CareerBackfillResult> {
  const cache = await readCareerCache(input.horseKey);
  const sportingStarts = cache.starts.filter((row) => row.source === "sporting_life");
  const complimentary = horseWebComplimentary(input.actor);
  const priceCents = horseWebPriceCents();
  if (sportingStarts.length) {
    return {
      starts: cache.starts,
      geminiCalled: false,
      cached: true,
      skippedReason: "sporting_life",
      billing: billingMeta({ cached: true, complimentary, priceCents }),
    };
  }
  const geminiState = await readGeminiCareerState(input.horseKey);
  if (geminiCacheFresh(geminiState, input.newestKnownDate ?? null)) {
    return {
      starts: cache.starts,
      geminiCalled: false,
      cached: true,
      skippedReason: "fresh_cache",
      billing: billingMeta({ cached: true, complimentary, priceCents }),
    };
  }
  if (!(await geminiCareerTablesReady())) {
    return {
      starts: cache.starts,
      geminiCalled: false,
      cached: true,
      skippedReason: "unavailable",
      billing: billingMeta({ cached: true, complimentary, priceCents }),
    };
  }

  const running = inflight.get(input.horseKey);
  if (running) return running;

  const work = (async (): Promise<CareerBackfillResult> => {
    if (!complimentary) {
      await horseWebLiveDecision(input.actor, input.returnTo || horseWebReturnTo("/"));
    }
    if (!takeUserSlot(input.actor.id)) {
      return {
        starts: cache.starts,
        geminiCalled: false,
        cached: true,
        skippedReason: "user_daily_cap",
        billing: billingMeta({ cached: true, complimentary, priceCents }),
      };
    }
    if (!takeProvider()) {
      return {
        starts: cache.starts,
        geminiCalled: false,
        cached: true,
        skippedReason: "provider_daily_cap",
        billing: billingMeta({ cached: true, complimentary, priceCents }),
      };
    }

    await saveGeminiState({
      horseKey: input.horseKey,
      horseName: input.horseName,
      status: "pending",
      lastRaceDate: geminiState?.lastRaceDate ?? null,
    });

    const lookup = await lookupCareerWithGemini(input.hints, input.breed ?? null);
    if (lookup.transient) {
      await saveGeminiState({
        horseKey: input.horseKey,
        horseName: input.horseName,
        status: "failed",
        lastRaceDate: geminiState?.lastRaceDate ?? null,
        lastError: lookup.reason,
        lookupMeta: { ...lookup.usage, grounded: lookup.grounded, parserVersion: CAREER_GEMINI_PARSER_VERSION },
        synced: true,
      });
      await recordLookup({
        userId: input.actor.id,
        stableId: input.stableId ?? null,
        horseKey: input.horseKey,
        horseName: input.horseName,
        billedCents: 0,
        usage: lookup.usage,
      });
      return {
        starts: (await readCareerCache(input.horseKey)).starts,
        geminiCalled: true,
        cached: false,
        skippedReason: "unavailable",
        billing: billingMeta({ cached: false, complimentary, priceCents, billed: false }),
      };
    }

    await persistGeminiStarts(input.horseKey, input.horseName, input.breed ?? null, lookup.starts, lookup.grounded[0] ?? null);
    const lastRaceDate = [lookup.starts.map((row) => row.raceDate).sort().at(-1), input.newestKnownDate ?? null, geminiState?.lastRaceDate ?? null]
      .filter((value): value is string => !!value)
      .sort()
      .at(-1) ?? null;
    await saveGeminiState({
      horseKey: input.horseKey,
      horseName: input.horseName,
      status: lookup.starts.length ? "ok" : "not_found",
      lastRaceDate,
      lastError: lookup.reason,
      lookupMeta: { ...lookup.usage, grounded: lookup.grounded, startCount: lookup.starts.length, parserVersion: CAREER_GEMINI_PARSER_VERSION },
      synced: true,
    });

    let billed = false;
    if (!complimentary && lookup.starts.length) {
      billed = await recordHorseWebLookupCharge({
        userId: input.actor.id,
        stableId: input.stableId ?? null,
        horseName: input.horseName,
        provider: "gemini",
        priceCents,
      });
    }
    await recordLookup({
      userId: input.actor.id,
      stableId: input.stableId ?? null,
      horseKey: input.horseKey,
      horseName: input.horseName,
      billedCents: billed ? priceCents : 0,
      usage: lookup.usage,
    });
    return {
      starts: (await readCareerCache(input.horseKey)).starts,
      geminiCalled: true,
      cached: false,
      skippedReason: null,
      billing: billingMeta({ cached: false, complimentary, priceCents, billed }),
    };
  })().finally(() => {
    if (inflight.get(input.horseKey) === work) inflight.delete(input.horseKey);
  });

  inflight.set(input.horseKey, work);
  return work;
}

export function careerGeminiInflight(horseKey: string) {
  return inflight.has(horseKey);
}
