/**
 * Gemini Google Search lookup for one first dam's black type.
 * Uses the same key and model as horse web search: GEMINI_API_KEY, then
 * GEMINI_HORSE_SEARCH_MODEL, else GEMINI_MODEL, else gemini-3.8-flash.
 * A 404 on that default tries gemini-3.5-flash-lite once. The key stays in the header.
 * Tests stay offline unless a fetch stub is installed. Live Gemini is not called from tests.
 *
 * One dam per grounded call. A batch of 3–5 mares shares one search budget and mixes
 * citations, so identity and stakes finishes become unreliable. Grounding is billed
 * per search query, so one dam per call is the accurate choice and still cheap.
 */
import { blackTypeCredential, blackTypeKind, blackTypeRace, stakesFinishFromStart } from "./entriesEnrich";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 40_000;

/** Conservative billed rates used for the per-run cap. Token prices use the 2027 Gemini 3.8 Flash rates. */
export const DAM_LOOKUP_INPUT_USD_PER_MILLION = 1.5;
export const DAM_LOOKUP_OUTPUT_USD_PER_MILLION = 7.5;
export const DAM_LOOKUP_GROUNDING_USD = 0.014;
export const DAM_LOOKUP_RESERVE_QUERIES = 3;
export const DAM_LOOKUP_RESERVE_INPUT_TOKENS = 1_500;
export const DAM_LOOKUP_RESERVE_OUTPUT_TOKENS = 800;

export type DamGeminiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type DamLookupRace = {
  raceName: string;
  grade: string;
  finish: 1 | 2 | 3;
  country: string | null;
  track: string | null;
  sourceUrl: string;
  snippet: string;
};

export type DamLookupVerdict = {
  status: "true" | "false" | "unknown" | "transient";
  winner: boolean | null;
  placed: boolean | null;
  text: string | null;
  sourceUrls: string[];
  races: DamLookupRace[];
  reason: string;
};

export type DamGeminiUsage = {
  inputTokens: number;
  outputTokens: number;
  groundingQueries: number;
  estimatedUsd: number;
  model: string;
  httpStatus: number | null;
};

export type DamGeminiResult = DamLookupVerdict & {
  usage: DamGeminiUsage;
  raw: Record<string, unknown> | null;
  transient: boolean;
};

let fetcher: DamGeminiFetch | null = null;

export function setDamGeminiFetch(fn: DamGeminiFetch | null) {
  fetcher = fn;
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
  const raw = Number(process.env.CLAIM_GAME_DAM_GEMINI_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 120_000 ? raw : DEFAULT_TIMEOUT_MS;
}

function text(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function httpsUrl(value: unknown) {
  const url = text(value, 400);
  return url && /^https:\/\//i.test(url) ? url : null;
}

function finishOf(value: unknown): 1 | 2 | 3 | null {
  if (value === 1 || value === "1" || value === "1st" || value === "first") return 1;
  if (value === 2 || value === "2" || value === "2nd" || value === "second") return 2;
  if (value === 3 || value === "3" || value === "3rd" || value === "third") return 3;
  const raw = text(value, 20);
  if (!raw) return null;
  if (/^1(st)?$/i.test(raw) || /^won$/i.test(raw) || /^winner$/i.test(raw)) return 1;
  if (/^2(nd)?$/i.test(raw)) return 2;
  if (/^3(rd)?$/i.test(raw)) return 3;
  return null;
}

export function estimateLookupUsd(input: { inputTokens: number; outputTokens: number; groundingQueries: number }) {
  const tokens =
    (Math.max(0, input.inputTokens) * DAM_LOOKUP_INPUT_USD_PER_MILLION) / 1_000_000
    + (Math.max(0, input.outputTokens) * DAM_LOOKUP_OUTPUT_USD_PER_MILLION) / 1_000_000;
  const grounding = Math.max(0, input.groundingQueries) * DAM_LOOKUP_GROUNDING_USD;
  return Math.round((tokens + grounding) * 1_000_000) / 1_000_000;
}

/** Amount reserved before a call so the run stops before crossing the dollar cap. */
export function reservedLookupUsd() {
  return estimateLookupUsd({
    inputTokens: DAM_LOOKUP_RESERVE_INPUT_TOKENS,
    outputTokens: DAM_LOOKUP_RESERVE_OUTPUT_TOKENS,
    groundingQueries: DAM_LOOKUP_RESERVE_QUERIES,
  });
}

export function damsCoveredByBudget(usd: number) {
  const each = reservedLookupUsd();
  if (!(usd > 0) || !(each > 0)) return 0;
  return Math.floor(usd / each);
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

function raceOf(value: unknown): DamLookupRace | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const raceName = text(row.raceName ?? row.race_name ?? row.race, 160);
  const grade = text(row.grade ?? row.status ?? row.raceClass ?? row.race_class, 80) ?? "";
  const finish = finishOf(row.finish ?? row.finishPosition ?? row.position);
  const sourceUrl = httpsUrl(row.sourceUrl ?? row.source_url ?? row.url);
  const snippet = text(row.snippet ?? row.quote ?? row.evidence, 400);
  if (!raceName || !finish || !sourceUrl || !snippet) return null;
  return {
    raceName,
    grade,
    finish,
    country: text(row.country, 40),
    track: text(row.track, 80),
    sourceUrl,
    snippet,
  };
}

function urlsOf(value: unknown) {
  const urls: string[] = [];
  const list = Array.isArray(value) ? value : value ? [value] : [];
  for (const item of list) {
    const url = httpsUrl(typeof item === "string" ? item : item && typeof item === "object" ? (item as { url?: unknown }).url : null);
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

export function parseDamGeminiJson(raw: string, damName: string) {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== "object") return null;
  const root = parsed as Record<string, unknown>;
  const rows = Array.isArray(root.dams) ? root.dams : Array.isArray(parsed) ? parsed : [root];
  const wanted = damName.replace(/\s*\([A-Za-z]{2,3}\)\s*$/g, "").replace(/[^A-Za-z0-9]+/g, " ").trim().toLowerCase();
  let chosen: Record<string, unknown> | null = null;
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const name = text(row.name ?? row.dam ?? row.horse, 120);
    const key = name ? name.replace(/\s*\([A-Za-z]{2,3}\)\s*$/g, "").replace(/[^A-Za-z0-9]+/g, " ").trim().toLowerCase() : "";
    if (!chosen) chosen = row;
    if (key && key === wanted) {
      chosen = row;
      break;
    }
  }
  if (!chosen) return null;
  const races = (Array.isArray(chosen.races) ? chosen.races : Array.isArray(chosen.stakes) ? chosen.stakes : [])
    .map(raceOf)
    .filter((row): row is DamLookupRace => !!row);
  return {
    name: text(chosen.name ?? chosen.dam, 120),
    status: text(chosen.status ?? chosen.result, 40)?.toLowerCase() ?? null,
    races,
    sourceUrls: urlsOf(chosen.sourceUrls ?? chosen.source_urls ?? chosen.sources),
    snippet: text(chosen.snippet ?? chosen.evidence, 400),
  };
}

function verifiedRace(race: DamLookupRace) {
  const classified = blackTypeRace({
    raceName: `${race.raceName} ${race.grade}`.trim(),
    raceClass: race.grade || race.raceName,
    country: race.country,
    track: race.track,
  });
  if (classified !== "yes") return null;
  const line = stakesFinishFromStart(race.finish, race.grade || race.raceName, race.raceName, race.country ?? "us", race.track);
  const textLine = blackTypeCredential(line) ?? blackTypeCredential(`${race.finish === 1 ? "1st" : race.finish === 2 ? "2nd" : "3rd"} ${race.raceName}${race.grade ? ` ${race.grade}` : ""}`);
  if (!textLine) return null;
  const hay = `${race.snippet} ${race.raceName}`.toLowerCase();
  if (!hay.includes(race.raceName.toLowerCase().slice(0, 12))) return null;
  return { ...race, text: textLine };
}

/**
 * Mark true only after the cataloguing classifier accepts a cited 1st–3rd finish.
 * A sourced no-black-type answer can be stored as false. Anything else stays unknown.
 */
export function verifyDamLookup(parsed: ReturnType<typeof parseDamGeminiJson>, groundedUrls: string[]): DamLookupVerdict {
  if (!parsed) {
    return { status: "unknown", winner: null, placed: null, text: null, sourceUrls: groundedUrls.slice(0, 8), races: [], reason: "Gemini did not return usable JSON." };
  }
  const sourceUrls = [...new Set([...parsed.sourceUrls, ...parsed.races.map((race) => race.sourceUrl), ...groundedUrls])].slice(0, 8);
  const accepted = parsed.races.map(verifiedRace).filter((row): row is DamLookupRace & { text: string } => !!row);
  if (accepted.length) {
    const texts = [...new Set(accepted.map((row) => row.text))];
    const kind = blackTypeKind(texts.join("; "));
    return {
      status: "true",
      winner: accepted.some((row) => row.finish === 1) || kind?.winner === true,
      placed: accepted.some((row) => row.finish === 2 || row.finish === 3) || kind?.placed === true,
      text: texts.join("; ").slice(0, 400),
      sourceUrls,
      races: accepted,
      reason: "Cataloguing classifier accepted a cited stakes finish.",
    };
  }
  if (parsed.races.length) {
    return {
      status: "unknown",
      winner: null,
      placed: null,
      text: null,
      sourceUrls,
      races: parsed.races,
      reason: "Cited races did not pass the cataloguing classifier.",
    };
  }
  const noBlack = parsed.status === "no_black_type" || parsed.status === "false" || parsed.status === "none";
  if (noBlack && sourceUrls.length && (parsed.snippet || groundedUrls.length)) {
    return {
      status: "false",
      winner: false,
      placed: false,
      text: null,
      sourceUrls,
      races: [],
      reason: "A public page identified the mare and listed no qualifying stakes finish.",
    };
  }
  return {
    status: "unknown",
    winner: null,
    placed: null,
    text: null,
    sourceUrls,
    races: [],
    reason: "The answer was ambiguous or unverified.",
  };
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

function promptFor(dam: { name: string; sire?: string | null; foalingHint?: string | null }) {
  return [
    `Look up the race record of the Thoroughbred broodmare named ${dam.name}.`,
    dam.sire ? `Her sire is ${dam.sire}.` : "",
    dam.foalingHint ? `Identity hint: ${dam.foalingHint}.` : "",
    "Use Google Search. Prefer Equibase, PedigreeQuery, BloodHorse, Racing Post, catalog pages, and official track charts.",
    "Black type counts only for a graded, Group, or Listed race, or a qualifying North American open stakes, with a 1st, 2nd, or 3rd finish.",
    "Starter, novice, maiden, claiming, optional claiming, non-listed handicap or nursery, and virtual races do not count.",
    "Outside North America only Group or Listed counts.",
    "Return JSON only with keys: name, status, races, sourceUrls, snippet.",
    "status is black_type, no_black_type, or unknown.",
    "races is [{ raceName, grade, finish, country, track, sourceUrl, snippet }]. finish is 1, 2, or 3.",
    "Cite the exact stakes race name, grade or status, finish, and an https source URL plus a short snippet.",
    "If you cannot verify the mare or the finish, set status to unknown and leave races empty.",
    "Do not invent a race, a grade, a finish, or a URL.",
  ]
    .filter(Boolean)
    .join(" ");
}

async function callGemini(model: string, prompt: string, key: string, signal: AbortSignal) {
  const endpoint = `${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const send = fetcher ?? fetch;
  const response = await send(endpoint, {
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
  return response;
}

function emptyUsage(model: string, status: number | null): DamGeminiUsage {
  return { inputTokens: 0, outputTokens: 0, groundingQueries: 0, estimatedUsd: 0, model, httpStatus: status };
}

export async function lookupDamBlackType(dam: { name: string; sire?: string | null; foalingHint?: string | null }): Promise<DamGeminiResult> {
  const model = geminiModel();
  if (process.env.NODE_ENV === "test" && !fetcher) {
    return {
      status: "transient",
      winner: null,
      placed: null,
      text: null,
      sourceUrls: [],
      races: [],
      reason: "Tests do not call live Gemini.",
      usage: emptyUsage(model, null),
      raw: null,
      transient: true,
    };
  }
  const key = geminiKey();
  if (!key) {
    return {
      status: "transient",
      winner: null,
      placed: null,
      text: null,
      sourceUrls: [],
      races: [],
      reason: "GEMINI_API_KEY is not set.",
      usage: emptyUsage(model, null),
      raw: null,
      transient: true,
    };
  }

  const run = async (chosen: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs());
    try {
      const response = await callGemini(chosen, promptFor(dam), key, controller.signal);
      if (!response.ok) {
        return { status: response.status, body: null as Record<string, unknown> | null, model: chosen };
      }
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
      status: "transient",
      winner: null,
      placed: null,
      text: null,
      sourceUrls: [],
      races: [],
      reason: answer.status == null ? "Gemini request failed." : `Gemini returned HTTP ${answer.status}.`,
      usage: emptyUsage(answer.model, answer.status),
      raw: null,
      transient: true,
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
  const parsed = parseDamGeminiJson(geminiTexts(answer.body).join("\n"), dam.name);
  const verdict = verifyDamLookup(parsed, grounded);
  return {
    ...verdict,
    usage,
    raw: {
      parsed,
      grounded,
      model: answer.model,
    },
    transient: false,
  };
}

export function lookupAllowed() {
  if (process.env.NODE_ENV === "test" && !fetcher) return false;
  return !!geminiKey() || !!fetcher;
}
