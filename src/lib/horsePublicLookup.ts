/**
 * Grounded public lookup for one horse. Gemini Google Search first, xAI web_search
 * as fallback. Two steps: cited prose, then schema-constrained extraction.
 * Career, sales, and catalog run in parallel, each with its own timeout.
 * Errors and timeouts are never cached as misses. Equibase is never fetched.
 * Tests stay offline unless a fetch stub is installed.
 */
import { aiConnection } from "./stayblzAiEngine";
import { aiProviderStatus, noteAiProviderOutcome, resetAiProviderOutcomesForTests } from "./aiProviderOutcomes";
import { webSearchEnabled } from "./stayblzAiSearch";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { takeAiDailyBudget } from "./aiSpendGuard";
import {
  emptyFacts,
  factsUseful,
  identityMatches,
  lookupStatus,
  mergeGrounding,
  parseLookupJson,
  type Citation,
  type HorseLookupFacts,
  type HorseLookupQuery,
  type LookupStatus,
} from "./horsePublicLookupParse";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 90_000;
const HIT_ACTIVE_MS = 7 * 24 * 60 * 60 * 1000;
const HIT_RETIRED_MS = 180 * 24 * 60 * 60 * 1000;
const MISS_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_GAP_MS = 400;
const DEFAULT_BACKOFF_MS = 500;

export type HorsePublicLookupFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type HorsePublicLookupResult = {
  status: LookupStatus;
  reason: string | null;
  facts: HorseLookupFacts;
  provider: "gemini" | "xai" | "cache" | "none";
  cached: boolean;
};

type LiveAnswer = { text: string; citations: Citation[]; grounded: boolean; provider: "gemini" | "xai" };

let fetcher: HorsePublicLookupFetch | null = null;
let sawPaymentRequired: string | null = null;

export function lastLookupPaymentRequired() {
  return sawPaymentRequired;
}

function notePaymentRequired(reason: string) {
  if (reason === "gemini_http_402" || reason === "xai_http_402") sawPaymentRequired = reason;
}
const inflight = new Map<string, Promise<HorsePublicLookupResult>>();
const minuteHits = new Map<string, number[]>();
const dayHits = { day: "", global: 0, backfill: 0, users: new Map<string, number>(), usd: 0 };
let activeCalls = 0;
let lastCallAt = 0;
const slotWaiters: Array<() => void> = [];
let peakCalls = 0;
let geminiOpenUntil = 0;
let geminiCircuit: "payment_required" | "quota" | null = null;
let xaiOpenUntil = 0;
let xaiCircuit: "payment_required" | "quota" | null = null;
let geminiRateLimitedUntil = 0;
let xaiRateLimitedUntil = 0;
let rateLimitAttempt = 0;

type ProviderOutcome = {
  status: "ok" | "payment_required" | "quota" | "error" | "timeout" | "unknown";
  at: string | null;
  httpStatus: number | null;
};

const lastProviderOutcome: Record<"gemini" | "xai", ProviderOutcome> = {
  gemini: { status: "unknown", at: null, httpStatus: null },
  xai: { status: "unknown", at: null, httpStatus: null },
};

function noteProviderOutcome(provider: "gemini" | "xai", status: ProviderOutcome["status"], httpStatus: number | null) {
  lastProviderOutcome[provider] = { status, at: new Date().toISOString(), httpStatus };
  noteAiProviderOutcome(provider, status, httpStatus);
}

function outcomeFromHttp(status: number): ProviderOutcome["status"] {
  if (status === 402) return "payment_required";
  if (status === 403) return "quota";
  if (status === 408) return "timeout";
  if (status >= 200 && status < 300) return "ok";
  if (status === 0) return "error";
  return "error";
}

export function setHorsePublicLookupFetch(fn: HorsePublicLookupFetch | null) {
  fetcher = fn;
}

export function resetHorsePublicLookupForTests() {
  if (process.env.NODE_ENV !== "test") return;
  inflight.clear();
  minuteHits.clear();
  dayHits.day = "";
  dayHits.global = 0;
  dayHits.backfill = 0;
  dayHits.users.clear();
  dayHits.usd = 0;
  activeCalls = 0;
  lastCallAt = 0;
  slotWaiters.length = 0;
  peakCalls = 0;
  geminiOpenUntil = 0;
  geminiCircuit = null;
  xaiOpenUntil = 0;
  xaiCircuit = null;
  geminiRateLimitedUntil = 0;
  xaiRateLimitedUntil = 0;
  rateLimitAttempt = 0;
  sawPaymentRequired = null;
  lastProviderOutcome.gemini = { status: "unknown", at: null, httpStatus: null };
  lastProviderOutcome.xai = { status: "unknown", at: null, httpStatus: null };
  resetAiProviderOutcomesForTests();
}

export function geminiCooloffMs() {
  const raw = Number(process.env.HORSE_PUBLIC_LOOKUP_GEMINI_COOLDOWN_MS);
  return Number.isFinite(raw) && raw >= 0 && raw <= 24 * 60 * 60 * 1000 ? Math.floor(raw) : 60 * 60 * 1000;
}

export function lookupProviderStatus() {
  const shared = aiProviderStatus();
  const pick = (provider: "gemini" | "xai") => {
    const local = lastProviderOutcome[provider];
    const remote = shared.last[provider];
    if (!remote.at) return local;
    if (!local.at) return remote;
    return remote.at >= local.at ? remote : local;
  };
  const gemini = pick("gemini");
  const xai = pick("xai");
  return {
    gemini: gemini.status === "unknown" ? "unknown" : gemini.status,
    geminiAt: gemini.at,
    geminiHttpStatus: gemini.httpStatus,
    xai: xai.status === "unknown" ? "unknown" : xai.status,
    xaiAt: xai.at,
    xaiHttpStatus: xai.httpStatus,
    last: {
      gemini: { ...gemini },
      xai: { ...xai },
    },
  };
}

function tripGemini(status: "payment_required" | "quota") {
  geminiCircuit = status;
  geminiOpenUntil = Date.now() + geminiCooloffMs();
}

function geminiCircuitOpen() {
  if (geminiOpenUntil > Date.now() && geminiCircuit) return geminiCircuit;
  geminiCircuit = null;
  geminiOpenUntil = 0;
  return null;
}

function tripXai(status: "payment_required" | "quota") {
  xaiCircuit = status;
  xaiOpenUntil = Date.now() + geminiCooloffMs();
}

function xaiCircuitOpen() {
  if (xaiOpenUntil > Date.now() && xaiCircuit) return xaiCircuit;
  xaiCircuit = null;
  xaiOpenUntil = 0;
  return null;
}

function noteRateLimit(provider: "gemini" | "xai") {
  rateLimitAttempt = Math.min(8, rateLimitAttempt + 1);
  const until = Date.now() + retryDelayMs(rateLimitAttempt);
  if (provider === "gemini") geminiRateLimitedUntil = until;
  else xaiRateLimitedUntil = until;
}

export function lookupRateLimitedUntil() {
  return Math.max(geminiRateLimitedUntil, xaiRateLimitedUntil);
}

export function lookupGeminiRateLimitedUntil() {
  return geminiRateLimitedUntil;
}

export function lookupProvidersPaymentRequired() {
  return geminiCircuitOpen() === "payment_required" && xaiCircuitOpen() === "payment_required";
}

function quotaError(status: number, body: string) {
  if (status === 402) return "payment_required" as const;
  if (status !== 403) return null;
  return /quota|billing|payment|resource_exhausted|exceeded/i.test(body) ? "quota" as const : null;
}

export function lookupThrottlePeakForTests() {
  return peakCalls;
}

export function lookupConcurrency() {
  const raw = Number(process.env.HORSE_PUBLIC_LOOKUP_CONCURRENCY);
  return Number.isFinite(raw) && raw >= 1 && raw <= 8 ? Math.floor(raw) : DEFAULT_CONCURRENCY;
}

export function lookupGapMs() {
  const raw = Number(process.env.HORSE_PUBLIC_LOOKUP_GAP_MS);
  return Number.isFinite(raw) && raw >= 0 && raw <= 10_000 ? Math.floor(raw) : DEFAULT_GAP_MS;
}

export function retryDelayMs(attempt: number, random = Math.random) {
  const raw = Number(process.env.HORSE_PUBLIC_LOOKUP_BACKOFF_MS);
  const base = Number.isFinite(raw) && raw >= 0 && raw <= 30_000 ? raw : DEFAULT_BACKOFF_MS;
  const exp = base * 2 ** Math.max(0, attempt);
  const jitter = Math.floor(random() * Math.max(1, base));
  return exp + jitter;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function withProviderSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeCalls >= lookupConcurrency()) {
    await new Promise<void>((resolve) => slotWaiters.push(resolve));
  }
  activeCalls += 1;
  peakCalls = Math.max(peakCalls, activeCalls);
  try {
    const wait = Math.max(0, lookupGapMs() - (Date.now() - lastCallAt));
    if (wait) await sleep(wait);
    lastCallAt = Date.now();
    return await work();
  } finally {
    activeCalls -= 1;
    slotWaiters.shift()?.();
  }
}

function send() {
  return fetcher ?? fetch;
}

function geminiKey() {
  return (process.env.GEMINI_API_KEY ?? "").trim() || null;
}

function explicitGeminiModel() {
  return (process.env.GEMINI_HORSE_SEARCH_MODEL || process.env.GEMINI_MODEL || "").trim() || null;
}

function geminiModel() {
  return explicitGeminiModel() || DEFAULT_GEMINI_MODEL;
}

function timeoutMs() {
  const raw = Number(process.env.HORSE_PUBLIC_LOOKUP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 120_000 ? raw : DEFAULT_TIMEOUT_MS;
}

function envCount(name: string, fallback: number) {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

function rollDay() {
  const day = utcDay();
  if (dayHits.day !== day) {
    dayHits.day = day;
    dayHits.global = 0;
    dayHits.backfill = 0;
    dayHits.users.clear();
    dayHits.usd = 0;
  }
}

function cacheKey(query: HorseLookupQuery) {
  return [query.name, query.sire ?? "", query.dam ?? "", query.year ?? ""].join("|").toLowerCase().slice(0, 240);
}

function aborted(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: string }).name ?? "";
  return name === "AbortError" || name === "TimeoutError";
}

function logOutcome(entry: Record<string, unknown>) {
  console.log("[horse-public-lookup]", JSON.stringify(entry));
}

async function recordRun(row: {
  ownerHorseId?: string | null;
  userId?: string | null;
  trigger: string;
  status: string;
  reason: string | null;
  provider: string | null;
  billed?: boolean;
  durationMs: number;
}) {
  logOutcome(row);
  const saved = await supabase.from("horse_public_lookup_runs").insert({
    owner_horse_id: row.ownerHorseId ?? null,
    user_id: row.userId ?? null,
    trigger: row.trigger,
    status: row.status,
    reason: row.reason,
    provider: row.provider,
    billed: !!row.billed,
    duration_ms: row.durationMs,
  });
  if (saved.error && schemaMissing(saved.error)) warnOnce("horse-public-lookup-runs", "horse_public_lookup_runs is not on this database yet.");
}

function geminiTexts(body: Record<string, unknown>) {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const texts: string[] = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const content = (candidate as { content?: unknown }).content;
    if (!content || typeof content !== "object") continue;
    const parts = (content as { parts?: unknown }).parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if ((part as { thought?: unknown }).thought === true) continue;
      if (typeof (part as { text?: unknown }).text === "string" && (part as { text: string }).text.trim()) {
        texts.push((part as { text: string }).text.trim());
      }
    }
  }
  return texts.join("\n").trim();
}

function xaiOutputText(body: Record<string, unknown>) {
  if (typeof body.output_text === "string" && body.output_text.trim()) return body.output_text.trim();
  const output = Array.isArray(body.output) ? body.output : [];
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as { content?: unknown }).content;
    if (typeof content === "string" && content.trim()) parts.push(content.trim());
    if (!Array.isArray(content)) continue;
    for (const piece of content) {
      if (piece && typeof piece === "object" && typeof (piece as { text?: unknown }).text === "string" && (piece as { text: string }).text.trim()) {
        parts.push((piece as { text: string }).text.trim());
      }
    }
  }
  return parts.join("\n").trim();
}

function groundingCitations(body: Record<string, unknown>): Citation[] {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = candidates[0];
  if (!first || typeof first !== "object") return [];
  const meta = (first as { groundingMetadata?: unknown }).groundingMetadata;
  if (!meta || typeof meta !== "object") return [];
  const chunks = (meta as { groundingChunks?: unknown }).groundingChunks;
  const queries = (meta as { webSearchQueries?: unknown }).webSearchQueries;
  const citations: Citation[] = [];
  if (Array.isArray(chunks)) {
    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== "object") continue;
      const web = (chunk as { web?: unknown }).web;
      const record = web && typeof web === "object" ? (web as Record<string, unknown>) : (chunk as Record<string, unknown>);
      const url = typeof record.uri === "string" ? record.uri : typeof record.url === "string" ? record.url : null;
      if (!url || !/^https:\/\//i.test(url) || citations.some((row) => row.url === url)) continue;
      citations.push({ label: typeof record.title === "string" && record.title.trim() ? record.title.trim().slice(0, 80) : "Public page", url });
    }
  }
  const grounded = citations.length > 0 || (Array.isArray(queries) && queries.length > 0);
  return grounded ? citations : [];
}

function researchPrompt(query: HorseLookupQuery, topic: "career" | "sales" | "catalog" | "profile") {
  const who = [
    `Horse: ${query.name}.`,
    query.sire ? `Sire: ${query.sire}.` : "",
    query.dam ? `Dam: ${query.dam}.` : "",
    query.year ? `Foaling year: ${query.year}.` : "",
    query.sex ? `Sex: ${query.sex}.` : "",
    query.breed ? `Breed: ${query.breed}.` : "",
  ].filter(Boolean).join(" ");
  const topics = {
    career: "race career totals, yearly records, stakes wins and placings, speed figures, first and last race years, trainer history, and racing owners",
    sales: "public auction sales: sale name, year, hip, price, consignor, and buyer",
    catalog: "the official sale catalog page URL on Keeneland, Fasig-Tipton, OBS, or another sale-house site, plus hip, book, and session",
    profile: "identity, color, sex, foal date, breeder, state or country bred, registry and registration number if publicly listed, 3-4 generation pedigree, sire stud fee and location if published, broodmare produce record, covering status, and a short factual About paragraph",
  };
  return [
    who,
    `Research the public ${topics[topic]} for this horse.`,
    "Use public web pages. Cite a URL for every fact. If a fact is unknown, say it is unknown.",
    "Do not invent a pedigree, result, price, photo, or URL.",
    "Do not open equibase.com. If a search citation points there, you may mention the URL as a citation link only.",
    "Write a cited research note in prose. Do not return JSON in this step.",
  ].join(" ");
}

function extractPrompt(query: HorseLookupQuery, notes: string, citations: Citation[], strict = false) {
  return [
    `Extract structured facts for ${query.name} from the research notes below.`,
    query.sire ? `Known sire: ${query.sire}.` : "",
    query.dam ? `Known dam: ${query.dam}.` : "",
    query.year ? `Known foaling year: ${query.year}.` : "",
    "Return JSON only with keys: identity, pedigree, sireDetails, produce, covering, trainers, racingOwners, about, photos, career, seasons, stakes, highlights, sales, catalog, citations.",
    "Each fact object includes citations: [{label, url}]. Unknown fields are null or empty. Catalog urls only on keeneland.com, fasigtipton.com, obscatalog.com, obssales.com, or ocala-breeders.",
    "Photos only when a catalog or sale-house page clearly shows this horse.",
    "Do not invent values.",
    strict ? "Return one JSON object and nothing else. No markdown fences, no commentary, no trailing commas." : "",
    `Citations already found: ${citations.map((row) => row.url).filter(Boolean).join(" ")}`,
    "Research notes:",
    notes.slice(0, 20_000),
  ].filter(Boolean).join("\n");
}

async function callGemini(model: string, prompt: string, grounded: boolean, thinking: boolean): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const key = geminiKey();
  if (!key) return { status: 0, body: null };
  const blockedStatus = () => {
    const open = geminiCircuitOpen();
    return open ? (open === "quota" ? 403 : 402) : null;
  };
  const early = blockedStatus();
  if (early) {
    noteProviderOutcome("gemini", early === 403 ? "quota" : "payment_required", early);
    return { status: early, body: null };
  }
  const endpoint = `${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const payload = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    ...(grounded ? { tools: [{ google_search: {} }] } : {}),
    generationConfig: thinking ? { thinkingConfig: { thinkingLevel: "LOW" }, maxOutputTokens: 8192 } : { maxOutputTokens: 8192 },
  });
  if (geminiRateLimitedUntil > Date.now()) {
    noteProviderOutcome("gemini", "error", 429);
    return { status: 429, body: null };
  }
  for (let attempt = 0; attempt < 1; attempt += 1) {
    try {
      const response = await withProviderSlot(async () => {
        const blocked = blockedStatus();
        if (blocked) {
          noteProviderOutcome("gemini", blocked === 403 ? "quota" : "payment_required", blocked);
          return new Response("", { status: blocked });
        }
        const live = await withTimeout(timeoutMs(), (signal) => send()(endpoint, {
          method: "POST",
          signal,
          headers: { "Content-Type": "application/json", "x-goog-api-key": key, "User-Agent": "StayblzAI/1.0" },
          body: payload,
        }));
        if (live.status === 402 || live.status === 403) {
          const detail = await live.clone().text().catch(() => "");
          const quota = quotaError(live.status, detail);
          if (quota) tripGemini(quota);
        }
        noteProviderOutcome("gemini", outcomeFromHttp(live.status), live.status);
        return live;
      });
      if (response.status === 429) {
        console.warn(`[horse-public-lookup] Gemini returned HTTP 429 for ${model}`);
        noteRateLimit("gemini");
        return { status: 429, body: null };
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        const blocked = quotaError(response.status, detail);
        if (blocked) {
          tripGemini(blocked);
          noteProviderOutcome("gemini", blocked, response.status);
          if (detail) console.warn(`[horse-public-lookup] Gemini returned HTTP ${response.status} for ${model}`);
          return { status: response.status, body: null };
        }
        if (response.status === 403 && lastProviderOutcome.gemini.status === "quota") {
          return { status: response.status, body: null };
        }
        if (response.status === 402 && lastProviderOutcome.gemini.status === "payment_required") {
          return { status: response.status, body: null };
        }
        noteProviderOutcome("gemini", "error", response.status);
        console.warn(`[horse-public-lookup] Gemini returned HTTP ${response.status} for ${model}`);
        return { status: response.status, body: null };
      }
      noteProviderOutcome("gemini", "ok", response.status);
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    } catch (error) {
      const status = aborted(error) ? 408 : 0;
      noteProviderOutcome("gemini", outcomeFromHttp(status), status || null);
      return { status, body: null };
    }
  }
  return { status: 429, body: null };
}

async function geminiResearch(prompt: string): Promise<LiveAnswer | { error: string }> {
  if (process.env.NODE_ENV === "test" && !fetcher) return { error: "tests_offline" };
  if (!geminiKey()) return { error: "gemini_key_missing" };
  const run = async (model: string, thinking: boolean) => callGemini(model, prompt, true, thinking);
  let model = geminiModel();
  // Grounded search starts without thinkingConfig. Gemini 3 can return citations and no final text when thinking is on.
  let answer = await run(model, false);
  if (answer.status === 400) answer = await run(model, false);
  if (answer.status === 404 && !explicitGeminiModel() && model !== GEMINI_NOT_FOUND_FALLBACK) {
    model = GEMINI_NOT_FOUND_FALLBACK;
    answer = await run(model, false);
  }
  if (!answer.body) return { error: answer.status === 408 ? "timeout" : `gemini_http_${answer.status || "error"}` };
  let citations = groundingCitations(answer.body);
  let text = geminiTexts(answer.body);
  if (!citations.length || !text) {
    const retry = await run(model, false);
    if (retry.body) {
      citations = groundingCitations(retry.body).length ? groundingCitations(retry.body) : citations;
      text = geminiTexts(retry.body) || text;
    }
  }
  if (!citations.length) return { error: "no_grounding" };
  if (!text) return { error: "empty_research" };
  return { text, citations, grounded: true, provider: "gemini" };
}

function geminiExtractModel() {
  const override = (process.env.HORSE_PUBLIC_LOOKUP_EXTRACT_MODEL ?? "").trim();
  return override || geminiModel();
}

async function geminiExtract(prompt: string): Promise<{ text: string | null; status: number }> {
  if (!geminiKey()) return { text: null, status: 0 };
  const extractModel = geminiExtractModel();
  let answer = await callGemini(extractModel, prompt, false, false);
  if (answer.status === 404 && !explicitGeminiModel() && !(process.env.HORSE_PUBLIC_LOOKUP_EXTRACT_MODEL ?? "").trim()) {
    answer = await callGemini(GEMINI_NOT_FOUND_FALLBACK, prompt, false, false);
  }
  return { text: answer.body ? geminiTexts(answer.body) : null, status: answer.status };
}

async function xaiExtract(prompt: string): Promise<{ text: string | null; status: number }> {
  if (process.env.NODE_ENV === "test" && !fetcher) return { text: null, status: 0 };
  if (!webSearchEnabled()) return { text: null, status: 0 };
  const connection = aiConnection();
  if (!connection) return { text: null, status: 0 };
  const xaiBlocked = xaiCircuitOpen();
  if (xaiBlocked) return { text: null, status: xaiBlocked === "quota" ? 403 : 402 };
  if (xaiRateLimitedUntil > Date.now()) return { text: null, status: 429 };
  try {
    const response = await withProviderSlot(() => withTimeout(timeoutMs(), (signal) => send()(`${connection.baseUrl}/responses`, {
      method: "POST",
      signal,
      headers: { Authorization: `Bearer ${connection.apiKey}`, "Content-Type": "application/json", "User-Agent": "StayblzAI/1.0" },
      body: JSON.stringify({ model: connection.model, input: prompt }),
    })));
    noteProviderOutcome("xai", outcomeFromHttp(response.status), response.status);
    if (response.status === 402) tripXai("payment_required");
    if (response.status === 429) noteRateLimit("xai");
    if (!response.ok) return { text: null, status: response.status };
    const body = (await response.json()) as Record<string, unknown>;
    return { text: xaiOutputText(body) || null, status: response.status };
  } catch (error) {
    noteProviderOutcome("xai", aborted(error) ? "timeout" : "error", null);
    return { text: null, status: 0 };
  }
}

async function extractFacts(query: HorseLookupQuery, notes: string, citations: Citation[]) {
  let payment: string | null = null;
  const first = await geminiExtract(extractPrompt(query, notes, citations));
  if (first.status === 402) {
    payment = "gemini_http_402";
    notePaymentRequired(payment);
  }
  const parsedFirst = first.text ? parseLookupJson(first.text, citations) : null;
  if (parsedFirst && !payment) return { facts: parsedFirst, payment };
  const strict = extractPrompt(query, notes, citations, true);
  const second = await geminiExtract(strict);
  if (second.status === 402) {
    payment = "gemini_http_402";
    notePaymentRequired(payment);
  }
  const parsedSecond = second.text ? parseLookupJson(second.text, citations) : null;
  if (parsedSecond && !payment) return { facts: parsedSecond, payment };
  const xai = await xaiExtract(strict);
  if (xai.status === 402) {
    payment = "xai_http_402";
    notePaymentRequired(payment);
  }
  const parsedXai = xai.text ? parseLookupJson(xai.text, citations) : null;
  const facts = parsedFirst ?? parsedSecond ?? parsedXai ?? parseLookupJson(notes, citations);
  return { facts, payment: facts ? null : payment };
}

async function xaiResearch(prompt: string): Promise<LiveAnswer | { error: string }> {
  if (process.env.NODE_ENV === "test" && !fetcher) return { error: "tests_offline" };
  if (!webSearchEnabled()) return { error: "xai_off" };
  const connection = aiConnection();
  if (!connection) return { error: "xai_key_missing" };
  const xaiBlocked = xaiCircuitOpen();
  if (xaiBlocked) return { error: xaiBlocked === "quota" ? "xai_http_403" : "xai_http_402" };
  if (xaiRateLimitedUntil > Date.now()) return { error: "xai_http_429" };
  try {
    const response = await withProviderSlot(() => withTimeout(timeoutMs(), (signal) => send()(`${connection.baseUrl}/responses`, {
      method: "POST",
      signal,
      headers: { Authorization: `Bearer ${connection.apiKey}`, "Content-Type": "application/json", "User-Agent": "StayblzAI/1.0" },
      body: JSON.stringify({ model: connection.model, input: prompt, tools: [{ type: "web_search" }] }),
    })));
    noteProviderOutcome("xai", outcomeFromHttp(response.status), response.status);
    if (response.status === 402) tripXai("payment_required");
    if (response.status === 429) noteRateLimit("xai");
    if (!response.ok) return { error: `xai_http_${response.status}` };
    const body = (await response.json()) as Record<string, unknown>;
    const text = xaiOutputText(body);
    const citations: Citation[] = [];
    const output = Array.isArray(body.output) ? body.output : [];
    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const content = (item as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const piece of content) {
        if (!piece || typeof piece !== "object") continue;
        const annotations = (piece as { annotations?: unknown }).annotations;
        if (!Array.isArray(annotations)) continue;
        for (const note of annotations) {
          if (!note || typeof note !== "object") continue;
          const url = typeof (note as { url?: unknown }).url === "string" ? (note as { url: string }).url : null;
          if (url && /^https:\/\//i.test(url) && !citations.some((row) => row.url === url)) {
            citations.push({ label: "Public page", url });
          }
        }
      }
    }
    if (!text.trim()) return { error: "empty_research" };
    if (!citations.length) return { error: "no_grounding" };
    return { text, citations, grounded: true, provider: "xai" };
  } catch (error) {
    noteProviderOutcome("xai", aborted(error) ? "timeout" : "error", null);
    return { error: aborted(error) ? "timeout" : "xai_failed" };
  }
}

async function withTimeout<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function researchTopic(query: HorseLookupQuery, topic: "career" | "sales" | "catalog" | "profile"): Promise<LiveAnswer | { error: string }> {
  const prompt = researchPrompt(query, topic);
  const gemini = await geminiResearch(prompt);
  if (!("error" in gemini)) return gemini;
  const xai = await xaiResearch(prompt);
  if (!("error" in xai)) return xai;
  console.warn("[horse-public-lookup] topic failed", JSON.stringify({ topic, gemini: gemini.error, xai: xai.error }));
  if (gemini.error === "gemini_http_402" || xai.error === "xai_http_402") {
    const reason = xai.error === "xai_http_402" ? "xai_http_402" : "gemini_http_402";
    notePaymentRequired(reason);
    return { error: reason };
  }
  if (gemini.error === "timeout" || xai.error === "timeout") return { error: "timeout" };
  if (/^gemini_http_(429|402|403)$/.test(gemini.error)) return { error: xai.error === "xai_off" || xai.error === "xai_key_missing" ? gemini.error : xai.error };
  if (gemini.error === "empty_research" || gemini.error === "no_grounding") return { error: xai.error };
  return { error: gemini.error };
}

function mergeFacts(parts: HorseLookupFacts[]): HorseLookupFacts {
  const out = emptyFacts();
  for (const part of parts) {
    if (!out.identity.name && part.identity.name) out.identity = part.identity;
    else {
      for (const key of ["sire", "dam", "damsire", "foalDate", "sex", "color", "breeder", "bredIn", "registry", "registrationNumber"] as const) {
        if (!out.identity[key] && part.identity[key]) (out.identity[key] as string | null) = part.identity[key];
      }
      if (out.identity.foalYear == null && part.identity.foalYear != null) out.identity.foalYear = part.identity.foalYear;
      if (!out.identity.citations.length) out.identity.citations = part.identity.citations;
    }
    if (!out.pedigree.generations.length && part.pedigree.generations.length) out.pedigree = part.pedigree;
    if (!out.sireDetails.about && part.sireDetails.about) out.sireDetails = part.sireDetails;
    if (!out.produce.length && part.produce.length) out.produce = part.produce;
    if (!out.covering.status && part.covering.status) out.covering = part.covering;
    if (!out.trainers.length && part.trainers.length) out.trainers = part.trainers;
    if (!out.racingOwners.length && part.racingOwners.length) out.racingOwners = part.racingOwners;
    if (!out.about.text && part.about.text) out.about = part.about;
    if (!out.photos.length && part.photos.length) out.photos = part.photos;
    if (out.career.starts == null && part.career.starts != null) out.career = part.career;
    if (!out.seasons.length && part.seasons.length) out.seasons = part.seasons;
    if (!out.stakes.length && part.stakes.length) out.stakes = part.stakes;
    if (!out.highlights.length && part.highlights.length) out.highlights = part.highlights;
    if (!out.sales.length && part.sales.length) out.sales = part.sales;
    if (!out.catalog.url && part.catalog.url) out.catalog = part.catalog;
    if (part.seasonMismatch) out.seasonMismatch = true;
  }
  return out;
}

async function readCache(key: string): Promise<HorsePublicLookupResult | null> {
  const found = await supabase.from("horse_public_lookup_cache").select("status,payload,expires_at").eq("cache_key", key).maybeSingle();
  if (found.error) {
    if (schemaMissing(found.error)) warnOnce("horse-public-lookup-cache", "horse_public_lookup_cache is not on this database yet.");
    return null;
  }
  if (!found.data) return null;
  if (new Date(found.data.expires_at).getTime() <= Date.now()) return null;
  const payload = found.data.payload as { facts?: HorseLookupFacts; reason?: string | null };
  if (!payload?.facts) return null;
  return { status: found.data.status as LookupStatus, reason: payload.reason ?? null, facts: payload.facts, provider: "cache", cached: true };
}

async function writeCache(key: string, horseId: string | null, result: HorsePublicLookupResult, retired: boolean) {
  if (result.status === "error" || result.status === "pending") return;
  const ttl = result.status === "not_found" ? MISS_MS : retired ? HIT_RETIRED_MS : HIT_ACTIVE_MS;
  const saved = await supabase.from("horse_public_lookup_cache").upsert({
    cache_key: key,
    owner_horse_id: horseId,
    status: result.status,
    payload: { facts: result.facts, reason: result.reason },
    expires_at: new Date(Date.now() + ttl).toISOString(),
    fetched_at: new Date().toISOString(),
  }, { onConflict: "cache_key" });
  if (saved.error && schemaMissing(saved.error)) warnOnce("horse-public-lookup-cache", "horse_public_lookup_cache is not on this database yet.");
}

function takeUserMinute(userId: string | null) {
  if (!userId) return true;
  const now = Date.now();
  const recent = (minuteHits.get(userId) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= 5) return false;
  recent.push(now);
  minuteHits.set(userId, recent);
  return true;
}

function takeDaily(userId: string | null, backfill: boolean) {
  rollDay();
  const globalCap = envCount("HORSE_PUBLIC_LOOKUP_GLOBAL_DAILY_CAP", 500);
  const userCap = envCount("HORSE_PUBLIC_LOOKUP_USER_DAILY_CAP", 25);
  const backfillCap = envCount("HORSE_PUBLIC_LOOKUP_BACKFILL_DAILY_CAP", 200);
  const usdCap = Number(process.env.HORSE_PUBLIC_LOOKUP_DAILY_USD_CAP ?? "25");
  if (dayHits.usd >= (Number.isFinite(usdCap) ? usdCap : 25)) return "cost_cap";
  if (backfill) {
    if (dayHits.backfill >= backfillCap) return "backfill_cap";
    dayHits.backfill += 1;
    dayHits.usd += 0.04;
    return null;
  }
  if (dayHits.global >= globalCap) return "global_cap";
  if (userId) {
    const used = dayHits.users.get(userId) ?? 0;
    if (used >= userCap) return "user_daily_cap";
    dayHits.users.set(userId, used + 1);
  }
  dayHits.global += 1;
  dayHits.usd += 0.04;
  return null;
}

export async function lookupHorsePublic(
  query: HorseLookupQuery,
  options: {
    ownerHorseId?: string | null;
    userId?: string | null;
    trigger?: "fill" | "create" | "page_view" | "backfill" | "manual";
    retired?: boolean;
    skipCache?: boolean;
  } = {},
): Promise<HorsePublicLookupResult> {
  const started = Date.now();
  const trigger = options.trigger ?? "manual";
  const fail = async (reason: string): Promise<HorsePublicLookupResult> => {
    const result = { status: "error" as const, reason, facts: emptyFacts(), provider: "none" as const, cached: false };
    await recordRun({ ownerHorseId: options.ownerHorseId, userId: options.userId, trigger, status: "error", reason, provider: "none", durationMs: Date.now() - started });
    return result;
  };
  const name = query.name.trim();
  if (!name) return fail("horse_required");
  const key = cacheKey({ ...query, name });
  if (!options.skipCache) {
    const cached = await readCache(key);
    if (cached) {
      await recordRun({ ownerHorseId: options.ownerHorseId, userId: options.userId, trigger, status: cached.status, reason: cached.reason, provider: "cache", durationMs: Date.now() - started });
      return cached;
    }
  }
  sawPaymentRequired = null;
  const pending = inflight.get(key);
  if (pending) return pending;
  if (trigger === "backfill" && lookupProvidersPaymentRequired()) return fail("xai_http_402");
  if (trigger === "backfill" && geminiCircuitOpen() && xaiRateLimitedUntil > Date.now()) return fail("xai_http_429");
  if (trigger !== "backfill" && !takeUserMinute(options.userId ?? null)) return fail("user_minute_cap");
  const cap = takeDaily(options.userId ?? null, trigger === "backfill");
  if (cap) return fail(cap);
  if (trigger !== "backfill") {
    const budget = takeAiDailyBudget(options.userId ?? null);
    if (!budget.ok) return fail("ai_daily_budget");
  }

  const run = (async (): Promise<HorsePublicLookupResult> => {
    try {
      const topics = await Promise.all([
        researchTopic({ ...query, name }, "career"),
        researchTopic({ ...query, name }, "sales"),
        researchTopic({ ...query, name }, "catalog"),
        researchTopic({ ...query, name }, "profile"),
      ]);
      const notes: string[] = [];
      const citations: Citation[] = [];
      let provider: "gemini" | "xai" | "none" = "none";
      const errors: string[] = [];
      for (const topic of topics) {
        if ("error" in topic) {
          errors.push(topic.error);
          continue;
        }
        notes.push(topic.text);
        provider = topic.provider;
        for (const citation of topic.citations) {
          if (!citations.some((row) => row.url === citation.url)) citations.push(citation);
        }
      }
      const paymentRequired = errors.find((reason) => reason === "xai_http_402" || reason === "gemini_http_402");
      if (paymentRequired) return fail(paymentRequired);
      if (!notes.length) {
        const reason = errors.includes("timeout") ? "timeout" : errors[0] || "lookup_failed";
        return fail(reason);
      }
      const extracted = await extractFacts({ ...query, name }, notes.join("\n\n"), citations);
      if (extracted.payment) return fail(extracted.payment);
      const parsed = extracted.facts;
      if (!parsed) return fail("json_parse_failed");
      const facts = mergeGrounding(parsed, citations);
      const matched = identityMatches({ ...query, name }, facts);
      const judged = lookupStatus(facts, matched || !facts.identity.name);
      const status = matched || !query.sire ? judged.status : "not_found";
      const result: HorsePublicLookupResult = {
        status: status === "not_found" && factsUseful(facts) && matched ? "partial" : status,
        reason: judged.reason,
        facts: matched || !query.sire ? facts : emptyFacts(),
        provider,
        cached: false,
      };
      if (result.status !== "error") await writeCache(key, options.ownerHorseId ?? null, result, !!options.retired);
      await recordRun({
        ownerHorseId: options.ownerHorseId,
        userId: options.userId,
        trigger,
        status: result.status,
        reason: result.reason,
        provider,
        durationMs: Date.now() - started,
      });
      return result;
    } catch (error) {
      return fail(aborted(error) ? "timeout" : "lookup_failed");
    }
  })().finally(() => inflight.delete(key));

  inflight.set(key, run);
  return run;
}

export function lookupHealthCounts() {
  rollDay();
  return { day: dayHits.day, global: dayHits.global, backfill: dayHits.backfill, usd: dayHits.usd };
}
