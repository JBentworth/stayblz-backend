import { AsyncLocalStorage } from "node:async_hooks";
import { BillingError } from "./billing/errors";
import { withAcquireTimeout, withDatabaseDeadline } from "./dbGate";
import { isDatabaseBusy } from "./dbBusy";
import { aiConnection } from "./stayblzAiEngine";
import { webSearchEnabled } from "./stayblzAiSearch";
import {
  horseWebComplimentary,
  horseWebUnbilled,
  noteHorseWebBillingExemption,
  horseWebLiveDecision,
  horseWebPriceCents,
  horseWebReturnTo,
  recordHorseWebLookupCharge,
  type HorseWebActor,
  type HorseWebBillingMeta,
} from "./horseWebBilling";
import {
  classifyLiveLookupFailure,
  liveLookupUnavailable,
  type LiveLookupProviderFailure,
} from "./liveLookupFailure";

export type { HorseWebActor, HorseWebBillingMeta };

/**
 * Live public web search for one horse profile.
 * Gemini Google Search grounding runs first when GEMINI_API_KEY is set.
 * The model is GEMINI_HORSE_SEARCH_MODEL, else GEMINI_MODEL, else gemini-3.8-flash.
 * A 404 on that default tries gemini-3.5-flash-lite once. An override is not replaced.
 * xAI live web_search is the fallback. Equibase public pages are allowed.
 * A timeout, a missing key, or invalid JSON returns nothing.
 * Test mode stays offline unless STAYBLZ_AI_WEB_SEARCH is exactly on and fetch is mocked.
 *
 * Spend guards: a per-horse result cache (HORSE_WEB_CACHE_TTL_MS, default 24h; empty
 * results stay for 2h), one in-flight search per horse, a per-user daily live lookup
 * cap (HORSE_WEB_USER_DAILY_CAP, default 25), and global daily caps on Gemini
 * (HORSE_WEB_GEMINI_DAILY_CAP, default 500) and paid xAI (HORSE_WEB_XAI_DAILY_CAP,
 * default 50; 0 turns the paid fallback off). Caps roll over at UTC midnight.
 * A cache hit is not a live call. When billing is set, a live call for a regular
 * member waits for a card and a stored Stayblz price approval, then records one charge.
 */

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_XAI_TIMEOUT_MS = 10_000;
const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";

export type HorseWebQuery = {
  name: string;
  breed?: string | null;
  sire?: string | null;
  dam?: string | null;
  foalingYear?: number | null;
  sex?: string | null;
  color?: string | null;
  registrationNumber?: string | null;
};

export type HorseWebSkipReason = "user_daily_cap" | "provider_daily_cap";

export type HorseWebLookupOptions = {
  userId?: string | null;
  actor?: HorseWebActor | null;
  stableId?: string | null;
  /** require: stop with 402 before a live call. skip: leave the live call out. */
  billing?: "require" | "skip";
  returnTo?: string | null;
  /** Caps Gemini and xAI for this lookup. lookup-public uses the remaining AI Fill budget. */
  timeoutMs?: number;
};

const timeoutOverride = new AsyncLocalStorage<number>();

export type HorseWebRace = {
  date: string | null;
  track: string | null;
  race: string | null;
  finish: number | null;
  speedFigure: string | null;
  chartUrl: string | null;
};

export type HorseWebLink = { label: string; url: string };

export type HorseWebProfile = {
  used: boolean;
  breed: string | null;
  sex: string | null;
  color: string | null;
  foalingDate: string | null;
  foalingYear: number | null;
  foaledIn: string | null;
  breeder: string | null;
  equibaseRefNo: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  registrationNumber: string | null;
  sireNotes: string | null;
  owner: string | null;
  trainer: string | null;
  jockey: string | null;
  careerStarts: number | null;
  careerWins: number | null;
  careerSeconds: number | null;
  careerThirds: number | null;
  careerEarnings: string | null;
  peakSpeedFigure: string | null;
  seasonSummary: string | null;
  raceHistory: HorseWebRace[];
  suggestedBio: string | null;
  referenceLinks: HorseWebLink[];
  sources: string[];
  searchSource: "gemini" | "xai" | null;
  skippedReason: HorseWebSkipReason | null;
  transient: boolean;
  liveLookupUnavailable: boolean;
  providerFailures: LiveLookupProviderFailure[];
  webLookupBilling?: HorseWebBillingMeta | null;
};

const EMPTY: HorseWebProfile = {
  used: false,
  breed: null,
  sex: null,
  color: null,
  foalingDate: null,
  foalingYear: null,
  foaledIn: null,
  breeder: null,
  equibaseRefNo: null,
  sire: null,
  dam: null,
  damSire: null,
  registrationNumber: null,
  sireNotes: null,
  owner: null,
  trainer: null,
  jockey: null,
  careerStarts: null,
  careerWins: null,
  careerSeconds: null,
  careerThirds: null,
  careerEarnings: null,
  peakSpeedFigure: null,
  seasonSummary: null,
  raceHistory: [],
  suggestedBio: null,
  referenceLinks: [],
  sources: [],
  searchSource: null,
  skippedReason: null,
  transient: false,
  liveLookupUnavailable: false,
  providerFailures: [],
  webLookupBilling: null,
};

function timeoutMs() {
  const over = timeoutOverride.getStore();
  if (over) return over;
  const raw = Number(process.env.HORSE_WEB_ENRICH_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 120_000 ? raw : DEFAULT_TIMEOUT_MS;
}

function xaiTimeoutMs() {
  const over = timeoutOverride.getStore();
  if (over) return over;
  const raw = Number(process.env.HORSE_WEB_XAI_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 50 && raw <= 120_000) return raw;
  const shared = Number(process.env.HORSE_WEB_ENRICH_TIMEOUT_MS);
  if (Number.isFinite(shared) && shared >= 50 && shared <= 120_000) return shared;
  return DEFAULT_XAI_TIMEOUT_MS;
}

function searchAllowed() {
  const flag = (process.env.STAYBLZ_AI_WEB_SEARCH ?? "").trim().toLowerCase();
  if (flag === "off") return false;
  if (process.env.NODE_ENV === "test" && flag !== "on") return false;
  return true;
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

function xaiWebModel(model: string) {
  const chosen = (process.env.STAYBLZ_AI_WEB_SEARCH_MODEL ?? "").trim();
  if (chosen) return chosen;
  return model.startsWith("grok-3") ? "grok-4-fast-non-reasoning" : model;
}

function warnStatus(provider: string, status: number, model?: string) {
  const which = model ? ` for ${model}` : "";
  console.warn(`[horse-web] ${provider} search returned HTTP ${status}${which}`);
}

function aborted(error: unknown) {
  return !!error && typeof error === "object" && (error as { name?: string }).name === "AbortError";
}

function text(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function whole(value: unknown, max: number) {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : null;
  return n != null && Number.isInteger(n) && n >= 0 && n <= max ? n : null;
}

function yearOf(value: unknown) {
  const year = whole(value, 2100);
  return year && year >= 1950 ? year : null;
}

function httpsUrl(value: unknown) {
  const url = text(value, 300);
  return url && /^https:\/\//i.test(url) ? url : null;
}

function outputText(body: Record<string, unknown>) {
  if (typeof body.output_text === "string" && body.output_text.trim()) return body.output_text;
  const output = Array.isArray(body.output) ? body.output : [];
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as { content?: unknown }).content;
    if (typeof content === "string") parts.push(content);
    if (Array.isArray(content)) {
      for (const piece of content) {
        if (piece && typeof piece === "object" && typeof (piece as { text?: unknown }).text === "string") parts.push(String((piece as { text: string }).text));
      }
    }
  }
  return parts.join(" ").trim();
}

function parseJson(raw: string) {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function raceOf(value: unknown): HorseWebRace | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const date = text(row.date, 10);
  const track = text(row.track, 80);
  const race = text(row.race ?? row.raceName, 120);
  const finish = whole(row.finish, 40);
  if (!date && !track && !race && finish == null) return null;
  return {
    date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : date,
    track,
    race,
    finish,
    speedFigure: text(row.speedFigure, 20),
    chartUrl: httpsUrl(row.chartUrl),
  };
}

function linksOf(value: unknown) {
  const links: HorseWebLink[] = [];
  if (!Array.isArray(value)) return links;
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const url = httpsUrl((item as { url?: unknown }).url);
    const label = text((item as { label?: unknown }).label, 80) || "Public page";
    if (!url || links.some((link) => link.url === url)) continue;
    links.push({ label, url });
    if (links.length >= 8) break;
  }
  return links;
}

export function parseHorseWebProfile(raw: string): HorseWebProfile | null {
  const parsed = parseJson(raw);
  if (!parsed) return null;
  const races = Array.isArray(parsed.raceHistory) ? parsed.raceHistory.map(raceOf).filter((row): row is HorseWebRace => !!row).slice(0, 20) : [];
  const links = linksOf(parsed.referenceLinks);
  const sources = Array.isArray(parsed.sources)
    ? parsed.sources.map((item) => text(item, 80)).filter((item): item is string => !!item).slice(0, 8)
    : [];
  return {
    used: true,
    breed: text(parsed.breed, 60),
    sex: text(parsed.sex, 40),
    color: text(parsed.color, 40),
    foalingDate: text(parsed.foalingDate, 10),
    foalingYear: yearOf(parsed.foalingYear ?? parsed.foaledYear),
    foaledIn: text(parsed.foaledIn, 80),
    breeder: text(parsed.breeder, 80),
    equibaseRefNo: text(parsed.equibaseRefNo, 40),
    sire: text(parsed.sire, 80),
    dam: text(parsed.dam, 80),
    damSire: text(parsed.damSire ?? parsed.damsire, 80),
    registrationNumber: text(parsed.registrationNumber ?? parsed.registration_number ?? parsed.registration, 40),
    sireNotes: text(parsed.sireNotes, 240),
    owner: text(parsed.owner, 80),
    trainer: text(parsed.trainer, 80),
    jockey: text(parsed.jockey, 80),
    careerStarts: whole(parsed.careerStarts, 500),
    careerWins: whole(parsed.careerWins, 500),
    careerSeconds: whole(parsed.careerSeconds, 500),
    careerThirds: whole(parsed.careerThirds, 500),
    careerEarnings: text(parsed.careerEarnings, 40),
    peakSpeedFigure: text(parsed.peakSpeedFigure, 20),
    seasonSummary: text(parsed.seasonSummary, 240),
    raceHistory: races,
    suggestedBio: text(parsed.suggestedBio, 1200),
    referenceLinks: links,
    sources: sources.length ? sources : links.map((link) => link.label),
    searchSource: null,
    skippedReason: null,
    transient: false,
    liveLookupUnavailable: false,
    providerFailures: [],
  };
}

function mergeLinks(primary: HorseWebLink[], extra: HorseWebLink[]) {
  const links = [...primary];
  for (const link of extra) {
    if (links.some((have) => have.url === link.url)) continue;
    links.push(link);
    if (links.length >= 8) break;
  }
  return links;
}

function profileUseful(profile: HorseWebProfile) {
  if (profile.referenceLinks.length || profile.raceHistory.length || profile.suggestedBio) return true;
  const values = [
    profile.breed, profile.sex, profile.color, profile.foalingDate, profile.foaledIn, profile.breeder, profile.equibaseRefNo,
    profile.sire, profile.dam, profile.damSire, profile.registrationNumber, profile.sireNotes, profile.owner, profile.trainer, profile.jockey,
    profile.careerEarnings, profile.peakSpeedFigure, profile.seasonSummary,
  ];
  if (values.some((value) => !!value)) return true;
  return profile.foalingYear != null || profile.careerStarts != null || profile.careerWins != null || profile.careerSeconds != null || profile.careerThirds != null;
}

function groundingLinks(body: Record<string, unknown>) {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = candidates[0];
  if (!first || typeof first !== "object") return [] as HorseWebLink[];
  const meta = (first as { groundingMetadata?: unknown }).groundingMetadata;
  if (!meta || typeof meta !== "object") return [] as HorseWebLink[];
  const chunks = (meta as { groundingChunks?: unknown }).groundingChunks;
  if (!Array.isArray(chunks)) return [] as HorseWebLink[];
  const links: HorseWebLink[] = [];
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue;
    const record = chunk as Record<string, unknown>;
    const web = record.web && typeof record.web === "object" ? (record.web as Record<string, unknown>) : record;
    const url = httpsUrl(web.uri ?? web.url);
    if (!url || links.some((link) => link.url === url)) continue;
    links.push({ label: text(web.title, 80) || "Public page", url });
    if (links.length >= 8) break;
  }
  return links;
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

function noteSource(profile: HorseWebProfile, source: "gemini" | "xai", note: string) {
  profile.searchSource = source;
  profile.used = true;
  if (note && !profile.sources.includes(note)) profile.sources = [...profile.sources, note].slice(0, 8);
  return profile;
}

function promptFor(query: HorseWebQuery, name: string) {
  return [
    `Find the public profile for the racehorse named ${name}.`,
    query.breed ? `Breed: ${query.breed}.` : "",
    query.sire ? `Sire: ${query.sire}.` : "",
    query.dam ? `Dam: ${query.dam}.` : "",
    query.foalingYear ? `Foaling year: ${query.foalingYear}.` : "",
    query.sex ? `Sex: ${query.sex}.` : "",
    query.color ? `Color: ${query.color}.` : "",
    "Search the open web, including Equibase, AQHA, The Jockey Club, PedigreeQuery, BloodHorse, stud farm pages, auction catalogs, race charts, and news.",
    "Use public pages only. Do not bypass a login, captcha, or robots restriction.",
    "Minor spelling variations or typos in a typed sire still count as the same horse. Return the official published sire spelling.",
    "Return JSON only with these keys: breed, sex, color, foalingDate, foalingYear, foaledIn, breeder, equibaseRefNo, sire, dam, damSire, registrationNumber, sireNotes, owner, trainer, jockey, careerStarts, careerWins, careerSeconds, careerThirds, careerEarnings, peakSpeedFigure, seasonSummary, raceHistory, suggestedBio, referenceLinks, sources.",
    "registrationNumber is the published registry number only, with no AQHA/QH/# labels.",
    "raceHistory is [{ date, track, race, finish, speedFigure, chartUrl }]. referenceLinks is [{ label, url }].",
    "Copy a fact only when a public page you actually found published it. Leave every unknown field null or empty. Do not invent a pedigree, a result, earnings, a speed figure, or a URL.",
  ]
    .filter(Boolean)
    .join(" ");
}

function profileFromModel(raw: string, grounded: HorseWebLink[]) {
  const pieces = raw ? [raw] : [];
  let parsed: HorseWebProfile | null = null;
  for (const piece of pieces) {
    const next = parseHorseWebProfile(piece);
    if (next && profileUseful(next)) {
      parsed = next;
      break;
    }
    parsed = parsed ?? next;
  }
  if (!parsed && !grounded.length) return null;
  const profile = parsed ?? { ...EMPTY, used: true };
  profile.referenceLinks = mergeLinks(profile.referenceLinks, grounded);
  const titles = grounded.map((link) => link.label).filter((label) => label && label !== "Public page");
  profile.sources = [...new Set([...profile.sources, ...titles])].slice(0, 8);
  return profileUseful(profile) ? profile : null;
}

async function callGemini(model: string, prompt: string, signal: AbortSignal, key: string): Promise<{ status: number; profile: HorseWebProfile }> {
  const endpoint = new URL(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`);
  const response = await fetch(endpoint, {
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
    }),
  });
  if (!response.ok) {
    warnStatus("Gemini", response.status, model);
    return { status: response.status, profile: EMPTY };
  }
  const body = (await response.json()) as Record<string, unknown>;
  const texts = geminiTexts(body);
  let profile = profileFromModel(texts.join("\n"), groundingLinks(body));
  if (!profile) {
    for (const piece of texts) {
      profile = profileFromModel(piece, groundingLinks(body));
      if (profile) break;
    }
  }
  return { status: response.status, profile: profile ? noteSource(profile, "gemini", "Google Search") : EMPTY };
}

type ProviderSearch = { profile: HorseWebProfile; failed: boolean; status: number | null; timedOut: boolean };

function providerFailure(provider: "gemini" | "xai", status: number | null, timedOut: boolean, reason: string): LiveLookupProviderFailure {
  const classified = classifyLiveLookupFailure({ status, timedOut, reason });
  return { provider, reason, code: classified ?? "provider_error" };
}

async function withProviderTimeout<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function searchGemini(prompt: string): Promise<ProviderSearch> {
  const key = geminiKey();
  if (!key) return { profile: EMPTY, failed: true, status: null, timedOut: false };
  try {
    return await withProviderTimeout(timeoutMs(), async (signal) => {
      const model = geminiModel();
      const first = await callGemini(model, prompt, signal, key);
      if (first.profile.used) return { profile: first.profile, failed: false, status: first.status, timedOut: false };
      if (first.status === 404 && !explicitGeminiModel() && model !== GEMINI_NOT_FOUND_FALLBACK) {
        const second = await callGemini(GEMINI_NOT_FOUND_FALLBACK, prompt, signal, key);
        if (second.profile.used) return { profile: second.profile, failed: false, status: second.status, timedOut: false };
        if (second.status !== 200) return { profile: EMPTY, failed: true, status: second.status, timedOut: second.status === 408 };
      }
      if (first.status !== 200) return { profile: EMPTY, failed: true, status: first.status, timedOut: first.status === 408 };
      return { profile: EMPTY, failed: false, status: first.status, timedOut: false };
    });
  } catch (error) {
    const timedOut = aborted(error);
    warnStatus("Gemini", timedOut ? 408 : 0);
    return { profile: EMPTY, failed: true, status: timedOut ? 408 : null, timedOut };
  }
}

async function searchXai(prompt: string): Promise<ProviderSearch> {
  if (!webSearchEnabled()) return { profile: EMPTY, failed: true, status: null, timedOut: false };
  const connection = aiConnection();
  if (!connection) return { profile: EMPTY, failed: true, status: null, timedOut: false };
  try {
    return await withProviderTimeout(xaiTimeoutMs(), async (signal) => {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: "POST",
        signal,
        headers: {
          Authorization: `Bearer ${connection.apiKey}`,
          "Content-Type": "application/json",
          "User-Agent": "StayblzAI/1.0",
        },
        body: JSON.stringify({
          model: xaiWebModel(connection.model),
          input: prompt,
          tools: [{ type: "web_search" }],
        }),
      });
      if (!response.ok) {
        warnStatus("xAI", response.status);
        return { profile: EMPTY, failed: true, status: response.status, timedOut: response.status === 408 };
      }
      const body = (await response.json()) as Record<string, unknown>;
      const profile = profileFromModel(outputText(body), []);
      return { profile: profile ? noteSource(profile, "xai", "xAI web search") : EMPTY, failed: false, status: response.status, timedOut: false };
    });
  } catch (error) {
    const timedOut = aborted(error);
    warnStatus("xAI", timedOut ? 408 : 0);
    return { profile: EMPTY, failed: true, status: timedOut ? 408 : null, timedOut };
  }
}

const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const EMPTY_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const CACHE_MAX = 2000;
const USER_BUCKET_MAX = 5000;
const DEFAULT_USER_DAILY_CAP = 25;
const DEFAULT_GEMINI_DAILY_CAP = 500;
const DEFAULT_XAI_DAILY_CAP = 50;

type DayCount = { day: string; count: number };
type CacheEntry = { profile: HorseWebProfile; expires: number };

type LiveRun = { profile: HorseWebProfile; attempted: boolean; provider: "gemini" | "xai" | null };
type SharedRun = { profile: HorseWebProfile; billed: boolean };

const resultCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<SharedRun>>();
const spend = {
  gemini: { day: "", count: 0 } as DayCount,
  xai: { day: "", count: 0 } as DayCount,
  users: new Map<string, DayCount>(),
};

function blankProfile(
  skippedReason: HorseWebSkipReason | null = null,
  transient = false,
  providerFailures: LiveLookupProviderFailure[] = [],
): HorseWebProfile {
  return {
    ...EMPTY,
    raceHistory: [],
    referenceLinks: [],
    sources: [],
    skippedReason,
    transient,
    liveLookupUnavailable: liveLookupUnavailable(providerFailures),
    providerFailures,
  };
}

function cloneProfile(profile: HorseWebProfile): HorseWebProfile {
  return structuredClone(profile);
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

function envCount(name: string, fallback: number) {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function positiveTtl() {
  const ttl = envCount("HORSE_WEB_CACHE_TTL_MS", DEFAULT_CACHE_TTL_MS);
  return Math.min(ttl, 7 * DEFAULT_CACHE_TTL_MS);
}

function normalizePart(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return "";
  return value
    .replace(/['’.]/g, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, max);
}

function normalizeReg(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return "";
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 40);
}

/** Name plus breed, registration number, sire, and dam. Year, sex, and color stay out of the key. */
function cacheKey(query: HorseWebQuery) {
  const name = normalizePart(query.name, 80);
  if (!name) return null;
  return [name, normalizePart(query.breed, 60), normalizeReg(query.registrationNumber), normalizePart(query.sire, 80), normalizePart(query.dam, 80)].join("|");
}

function readCache(key: string) {
  const entry = resultCache.get(key);
  if (!entry) return null;
  if (entry.expires <= Date.now()) {
    resultCache.delete(key);
    return null;
  }
  resultCache.delete(key);
  resultCache.set(key, entry);
  return cloneProfile(entry.profile);
}

function writeCache(key: string, profile: HorseWebProfile) {
  if (profile.transient || profile.liveLookupUnavailable) return;
  const ttl = profile.used ? positiveTtl() : Math.min(EMPTY_CACHE_TTL_MS, positiveTtl());
  if (ttl <= 0) return;
  const stored = cloneProfile({ ...profile, skippedReason: null, webLookupBilling: null, transient: false, liveLookupUnavailable: false, providerFailures: [] });
  resultCache.delete(key);
  resultCache.set(key, { profile: stored, expires: Date.now() + ttl });
  while (resultCache.size > CACHE_MAX) {
    const oldest = resultCache.keys().next().value;
    if (oldest === undefined) break;
    resultCache.delete(oldest);
  }
}

function takeProvider(kind: "gemini" | "xai") {
  const limit = kind === "gemini" ? envCount("HORSE_WEB_GEMINI_DAILY_CAP", DEFAULT_GEMINI_DAILY_CAP) : envCount("HORSE_WEB_XAI_DAILY_CAP", DEFAULT_XAI_DAILY_CAP);
  if (limit <= 0) return false;
  const counter = roll(spend[kind]);
  if (counter.count >= limit) return false;
  counter.count += 1;
  return true;
}

function takeUserSlot(userId: string) {
  const limit = envCount("HORSE_WEB_USER_DAILY_CAP", DEFAULT_USER_DAILY_CAP);
  if (limit <= 0) return false;
  const existing = spend.users.get(userId);
  const counter = roll(existing ?? { day: "", count: 0 });
  if (counter.count >= limit) {
    spend.users.delete(userId);
    spend.users.set(userId, counter);
    return false;
  }
  counter.count += 1;
  spend.users.delete(userId);
  spend.users.set(userId, counter);
  while (spend.users.size > USER_BUCKET_MAX) {
    const oldest = spend.users.keys().next().value;
    if (oldest === undefined || oldest === userId) break;
    spend.users.delete(oldest);
  }
  return true;
}

function refundUserSlot(userId: string | null | undefined) {
  if (!userId) return;
  const counter = spend.users.get(userId);
  if (!counter || counter.count <= 0) return;
  counter.count -= 1;
}

function countToday(counter: DayCount | undefined) {
  if (!counter || counter.day !== utcDay()) return 0;
  return counter.count;
}

function providerOpen(kind: "gemini" | "xai") {
  const limit = kind === "gemini" ? envCount("HORSE_WEB_GEMINI_DAILY_CAP", DEFAULT_GEMINI_DAILY_CAP) : envCount("HORSE_WEB_XAI_DAILY_CAP", DEFAULT_XAI_DAILY_CAP);
  if (limit <= 0) return false;
  return countToday(spend[kind]) < limit;
}

function liveProviderOpen() {
  const gemini = !!geminiKey() && providerOpen("gemini");
  const xai = webSearchEnabled() && providerOpen("xai");
  return gemini || xai;
}

function userCapOpen(userId: string | null) {
  if (!userId) return true;
  const limit = envCount("HORSE_WEB_USER_DAILY_CAP", DEFAULT_USER_DAILY_CAP);
  if (limit <= 0) return false;
  return countToday(spend.users.get(userId)) < limit;
}

/** Clears cache, in-flight searches, and daily counters. No-op outside tests. */
export function resetHorseWebSpendForTests() {
  if (process.env.NODE_ENV !== "test") return;
  resultCache.clear();
  inflight.clear();
  spend.gemini = { day: "", count: 0 };
  spend.xai = { day: "", count: 0 };
  spend.users.clear();
}

/** Drop cached empty lookups so a previous transient miss cannot stick as "no public records". */
export function clearHorseWebEmptyCache() {
  for (const [key, entry] of resultCache) {
    if (!entry.profile.used) resultCache.delete(key);
  }
}

async function runLiveSearch(query: HorseWebQuery, name: string, key: string | null, userId: string | null): Promise<LiveRun> {
  const prompt = promptFor(query, name);
  let attempted = false;
  let provider: "gemini" | "xai" | null = null;
  let transient = false;
  const failures: LiveLookupProviderFailure[] = [];
  const finish = (profile: HorseWebProfile): LiveRun => ({
    profile: profile.skippedReason ? profile : cloneProfile(profile),
    attempted,
    provider: profile.searchSource ?? provider,
  });
  const remember = (profile: HorseWebProfile) => {
    if (key) writeCache(key, profile);
    return finish(profile);
  };
  try {
    if (geminiKey()) {
      if (takeProvider("gemini")) {
        attempted = true;
        provider = "gemini";
        const gemini = await searchGemini(prompt);
        if (gemini.profile.used) return remember(gemini.profile);
        if (gemini.failed) {
          transient = true;
          failures.push(providerFailure("gemini", gemini.status, gemini.timedOut, gemini.timedOut ? "Gemini timed out." : gemini.status ? `Gemini returned HTTP ${gemini.status}.` : "Gemini lookup failed."));
        }
      }
    }
    if (!webSearchEnabled() || !takeProvider("xai")) {
      if (!attempted) {
        refundUserSlot(userId);
        console.warn("[horse-web] skipped provider_daily_cap");
        return finish(blankProfile("provider_daily_cap", true, failures));
      }
      return remember(blankProfile(null, transient, failures));
    }
    attempted = true;
    provider = "xai";
    const found = await searchXai(prompt);
    if (found.profile.used) return remember(found.profile);
    if (found.failed) {
      transient = true;
      failures.push(providerFailure("xai", found.status, found.timedOut, found.timedOut ? "xAI timed out." : found.status ? `xAI returned HTTP ${found.status}.` : "xAI lookup failed."));
    }
    return remember(blankProfile(null, transient, failures));
  } catch {
    return remember(blankProfile(null, true, failures));
  }
}

function withBilling(profile: HorseWebProfile, billing: HorseWebBillingMeta): HorseWebProfile {
  const copy = cloneProfile(profile);
  copy.webLookupBilling = billing;
  return copy;
}

/** Search public pages for one horse. Unknown stays empty. Gemini first, then xAI. */
export async function searchPublicHorseProfile(query: HorseWebQuery, options?: HorseWebLookupOptions): Promise<HorseWebProfile> {
  const cap = options?.timeoutMs;
  if (cap && cap >= 50 && timeoutOverride.getStore() == null) {
    return timeoutOverride.run(Math.min(120_000, Math.floor(cap)), () => searchPublicHorseProfile(query, { ...options, timeoutMs: undefined }));
  }
  const actor = options?.actor ?? null;
  const complimentary = actor ? horseWebComplimentary(actor) : false;
  const unbilled = actor ? horseWebUnbilled(actor) : false;
  if (actor && unbilled) noteHorseWebBillingExemption(actor);
  const priceCents = horseWebPriceCents();
  const pack = (profile: HorseWebProfile, flags: { cached: boolean; billed: boolean }) =>
    withBilling(profile, { billed: flags.billed, priceCents, cached: flags.cached, complimentary });
  const name = text(query.name, 80);
  if (!name || !searchAllowed()) return pack(blankProfile(), { cached: false, billed: false });
  if (!geminiKey() && !webSearchEnabled()) return pack(blankProfile(), { cached: false, billed: false });
  const key = cacheKey({ ...query, name });
  if (key) {
    const cached = readCache(key);
    if (cached) return pack(cached, { cached: true, billed: false });
  }
  const userId = text(options?.userId ?? actor?.id, 80);
  const billing = options?.billing;
  if (billing && actor && !unbilled && userCapOpen(userId) && liveProviderOpen()) {
    try {
      await withAcquireTimeout(400, () => withDatabaseDeadline(2_000, () => horseWebLiveDecision(actor, options?.returnTo || horseWebReturnTo())));
    } catch (error) {
      if (billing === "skip" && error instanceof BillingError) return pack(blankProfile(), { cached: false, billed: false });
      if (isDatabaseBusy(error)) return pack(blankProfile(), { cached: false, billed: false });
      throw error;
    }
  }
  if (key) {
    const pending = inflight.get(key);
    if (pending) {
      const shared = await pending;
      return pack(shared.profile, { cached: true, billed: false });
    }
  }
  if (userId && !takeUserSlot(userId)) {
    console.warn("[horse-web] skipped user_daily_cap");
    return pack(blankProfile("user_daily_cap"), { cached: false, billed: false });
  }
  const billable = !!billing && !!actor && !unbilled;
  const stableId = options?.stableId ?? null;
  const run = (async (): Promise<SharedRun> => {
    const result = await runLiveSearch(query, name, key, userId);
    let billed = false;
    if (billable && result.attempted && result.provider && actor) {
      billed = await recordHorseWebLookupCharge({
        userId: actor.id,
        stableId,
        horseName: name,
        provider: result.provider,
        priceCents,
      });
    }
    return { profile: result.profile, billed };
  })().finally(() => {
    if (key) inflight.delete(key);
  });
  if (key) inflight.set(key, run);
  const mine = await run;
  return pack(mine.profile, { cached: false, billed: mine.billed });
}
