/**
 * Private "Look up my horse": owner-initiated Gemini with Google Search grounding.
 * The grounded answer is returned unmodified to the requesting user only.
 * Search Suggestions HTML and source links are passed through as Google sent them.
 * Source URLs are the original destinations: no redirect, interstitial, or click tracking.
 * Grounded text is never parsed into fields or candidate cards, stored, cached,
 * logged, or written onto a horse profile. Usage records only that a lookup
 * happened and its estimated cost.
 *
 * Uses GEMINI_API_KEY, then GEMINI_HORSE_SEARCH_MODEL, else GEMINI_MODEL, else
 * gemini-3.8-flash. A 404 on that default tries gemini-3.5-flash-lite once.
 * Tests stay offline unless a fetch stub is installed.
 */
import { estimateLookupUsd } from "./claimGameDamGemini";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 40_000;
const DEFAULT_USER_DAILY_CAP = 10;
const DEFAULT_GLOBAL_DAILY_CAP = 200;

export type HorseLookupFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type HorseLookupRequest = {
  name: string;
  sire: string;
  dam: string;
};

export type HorseLookupSource = {
  url: string;
  title: string | null;
};

export type HorseLookupResult = {
  text: string;
  searchSuggestionsHtml: string;
  sources: HorseLookupSource[];
};

export type HorseLookupUsage = {
  lookups: number;
  estimatedUsd: number;
  day: string;
};

type DayCount = { day: string; count: number };

let fetcher: HorseLookupFetch | null = null;
const spend = {
  gemini: { day: "", count: 0 } as DayCount,
  users: new Map<string, DayCount>(),
};
const usage = {
  day: "",
  lookups: 0,
  estimatedUsd: 0,
};

export function setHorseLookupFetch(fn: HorseLookupFetch | null) {
  fetcher = fn;
}

export function resetHorseLookupSpendForTests() {
  if (process.env.NODE_ENV !== "test") return;
  spend.gemini = { day: "", count: 0 };
  spend.users.clear();
  usage.day = "";
  usage.lookups = 0;
  usage.estimatedUsd = 0;
}

export function horseLookupUsage(): HorseLookupUsage {
  rollUsage();
  return { lookups: usage.lookups, estimatedUsd: usage.estimatedUsd, day: usage.day };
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
  const raw = Number(process.env.HORSE_LOOKUP_GEMINI_TIMEOUT_MS);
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

function rollUsage(now = Date.now()) {
  const day = utcDay(now);
  if (usage.day !== day) {
    usage.day = day;
    usage.lookups = 0;
    usage.estimatedUsd = 0;
  }
}

function takeProvider() {
  const limit = envCount("HORSE_LOOKUP_GLOBAL_DAILY_CAP", DEFAULT_GLOBAL_DAILY_CAP);
  if (limit <= 0) return false;
  const counter = roll(spend.gemini);
  if (counter.count >= limit) return false;
  counter.count += 1;
  return true;
}

function takeUserSlot(userId: string) {
  const limit = envCount("HORSE_LOOKUP_USER_DAILY_CAP", DEFAULT_USER_DAILY_CAP);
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

function clip(value: unknown, max: number) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function parseHorseLookupBody(body: unknown): { ok: true; value: HorseLookupRequest } | { ok: false; error: string } {
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const name = clip(raw.name, 80);
  if (!name) return { ok: false, error: "Enter the horse's name." };
  return { ok: true, value: { name, sire: clip(raw.sire, 80), dam: clip(raw.dam, 80) } };
}

function lookupPrompt(input: HorseLookupRequest) {
  const lines = [
    "Look up this horse using Google Search.",
    `Horse name: ${input.name}.`,
  ];
  if (input.sire) lines.push(`Sire: ${input.sire}.`);
  if (input.dam) lines.push(`Dam: ${input.dam}.`);
  lines.push("Report what the search results show.");
  lines.push("If results conflict or more than one horse matches, say so.");
  lines.push("Do not invent facts that are not in the search results.");
  return lines.join(" ");
}

function candidateList(body: Record<string, unknown>) {
  return Array.isArray(body.candidates) ? body.candidates : [];
}

function groundingMetaOf(candidate: unknown) {
  if (!candidate || typeof candidate !== "object") return null;
  const meta = (candidate as { groundingMetadata?: unknown }).groundingMetadata;
  return meta && typeof meta === "object" ? (meta as Record<string, unknown>) : null;
}

/** Visible model text, unmodified. Thought parts are omitted because they are not the grounded answer. */
function groundedText(body: Record<string, unknown>) {
  const texts: string[] = [];
  for (const candidate of candidateList(body)) {
    if (!candidate || typeof candidate !== "object") continue;
    const content = (candidate as { content?: { parts?: unknown } }).content;
    const parts = Array.isArray(content?.parts) ? content!.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if ((part as { thought?: unknown }).thought) continue;
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") texts.push(text);
    }
  }
  return texts.join("");
}

function searchSuggestionsHtml(body: Record<string, unknown>) {
  for (const candidate of candidateList(body)) {
    const meta = groundingMetaOf(candidate);
    const entry = meta?.searchEntryPoint;
    if (!entry || typeof entry !== "object") continue;
    const html = (entry as { renderedContent?: unknown }).renderedContent;
    if (typeof html === "string") return html;
  }
  return "";
}

function sourceLinks(body: Record<string, unknown>): HorseLookupSource[] {
  const sources: HorseLookupSource[] = [];
  const seen = new Set<string>();
  for (const candidate of candidateList(body)) {
    const chunks = groundingMetaOf(candidate)?.groundingChunks;
    if (!Array.isArray(chunks)) continue;
    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== "object") continue;
      const record = chunk as Record<string, unknown>;
      const web = record.web && typeof record.web === "object" ? (record.web as Record<string, unknown>) : null;
      const url = typeof web?.uri === "string" ? web.uri : typeof web?.url === "string" ? web.url : "";
      if (!/^https:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      const title = typeof web?.title === "string" && web.title.trim() ? web.title : null;
      sources.push({ url, title });
    }
  }
  return sources;
}

function usageFromBody(body: Record<string, unknown>) {
  const meta = body.usageMetadata && typeof body.usageMetadata === "object" ? (body.usageMetadata as Record<string, unknown>) : {};
  const inputTokens = Number(meta.promptTokenCount ?? 0) || 0;
  const outputTokens = (Number(meta.candidatesTokenCount ?? 0) || 0) + (Number(meta.thoughtsTokenCount ?? 0) || 0);
  let groundingQueries = 0;
  for (const candidate of candidateList(body)) {
    const queries = groundingMetaOf(candidate)?.webSearchQueries;
    if (Array.isArray(queries)) groundingQueries += queries.length;
  }
  if (!groundingQueries) {
    for (const candidate of candidateList(body)) {
      const chunks = groundingMetaOf(candidate)?.groundingChunks;
      if (Array.isArray(chunks) && chunks.length) {
        groundingQueries = 1;
        break;
      }
    }
  }
  return estimateLookupUsd({ inputTokens, outputTokens, groundingQueries });
}

function recordUsage(estimatedUsd: number) {
  rollUsage();
  usage.lookups += 1;
  usage.estimatedUsd = Math.round((usage.estimatedUsd + estimatedUsd) * 1_000_000) / 1_000_000;
  console.info("[horse-lookup] lookup recorded", { lookups: usage.lookups, estimatedUsd: usage.estimatedUsd, day: usage.day });
}

async function callGemini(model: string, prompt: string, key: string, signal: AbortSignal) {
  const send = fetcher ?? fetch;
  return send(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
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
      generationConfig: { maxOutputTokens: 8192 },
    }),
  });
}

export class HorseLookupError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function lookupHorseForOwner(userId: string, input: HorseLookupRequest): Promise<HorseLookupResult> {
  if (process.env.NODE_ENV === "test" && !fetcher) {
    throw new HorseLookupError(503, "horse_lookup_unavailable", "Horse lookup isn't ready yet.");
  }
  const key = geminiKey();
  if (!key) throw new HorseLookupError(503, "horse_lookup_unavailable", "Horse lookup isn't ready yet.");
  if (!takeUserSlot(userId)) throw new HorseLookupError(429, "horse_lookup_user_cap", "You've used today's horse lookups. Try again tomorrow.");
  if (!takeProvider()) throw new HorseLookupError(429, "horse_lookup_global_cap", "Horse lookup is at today's limit. Try again tomorrow.");

  const prompt = lookupPrompt(input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  try {
    const models = [geminiModel()];
    if (!explicitGeminiModel() && models[0] === DEFAULT_GEMINI_MODEL) models.push(GEMINI_NOT_FOUND_FALLBACK);
    let lastStatus = 0;
    for (const model of models) {
      const response = await callGemini(model, prompt, key, controller.signal);
      lastStatus = response.status;
      if (response.status === 404 && model !== models[models.length - 1]) continue;
      if (!response.ok) throw new HorseLookupError(503, "horse_lookup_unavailable", "Horse lookup isn't ready yet.");
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HorseLookupError(503, "horse_lookup_unavailable", "Horse lookup isn't ready yet.");
      recordUsage(usageFromBody(body));
      return {
        text: groundedText(body),
        searchSuggestionsHtml: searchSuggestionsHtml(body),
        sources: sourceLinks(body),
      };
    }
    throw new HorseLookupError(503, "horse_lookup_unavailable", lastStatus ? "Horse lookup isn't ready yet." : "Horse lookup isn't ready yet.");
  } catch (error) {
    if (error instanceof HorseLookupError) throw error;
    throw new HorseLookupError(503, "horse_lookup_unavailable", "Horse lookup isn't ready yet.");
  } finally {
    clearTimeout(timer);
  }
}
