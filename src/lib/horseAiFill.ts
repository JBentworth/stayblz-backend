/**
 * Gemini Google Search fill for the Add Horse form.
 * Used only on an explicit signed-in POST. Page views never call Gemini.
 * A field is kept only when the search grounded a public page and the horse
 * identity matches. Nothing is invented.
 *
 * Uses the same key and model as horse web search: GEMINI_API_KEY, then
 * GEMINI_HORSE_SEARCH_MODEL, else GEMINI_MODEL, else gemini-3.8-flash.
 * A 404 on that default tries gemini-3.5-flash-lite once. Tests stay offline
 * unless a fetch stub is installed.
 */
import { z } from "zod";
import {
  horseWebComplimentary,
  horseWebLiveDecision,
  horseWebPriceCents,
  horseWebReturnTo,
  recordHorseWebLookupCharge,
  type HorseWebActor,
  type HorseWebBillingMeta,
} from "./horseWebBilling";
import { estimateLookupUsd, type DamGeminiUsage } from "./claimGameDamGemini";
import { HORSE_STATUSES } from "./communityInput";
import { normalizeSex, stateCodeFromFoaledIn } from "./stayblzAiPublicFacts";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 40_000;
const DEFAULT_USER_DAILY_CAP = 10;
const DEFAULT_GEMINI_DAILY_CAP = 200;
const DEFAULT_RETURN_TO = "/account/horses?edit=new";
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const HORSE_AI_FILL_FIELDS = [
  "name",
  "breed",
  "sex",
  "foaledYear",
  "color",
  "sire",
  "dam",
  "damSire",
  "status",
  "trainer",
  "location",
  "stateBred",
  "inFoalTo",
  "coverDate",
  "description",
] as const;

export type HorseAiFillField = (typeof HORSE_AI_FILL_FIELDS)[number];

export type HorseAiFillFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type HorseAiFillProfile = {
  name: string | null;
  breed: string | null;
  sex: string | null;
  foaledYear: number | null;
  color: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  status: string | null;
  trainer: string | null;
  location: string | null;
  stateBred: string | null;
  inFoalTo: string | null;
  coverDate: string | null;
  description: string | null;
};

export type HorseAiFillMode = "registered" | "unregistered";

export type HorseAiFillRequest = {
  name: string;
  sire: string;
  dam: string;
  unregistered: boolean;
  breed: string | null;
  foaledYear: number | null;
  returnTo: string;
  mode: HorseAiFillMode;
};

export type HorseAiFillResult = {
  matched: boolean;
  partial: boolean;
  profile: HorseAiFillProfile;
  filledFields: HorseAiFillField[];
  missingFields: HorseAiFillField[];
  sources: string[];
  note: string | null;
  billing: HorseWebBillingMeta;
};

type DayCount = { day: string; count: number };

const requestSchema = z.object({
  name: z.string().max(80).optional(),
  sire: z.string().max(80).optional(),
  dam: z.string().max(80).optional(),
  unregistered: z.boolean().optional(),
  breed: z.string().max(60).optional(),
  foaledYear: z.union([z.number().int(), z.null()]).optional(),
  returnTo: z.string().max(200).optional(),
});

let fetcher: HorseAiFillFetch | null = null;
const spend = {
  gemini: { day: "", count: 0 } as DayCount,
  users: new Map<string, DayCount>(),
};

export function setHorseAiFillFetch(fn: HorseAiFillFetch | null) {
  fetcher = fn;
}

export function resetHorseAiFillSpendForTests() {
  if (process.env.NODE_ENV !== "test") return;
  spend.gemini = { day: "", count: 0 };
  spend.users.clear();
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
  const raw = Number(process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS);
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
  const limit = envCount("HORSE_AI_FILL_GEMINI_DAILY_CAP", DEFAULT_GEMINI_DAILY_CAP);
  if (limit <= 0) return false;
  const counter = roll(spend.gemini);
  if (counter.count >= limit) return false;
  counter.count += 1;
  return true;
}

function takeUserSlot(userId: string) {
  const limit = envCount("HORSE_AI_FILL_USER_DAILY_CAP", DEFAULT_USER_DAILY_CAP);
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

export function foldHorseName(value: string) {
  return value
    .replace(/\s*\([A-Za-z]{2,3}\)\s*$/g, "")
    .trim()
    .toLowerCase()
    .replace(/[''`´]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function horseNamesMatch(left: string | null | undefined, right: string | null | undefined) {
  if (!left || !right) return false;
  const a = foldHorseName(left);
  const b = foldHorseName(right);
  return !!a && a === b;
}

function clip(value: unknown, max: number): string | null {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function httpsUrl(value: unknown) {
  const url = clip(value, 400);
  return url && /^https:\/\//i.test(url) ? url : null;
}

function yearOf(value: unknown): number | null {
  const dated = typeof value === "string" ? /^(\d{4})(?:-\d{2}-\d{2})?$/.exec(value.trim()) : null;
  const n = typeof value === "number" ? value : dated ? Number(dated[1]) : null;
  if (n == null || !Number.isInteger(n)) return null;
  const thisYear = new Date().getUTCFullYear();
  return n >= 1980 && n <= thisYear ? n : null;
}

function nameOf(value: unknown, max = 80): string | null {
  const row = parentRecord(value);
  if (row) return clip(row.name ?? row.horseName ?? row.horse ?? row.sire ?? row.dam, max);
  return clip(value, max);
}

function coverDay(value: unknown): string | null {
  const raw = clip(value, 10);
  if (!raw || !DAY.test(raw)) return null;
  const parsed = Date.parse(`${raw}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== raw) return null;
  return raw;
}

function titleCase(value: string) {
  return value.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

function normalizeBreed(value: unknown): string | null {
  const raw = clip(value, 60);
  if (!raw) return null;
  const folded = foldHorseName(raw);
  if (folded === "qh" || folded === "quarter horse" || folded === "american quarter horse") return "Quarter Horse";
  if (folded === "tb" || folded === "thoroughbred") return "Thoroughbred";
  if (folded === "standardbred" || folded === "sb") return "Standardbred";
  if (folded === "arabian") return "Arabian";
  if (folded === "paint" || folded === "paint horse") return "Paint";
  if (folded === "appaloosa") return "Appaloosa";
  return titleCase(raw);
}

function normalizeColor(value: unknown): string | null {
  const raw = clip(value, 40);
  if (!raw) return null;
  return titleCase(raw.toLowerCase());
}

function normalizeStatus(value: unknown): string | null {
  const raw = clip(value, 40)?.toLowerCase().replace(/[\s-]+/g, "_") ?? "";
  if (!raw) return null;
  if ((HORSE_STATUSES as readonly string[]).includes(raw)) return raw;
  if (raw === "for_sale" || raw === "forsale") return "for_sale";
  if (raw === "broodmare" || raw === "stallion" || raw === "breeding_stock") return "breeding";
  if (raw === "in_training") return "training";
  if (raw === "laid_up" || raw === "injured") return "injured";
  return null;
}

function safeReturnTo(value: string | undefined) {
  const raw = (value ?? "").trim();
  if (raw.startsWith("/") && !raw.startsWith("//") && raw.length <= 200) return raw;
  return DEFAULT_RETURN_TO;
}

export function emptyHorseAiFillProfile(): HorseAiFillProfile {
  return {
    name: null,
    breed: null,
    sex: null,
    foaledYear: null,
    color: null,
    sire: null,
    dam: null,
    damSire: null,
    status: null,
    trainer: null,
    location: null,
    stateBred: null,
    inFoalTo: null,
    coverDate: null,
    description: null,
  };
}

function billingMeta(partial: Partial<HorseWebBillingMeta> & Pick<HorseWebBillingMeta, "cached" | "complimentary">): HorseWebBillingMeta {
  return {
    billed: partial.billed ?? false,
    priceCents: partial.priceCents ?? horseWebPriceCents(),
    cached: partial.cached,
    complimentary: partial.complimentary,
  };
}

function fieldFilled(profile: HorseAiFillProfile, field: HorseAiFillField) {
  const value = profile[field];
  return value !== null && value !== "";
}

function providedFields(input: HorseAiFillRequest): Set<HorseAiFillField> {
  const provided = new Set<HorseAiFillField>();
  if (input.name) provided.add("name");
  if (input.sire) provided.add("sire");
  if (input.dam) provided.add("dam");
  if (input.breed) provided.add("breed");
  if (input.foaledYear != null) provided.add("foaledYear");
  return provided;
}

function filledAndMissing(profile: HorseAiFillProfile, input: HorseAiFillRequest) {
  const provided = providedFields(input);
  const filledFields = HORSE_AI_FILL_FIELDS.filter((field) => fieldFilled(profile, field) && !provided.has(field));
  const missingFields = HORSE_AI_FILL_FIELDS.filter((field) => !fieldFilled(profile, field) && field !== "name");
  return { filledFields, missingFields };
}

function registeredPartial(profile: HorseAiFillProfile) {
  return !profile.breed || !profile.sex || profile.foaledYear == null || !profile.dam;
}

export function parseHorseAiFillBody(body: unknown): { ok: true; value: HorseAiFillRequest } | { ok: false; error: string } {
  const parsed = requestSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return { ok: false, error: "Check the horse details and try again." };
  }
  const name = clip(parsed.data.name, 80) ?? "";
  const sire = clip(parsed.data.sire, 80) ?? "";
  const dam = clip(parsed.data.dam, 80) ?? "";
  const unregistered = parsed.data.unregistered === true || (!name && !!sire && !!dam);
  if (unregistered) {
    if (!sire || !dam) {
      return { ok: false, error: "Enter the sire and dam to look up an unregistered horse." };
    }
  } else if (!name || !sire) {
    return { ok: false, error: "Enter the horse's name and sire to look up a registered horse." };
  }
  return {
    ok: true,
    value: {
      name,
      sire,
      dam,
      unregistered,
      breed: clip(parsed.data.breed, 60),
      foaledYear: parsed.data.foaledYear == null ? null : yearOf(parsed.data.foaledYear),
      returnTo: safeReturnTo(parsed.data.returnTo),
      mode: unregistered ? "unregistered" : "registered",
    },
  };
}

function repairJsonText(text: string) {
  return text
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/,\s*([}\]])/g, "$1");
}

function extractJsonObjects(raw: string) {
  const trimmed = repairJsonText(
    raw
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim(),
  );
  const found: Record<string, unknown>[] = [];
  const tryParse = (text: string) => {
    try {
      const value = JSON.parse(repairJsonText(text)) as unknown;
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const whole = tryParse(trimmed);
  if (whole) found.push(whole);
  for (let start = 0; start < trimmed.length; start += 1) {
    if (trimmed[start] !== "{") continue;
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
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParse(trimmed.slice(start, index + 1));
          if (parsed && !found.includes(parsed)) found.push(parsed);
          break;
        }
      }
    }
  }
  return found;
}

function fillScore(row: Record<string, unknown>) {
  let score = 0;
  if (parentRecord(row.sire) && parentRecord(row.dam)) score += 8;
  if (row.name || row.horseName || row.horse) score += 2;
  if (row.sire || row.sireName) score += 2;
  if (row.dam || row.damName) score += 1;
  if (row.breed || row.damSire) score += 1;
  return score;
}

function unwrapFillRow(row: Record<string, unknown>) {
  let current = row;
  for (let depth = 0; depth < 3; depth += 1) {
    const nested = ["profile", "horse", "result", "data", "registered"]
      .map((key) => parentRecord(current[key]))
      .find((item) => item && fillScore(item) > fillScore(current));
    if (!nested) break;
    current = nested;
  }
  return current;
}

function readFillRecord(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return unwrapFillRow(raw as Record<string, unknown>);
  if (typeof raw !== "string") return null;
  const objects = extractJsonObjects(raw).map(unwrapFillRow);
  if (!objects.length) return null;
  return objects.sort((left, right) => fillScore(right) - fillScore(left))[0] ?? null;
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

function parentRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function parseRegisteredAiFill(raw: unknown, input: HorseAiFillRequest, groundedUrls: string[]): HorseAiFillProfile | null {
  if (!groundedUrls.filter((url) => /^https:\/\//i.test(url)).length) return null;
  const record = readFillRecord(raw);
  if (!record) return null;
  const name = nameOf(record.name ?? record.horseName ?? record.horse);
  const sire = nameOf(record.sire);
  if (!name || !sire) return null;
  if (!horseNamesMatch(name, input.name) || !horseNamesMatch(sire, input.sire)) return null;
  if (input.dam) {
    const dam = nameOf(record.dam);
    if (dam && !horseNamesMatch(dam, input.dam)) return null;
  }
  const sex = normalizeSex(record.sex);
  const profile: HorseAiFillProfile = {
    name,
    breed: normalizeBreed(record.breed) ?? input.breed,
    sex,
    foaledYear: yearOf(record.foaledYear ?? record.foaled_year ?? record.year) ?? input.foaledYear,
    color: normalizeColor(record.color),
    sire,
    dam: nameOf(record.dam),
    damSire: nameOf(record.damSire ?? record.dam_sire ?? record.broodmareSire),
    status: normalizeStatus(record.status),
    trainer: clip(record.trainer, 80),
    location: clip(record.location, 80),
    stateBred: stateCodeFromFoaledIn(record.stateBred ?? record.state_bred ?? record.foaledIn ?? record.foaled_in),
    inFoalTo: sex === "mare" || sex === "filly" ? clip(record.inFoalTo ?? record.in_foal_to ?? record.coveringSire, 80) : null,
    coverDate: coverDay(record.coverDate ?? record.cover_date),
    description: clip(record.description ?? record.notes, 400),
  };
  return profile;
}

export function parseUnregisteredAiFill(raw: unknown, input: HorseAiFillRequest, groundedUrls: string[]): HorseAiFillProfile | null {
  if (!groundedUrls.filter((url) => /^https:\/\//i.test(url)).length) return null;
  const record = readFillRecord(raw);
  if (!record) return null;
  const sireRow = parentRecord(record.sire) ?? record;
  const damRow = parentRecord(record.dam) ?? record;
  const sireName = nameOf(sireRow.name ?? sireRow.sire ?? record.sireName ?? (typeof record.sire === "string" ? record.sire : null));
  const damName = nameOf(damRow.name ?? damRow.dam ?? record.damName ?? (typeof record.dam === "string" ? record.dam : null));
  if (!sireName || !damName) return null;
  if (!horseNamesMatch(sireName, input.sire) || !horseNamesMatch(damName, input.dam)) return null;
  const sireBreed = normalizeBreed(sireRow.breed ?? record.sireBreed);
  const damBreed = normalizeBreed(damRow.breed ?? record.damBreed);
  const sharedBreed = sireBreed && damBreed && foldHorseName(sireBreed) === foldHorseName(damBreed) ? sireBreed : null;
  const damSire = nameOf(damRow.sire ?? damRow.damSire ?? record.damSire ?? record.dam_sire);
  return {
    name: input.name || null,
    breed: sharedBreed,
    sex: null,
    foaledYear: null,
    color: null,
    sire: sireName,
    dam: damName,
    damSire,
    status: null,
    trainer: null,
    location: null,
    stateBred: null,
    inFoalTo: null,
    coverDate: null,
    description: clip(record.notes ?? record.description, 400),
  };
}

function promptFor(input: HorseAiFillRequest) {
  if (input.mode === "unregistered") {
    return [
      `Look up the public pedigree of the sire named ${input.sire} and the dam named ${input.dam}.`,
      input.name ? `The foal may be named ${input.name}.` : "The foal is unregistered and may have no public race name.",
      input.breed ? `Breed hint: ${input.breed}.` : "",
      "Use Google Search. Prefer Equibase, AQHA, PedigreeQuery, AllBreedPedigree, BloodHorse, StallioneSearch, sale catalogs, and track charts.",
      "Use public pages only. Do not bypass a login, captcha, or robots restriction.",
      "Return JSON only with keys: sire, dam, notes.",
      "sire is { name, breed }. dam is { name, breed, sire } where sire is the dam's sire.",
      "Copy a parent name or breed only when a public page you actually found published it.",
      "Leave every unknown field null. Do not invent a foaling year, sex, color, trainer, location, state bred, covering, or foal identity.",
      "If you cannot verify both the sire and the dam, return null names.",
    ]
      .filter(Boolean)
      .join(" ");
  }
  return [
    `Find the verified public profile of the registered racehorse named ${input.name} whose sire is ${input.sire}.`,
    input.dam ? `Dam hint: ${input.dam}.` : "",
    input.breed ? `Breed hint: ${input.breed}.` : "",
    input.foaledYear ? `Foaled year hint: ${input.foaledYear}.` : "",
    "Use Google Search. Prefer Equibase, AQHA, PedigreeQuery, AllBreedPedigree, BloodHorse, StallioneSearch, sale catalogs, and track charts.",
    "Use public pages only. Do not bypass a login, captcha, or robots restriction.",
    "Return JSON only with keys: name, breed, sex, foaledYear, color, sire, dam, damSire, status, trainer, location, stateBred, inFoalTo, coverDate, description.",
    "sex is colt, filly, mare, stallion, gelding, or ridgling. status is racing, training, resting, injured, retired, for_sale, or breeding.",
    "stateBred is a 2-letter US state code when the foaling state is published. foaledYear is a 4-digit year. coverDate is YYYY-MM-DD.",
    "Copy a field only when a public page you actually found published it for this horse and this sire.",
    "Leave every unknown field null. If the name or sire does not match, return null for name and sire.",
    "Do not invent a pedigree, a year, a color, a trainer, a location, or a URL.",
  ]
    .filter(Boolean)
    .join(" ");
}

function emptyUsage(model: string, status: number | null): DamGeminiUsage {
  return { inputTokens: 0, outputTokens: 0, groundingQueries: 0, estimatedUsd: 0, model, httpStatus: status };
}

function aborted(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: string }).name ?? "";
  const message = String((error as { message?: unknown }).message ?? "");
  const cause = (error as { cause?: { name?: string } }).cause;
  return name === "AbortError" || name === "TimeoutError" || cause?.name === "AbortError" || /abort|timeout/i.test(message);
}

async function callGemini(model: string, prompt: string, key: string, signal: AbortSignal, thinking: boolean) {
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
      generationConfig: thinking
        ? { thinkingConfig: { thinkingLevel: "LOW" }, maxOutputTokens: 8192 }
        : { maxOutputTokens: 8192 },
    }),
  });
}

function profileFromAnswer(input: HorseAiFillRequest, body: Record<string, unknown>, grounded: string[]) {
  const texts = geminiTexts(body);
  const parse = (raw: unknown) => input.mode === "unregistered"
    ? parseUnregisteredAiFill(raw, input, grounded)
    : parseRegisteredAiFill(raw, input, grounded);
  for (const piece of texts) {
    const profile = parse(piece);
    if (profile) return profile;
  }
  return texts.length ? parse(texts.join("\n")) : null;
}

export async function lookupHorseAiFill(input: HorseAiFillRequest): Promise<{
  profile: HorseAiFillProfile | null;
  usage: DamGeminiUsage;
  grounded: string[];
  transient: boolean;
  reason: string | null;
}> {
  const model = geminiModel();
  if (process.env.NODE_ENV === "test" && !fetcher) {
    return { profile: null, usage: emptyUsage(model, null), grounded: [], transient: true, reason: "Tests do not call live Gemini." };
  }
  const key = geminiKey();
  if (!key) {
    return { profile: null, usage: emptyUsage(model, null), grounded: [], transient: true, reason: "GEMINI_API_KEY is not set." };
  }

  const deadline = Date.now() + timeoutMs();
  const run = async (chosen: string, thinking: boolean) => {
    const remaining = deadline - Date.now();
    if (remaining < 50) return { status: 408, body: null as Record<string, unknown> | null, model: chosen };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const response = await callGemini(chosen, promptFor(input), key, controller.signal, thinking);
      if (!response.ok) {
        console.warn(`[horse-ai-fill] Gemini returned HTTP ${response.status} for ${chosen}`);
        return { status: response.status, body: null as Record<string, unknown> | null, model: chosen };
      }
      const body = (await response.json()) as Record<string, unknown>;
      return { status: response.status, body, model: chosen };
    } catch (error) {
      return { status: aborted(error) ? 408 : null, body: null, model: chosen };
    } finally {
      clearTimeout(timer);
    }
  };

  const runModel = async (chosen: string) => {
    let next = await run(chosen, true);
    if (next.status === 400) next = await run(chosen, false);
    return next;
  };

  let answer = await runModel(model);
  if (answer.status === 404 && !explicitGeminiModel() && model !== GEMINI_NOT_FOUND_FALLBACK) {
    answer = await runModel(GEMINI_NOT_FOUND_FALLBACK);
  }
  if (!answer.body) {
    return {
      profile: null,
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
  const profile = profileFromAnswer(input, answer.body, grounded);
  return {
    profile,
    usage,
    grounded,
    transient: false,
    reason: profile ? null : "No verified horse details were found.",
  };
}

function chargeName(input: HorseAiFillRequest) {
  if (input.name) return input.name;
  return `${input.sire} x ${input.dam}`.slice(0, 80);
}

function resultOf(input: {
  request: HorseAiFillRequest;
  matched: boolean;
  profile: HorseAiFillProfile;
  sources: string[];
  note: string | null;
  billing: HorseWebBillingMeta;
}): HorseAiFillResult {
  const { filledFields, missingFields } = filledAndMissing(input.profile, input.request);
  const partial = input.matched && (input.request.mode === "unregistered" || registeredPartial(input.profile));
  return {
    matched: input.matched,
    partial,
    profile: input.profile,
    filledFields,
    missingFields,
    sources: input.sources,
    note: input.note,
    billing: input.billing,
  };
}

export async function fillHorseWithGemini(input: {
  request: HorseAiFillRequest;
  actor: HorseWebActor;
  stableId?: string | null;
}): Promise<HorseAiFillResult> {
  const complimentary = horseWebComplimentary(input.actor);
  const priceCents = horseWebPriceCents();
  const empty = emptyHorseAiFillProfile();
  if (!complimentary) {
    await horseWebLiveDecision(input.actor, horseWebReturnTo(input.request.returnTo));
  }
  if (!takeUserSlot(input.actor.id)) {
    return resultOf({
      request: input.request,
      matched: false,
      profile: empty,
      sources: [],
      note: "AI Fill is paused until tomorrow.",
      billing: billingMeta({ cached: false, complimentary, priceCents }),
    });
  }
  if (!takeProvider()) {
    return resultOf({
      request: input.request,
      matched: false,
      profile: empty,
      sources: [],
      note: "AI Fill is paused for today. Try later.",
      billing: billingMeta({ cached: false, complimentary, priceCents }),
    });
  }

  const lookup = await lookupHorseAiFill(input.request);
  if (lookup.transient) {
    return resultOf({
      request: input.request,
      matched: false,
      profile: empty,
      sources: [],
      note: "AI Fill could not finish. Try again.",
      billing: billingMeta({ cached: false, complimentary, priceCents, billed: false }),
    });
  }

  const filledFields = lookup.profile ? filledAndMissing(lookup.profile, input.request).filledFields : [];
  let billed = false;
  if (!complimentary && filledFields.length) {
    billed = await recordHorseWebLookupCharge({
      userId: input.actor.id,
      stableId: input.stableId ?? null,
      horseName: chargeName(input.request),
      provider: "gemini",
      priceCents,
    });
  }

  if (!lookup.profile) {
    return resultOf({
      request: input.request,
      matched: false,
      profile: empty,
      sources: lookup.grounded,
      note: lookup.reason,
      billing: billingMeta({ cached: false, complimentary, priceCents, billed: false }),
    });
  }

  return resultOf({
    request: input.request,
    matched: true,
    profile: lookup.profile,
    sources: lookup.grounded,
    note: filledFields.length ? null : "No extra verified horse details were found.",
    billing: billingMeta({ cached: false, complimentary, priceCents, billed }),
  });
}
