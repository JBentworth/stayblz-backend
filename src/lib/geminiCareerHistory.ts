/**
 * Gemini Google Search fallback for a horse's public career starts.
 * Used only when Sporting Life has no verified career list, and only after a
 * signed-in member asks for the live lookup. Page views never call Gemini.
 * A row is stored only when the date, track, race number, and finish are
 * plausible and the search actually grounded a public page. Nothing is invented.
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
const DEFAULT_USER_DAILY_CAP = 10;
const DEFAULT_GEMINI_DAILY_CAP = 200;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE = "gemini_web";

export type CareerGeminiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type GeminiCareerStart = {
  raceDate: string;
  trackName: string;
  trackNorm: string;
  raceNumber: number;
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

function fold(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function text(value: unknown, max = 120): string | null {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function day(value: unknown): string | null {
  const raw = String(value ?? "").slice(0, 10);
  if (!DAY.test(raw)) return null;
  const parsed = Date.parse(`${raw}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return null;
  const year = Number(raw.slice(0, 4));
  if (year < 1980 || year > 2100) return null;
  const tomorrow = new Date(Date.now() + 36 * 60 * 60_000).toISOString().slice(0, 10);
  if (raw > tomorrow) return null;
  return raw;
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

function finishOf(value: unknown): number | null {
  if (typeof value === "string") {
    const match = value.trim().match(/^(\d{1,2})(?:st|nd|rd|th)?$/i);
    if (match) return int(Number(match[1]), 1, 40);
  }
  return int(value, 1, 40);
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
      .select("horse_key,horse_name,last_synced_at,last_race_date,status")
      .eq("horse_key", horseKey)
      .maybeSingle(),
  );
  if (!row) return null;
  return {
    horseKey,
    horseName: text(row.horse_name, 120) ?? "",
    lastSyncedAt: text(row.last_synced_at, 40),
    lastRaceDate: day(row.last_race_date),
    status: text(row.status, 20) ?? "pending",
  };
}

export function sportingLifeCovered(starts: CachedCareerStart[], sportingStatus: string | null | undefined) {
  if (starts.some((row) => row.source === "sporting_life")) return true;
  return sportingStatus === "ok" && starts.some((row) => row.source === "sporting_life");
}

export function geminiCacheFresh(state: GeminiCareerState | null, newestKnownDate: string | null) {
  if (!state?.lastSyncedAt) return false;
  if (state.status !== "ok" && state.status !== "not_found") return false;
  const age = Date.now() - Date.parse(state.lastSyncedAt);
  if (!Number.isFinite(age) || age >= COOLDOWN_MS) return false;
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

function parseJson(raw: string) {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
}

function namesMatch(left: string | null | undefined, right: string | null | undefined) {
  if (!left || !right) return false;
  return fold(left) === fold(right);
}

export function parseGeminiCareerStarts(raw: unknown, horseName: string, groundedUrls: string[]): GeminiCareerStart[] {
  const body = typeof raw === "string" ? parseJson(raw) : raw && typeof raw === "object" ? raw : null;
  if (!body || typeof body !== "object") return [];
  const record = body as Record<string, unknown>;
  const named = text(record.horseName ?? record.name ?? record.horse, 120);
  if (named && !namesMatch(named, horseName)) return [];
  const rows = Array.isArray(record.starts) ? record.starts : Array.isArray(record.raceHistory) ? record.raceHistory : [];
  const grounded = groundedUrls.filter((url) => /^https:\/\//i.test(url));
  if (!grounded.length) return [];
  const out: GeminiCareerStart[] = [];
  const seen = new Set<string>();
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const raceDate = day(row.date ?? row.raceDate ?? row.race_date);
    const trackName = text(row.track ?? row.trackName ?? row.track_name, 120);
    const raceNumber = int(row.raceNumber ?? row.race_number ?? row.race, 1, 30);
    const finishPosition = finishOf(row.finishPosition ?? row.finish ?? row.finish_position);
    if (!raceDate || !trackName || trackName.length < 2 || !raceNumber || !finishPosition) continue;
    const fieldSize = int(row.fieldSize ?? row.field_size, 1, 40);
    if (fieldSize != null && finishPosition > fieldSize) continue;
    const chartUrl = httpsUrl(row.chartUrl ?? row.chart_url ?? row.sourceUrl ?? row.source_url);
    const trackNorm = normalizeTrackKey(trackName);
    if (!trackNorm) continue;
    const key = `${raceDate}|${trackNorm}|${raceNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      raceDate,
      trackName,
      trackNorm,
      raceNumber,
      raceType: text(row.raceClass ?? row.raceType ?? row.race_class ?? row.race, 120),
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
    const url = httpsUrl(web.uri ?? web.url);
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
    if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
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
    "date is YYYY-MM-DD. Copy a start only when a public page you actually found published that date, track, race number, and finish.",
    "Leave every unknown field null. If you cannot verify this horse or any start, return horseName and an empty starts array.",
    "Do not invent a race, a finish, a speed figure, a purse, or a URL.",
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
      generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } },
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
  const starts = parseGeminiCareerStarts(geminiTexts(answer.body).join("\n"), hints.name, grounded);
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
        last_error: input.lastError ?? null,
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
  const kept = new Set(
    existing.starts
      .filter((row) => row.source === "sporting_life")
      .map((row) => `${row.raceDate}|${row.trackNorm}|${row.raceNumber}`),
  );
  const rows = starts
    .filter((start) => !kept.has(`${start.raceDate}|${start.trackNorm}|${start.raceNumber}`))
    .map((start) => ({
      horse_key: horseKey,
      horse_name: horseName,
      source: SOURCE,
      source_horse_id: null,
      race_date: start.raceDate,
      track_name: start.trackName,
      track_norm: start.trackNorm,
      race_number: start.raceNumber,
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
        lookupMeta: { ...lookup.usage, grounded: lookup.grounded },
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
      lookupMeta: { ...lookup.usage, grounded: lookup.grounded, startCount: lookup.starts.length },
      synced: true,
    });

    let billed = false;
    if (!complimentary) {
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
