/**
 * Gemini Google Search fill for the Add Horse form.
 * Used only on an explicit signed-in POST. Page views never call Gemini.
 * A field is kept when the horse name matches. A close sire spelling is treated
 * as the same sire and the published spelling is kept. A verified registry
 * number is returned without AQHA/QH/# labels. Grounding chunks are used only
 * to build the sources list. Nothing is invented.
 *
 * Uses the same key and model as horse web search: GEMINI_API_KEY, then
 * GEMINI_HORSE_SEARCH_MODEL, else GEMINI_MODEL, else gemini-3.8-flash.
 * A 404 on that default tries gemini-3.5-flash-lite once. Grounded search
 * starts without thinkingConfig. Stored records, Gemini, and xAI run together
 * under an 8s budget. A busy database skips the stored source. Transient
 * failures are not reported as a true no-match. Tests stay offline unless a
 * fetch stub is installed.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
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
import { estimateLookupUsd, type DamGeminiUsage } from "./claimGameDamGemini";
import { HORSE_STATUSES } from "./communityInput";
import { listStayblzHorseCandidates, loadPublicHorseFacts, normalizeHorseColor, normalizeSex, stateCodeFromFoaledIn, withPublicFactsDeadline } from "./stayblzAiPublicFacts";
import { withAcquireTimeout, withDatabaseDeadline } from "./dbGate";
import { isDatabaseBusy } from "./dbBusy";
import { aiConnection } from "./stayblzAiEngine";
import { webSearchEnabled } from "./stayblzAiSearch";
import {
  classifyLiveLookupFailure,
  healthErrorCode,
  liveLookupUnavailable,
  type LiveLookupFailureCode,
  type LiveLookupSource,
} from "./liveLookupFailure";
import { AI_BUDGET_MESSAGE, takeAiDailyBudget } from "./aiSpendGuard";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 7_000;
const DEFAULT_XAI_TIMEOUT_MS = 5_000;
const DEFAULT_FILL_BUDGET_MS = 8_000;
const DEFAULT_NOT_FOUND_BUDGET_MS = 5_000;
const DEFAULT_DB_TIMEOUT_MS = 2_000;
const DEFAULT_CACHE_TTL_MS = 10 * 60_000;
const fillDeadline = new AsyncLocalStorage<number>();
const DEFAULT_USER_DAILY_CAP = 10;
const DEFAULT_GEMINI_DAILY_CAP = 200;
const DEFAULT_RETURN_TO = "/account/horses?edit=new";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Add Horse About / description. The saved column allows 4,000; AI Fill keeps a complete bio up to this length. */
export const HORSE_AI_FILL_DESCRIPTION_MAX = 1200;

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
  "registrationNumber",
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
  registrationNumber: string | null;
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

export type HorseAiFillProvider = "gemini" | "xai" | "stored" | "none";

export type HorseAiFillProviderFailure = {
  provider: HorseAiFillProvider;
  reason: string;
  code: LiveLookupFailureCode | "not_found" | "unconfigured";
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
  transient: boolean;
  provider: HorseAiFillProvider;
  providerFailures: HorseAiFillProviderFailure[];
  code: "matched" | "not_found" | "unavailable" | "live_lookup_unavailable" | "candidates";
  liveLookupUnavailable: boolean;
  source: LiveLookupSource;
  candidates: HorseAiFillCandidate[];
  fieldConfidence: { registrationNumber: "stored" | "provider" | null };
  timedOutSources: string[];
};

export type HorseAiFillCandidate = {
  name: string;
  sire: string | null;
  dam: string | null;
  registrationNumber: string | null;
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
let storedFaultForTests: "busy" | "slow" | null = null;
const spend = {
  gemini: { day: "", count: 0 } as DayCount,
  users: new Map<string, DayCount>(),
};
const fillCache = new Map<string, { expires: number; result: HorseAiFillResult }>();

export function setHorseAiFillFetch(fn: HorseAiFillFetch | null) {
  fetcher = fn;
}

export function resetHorseAiFillSpendForTests() {
  if (process.env.NODE_ENV !== "test") return;
  spend.gemini = { day: "", count: 0 };
  spend.users.clear();
  fillCache.clear();
  storedFaultForTests = null;
}

export function setHorseAiFillStoredFaultForTests(fault: "busy" | "slow" | null) {
  if (process.env.NODE_ENV !== "test") return;
  storedFaultForTests = fault;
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

function remainingFillMs(fallback: number) {
  const deadline = fillDeadline.getStore();
  if (deadline == null) return fallback;
  return Math.max(50, Math.min(fallback, deadline - Date.now()));
}

function timeoutMs() {
  const raw = Number(process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS);
  const configured = Number.isFinite(raw) && raw >= 50 && raw <= 120_000 ? raw : DEFAULT_TIMEOUT_MS;
  return remainingFillMs(configured);
}

function xaiTimeoutMs() {
  const raw = Number(process.env.HORSE_AI_FILL_XAI_TIMEOUT_MS);
  const configured = Number.isFinite(raw) && raw >= 50 && raw <= 120_000 ? raw : DEFAULT_XAI_TIMEOUT_MS;
  return remainingFillMs(configured);
}

function fillBudgetMs() {
  const raw = Number(process.env.HORSE_AI_FILL_BUDGET_MS);
  return Number.isFinite(raw) && raw >= 200 && raw <= 25_000 ? raw : DEFAULT_FILL_BUDGET_MS;
}

function notFoundBudgetMs() {
  const raw = Number(process.env.HORSE_AI_FILL_NOT_FOUND_BUDGET_MS);
  return Number.isFinite(raw) && raw >= 200 && raw <= 25_000 ? raw : DEFAULT_NOT_FOUND_BUDGET_MS;
}

function dbTimeoutMs() {
  const raw = Number(process.env.HORSE_AI_FILL_DB_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 10_000 ? raw : DEFAULT_DB_TIMEOUT_MS;
}

function cacheTtlMs() {
  const raw = Number(process.env.HORSE_AI_FILL_CACHE_TTL_MS);
  return Number.isFinite(raw) && raw >= 0 && raw <= 24 * 60 * 60_000 ? raw : DEFAULT_CACHE_TTL_MS;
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

export function cleanHorseName(value: string) {
  let name = value.replace(/\s+/g, " ").trim();
  for (let step = 0; step < 8; step += 1) {
    const next = name
      .replace(/[,\s]*\(?\s*si[\s-]*\d{2,3}\s*\)?\s*$/i, "")
      .replace(/\s*\((?:qh|tb|sb)\)\s*$/i, "")
      .replace(/\s*\([A-Za-z]{2,3}\)\s*$/g, "")
      .replace(/[,\s]+$/g, "")
      .trim();
    if (next === name) break;
    name = next;
  }
  return name;
}

export function foldHorseName(value: string) {
  return cleanHorseName(value)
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

function horseNameEditDistance(left: string, right: string) {
  if (left === right) return 0;
  const prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const next = prev[j];
      prev[j] = left[i - 1] === right[j - 1] ? diagonal : Math.min(prev[j], prev[j - 1], diagonal) + 1;
      diagonal = next;
    }
  }
  return prev[right.length];
}

function collapseRepeatedLetters(value: string) {
  return value.replace(/(.)\1+/g, "$1");
}

function compactHorseName(value: string) {
  return value.replace(/\s+/g, "");
}

function sireEditBudget(left: string, right: string) {
  return Math.max(compactHorseName(left).length, compactHorseName(right).length) <= 6 ? 1 : 2;
}

function sirePhoneticKey(folded: string) {
  const compact = compactHorseName(folded);
  if (!compact) return "";
  return compact[0] + collapseRepeatedLetters(compact.slice(1).replace(/[aeiouy]/g, ""));
}

function sireTokensClose(left: string, right: string) {
  const a = left.split(" ").filter(Boolean);
  const b = right.split(" ").filter(Boolean);
  if (a.length !== b.length || a.length < 2) return true;
  return a.every((token, index) => {
    const other = b[index];
    if (!token[0] || token[0] !== other[0]) return false;
    const budget = sireEditBudget(token, other);
    if (horseNameEditDistance(token, other) <= budget) return true;
    return horseNameEditDistance(collapseRepeatedLetters(token), collapseRepeatedLetters(other)) <= budget;
  });
}

/** Close sire spellings match. Horse names stay on the strict matcher. */
export function horseSireNamesMatch(left: string | null | undefined, right: string | null | undefined) {
  if (!left || !right) return false;
  if (horseNamesMatch(left, right)) return true;
  const a = foldHorseName(left);
  const b = foldHorseName(right);
  if (!a || !b || a[0] !== b[0]) return false;
  if (!sireTokensClose(a, b)) return false;
  const compactA = compactHorseName(a);
  const compactB = compactHorseName(b);
  if (Math.abs(compactA.length - compactB.length) > 2) return false;
  const budget = sireEditBudget(compactA, compactB);
  if (horseNameEditDistance(compactA, compactB) <= budget) return true;
  if (horseNameEditDistance(collapseRepeatedLetters(compactA), collapseRepeatedLetters(compactB)) <= budget) return true;
  return sirePhoneticKey(a) === sirePhoneticKey(b) && horseNameEditDistance(compactA, compactB) <= budget + 1;
}

export function horseSireSpellingCorrected(published: string | null | undefined, typed: string | null | undefined) {
  return !!published && !!typed && horseSireNamesMatch(published, typed) && !horseNamesMatch(published, typed);
}

function clip(value: unknown, max: number): string | null {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function lastSentenceEnd(text: string) {
  let end = -1;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    const next = text[index + 1];
    if (next == null || /\s/.test(next)) end = index;
  }
  return end;
}

/**
 * Keep a horse About bio intact when it fits. If a hard cap is required, stop at
 * a sentence boundary, otherwise at a whole word. Never cut mid-word.
 */
export function clipHorseAiFillDescription(value: unknown, max = HORSE_AI_FILL_DESCRIPTION_MAX): string | null {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  if (trimmed.length <= max) return trimmed;
  const window = trimmed.slice(0, max);
  const sentenceEnd = lastSentenceEnd(window);
  if (sentenceEnd >= 0) return window.slice(0, sentenceEnd + 1).trim();
  const lastSpace = window.lastIndexOf(" ");
  if (lastSpace > 0) return window.slice(0, lastSpace).trim();
  return null;
}

function descriptionOf(record: Record<string, unknown>) {
  return clipHorseAiFillDescription(
    firstField(record, ["description", "about", "bio", "notes", "suggestedBio", "suggested_bio"]),
  );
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
  return n >= 1950 && n <= thisYear ? n : null;
}

function nameOf(value: unknown, max = 80): string | null {
  const row = parentRecord(value);
  const raw = row ? clip(row.name ?? row.horseName ?? row.horse ?? row.sire ?? row.dam, max) : clip(value, max);
  if (!raw) return null;
  const cleaned = cleanHorseName(raw);
  return cleaned ? clip(cleaned, max) : raw;
}

function coverDay(value: unknown): string | null {
  const raw = clip(value, 10);
  if (!raw || !DAY.test(raw)) return null;
  const parsed = Date.parse(`${raw}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== raw) return null;
  return raw;
}

const REGISTRATION_PLACEHOLDER = /^(unknown|n\/?a|none|null|pending|unregistered|not registered|unavailable|-|—)$/i;
const REGISTRATION_LABEL =
  /^(?:registration(?:\s+number)?|reg(?:istration)?(?:\s*(?:no\.?|number|#))?|aqha|american quarter horse(?: association)?|qh|quarter horse|jc|jockey club|the jockey club|tb|thoroughbred|usta|standardbred|apha)\s*[:#-]?\s*/i;

/**
 * Keep a published registry number in the form Stayblz stores on owner_horses:
 * digits, optional JC letter prefix, no AQHA/QH/# labels. Unverified or junk
 * values stay null. Nothing is invented.
 */
export function normalizeHorseAiFillRegistrationNumber(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (!Number.isInteger(value) || value < 0) return null;
    value = String(value);
  }
  if (typeof value !== "string") return null;
  let raw = value.replace(/\s+/g, " ").trim();
  if (!raw || REGISTRATION_PLACEHOLDER.test(raw)) return null;
  for (let step = 0; step < 4; step += 1) {
    const next = raw.replace(REGISTRATION_LABEL, "").replace(/^#\s*/, "").trim();
    if (next === raw) break;
    raw = next;
  }
  if (!raw || REGISTRATION_PLACEHOLDER.test(raw)) return null;
  let compact = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!compact) return null;
  const withoutRegistry = compact.replace(/^(?:AQHA|QH|JC|TB|USTA|APHA)/, "");
  if (withoutRegistry && /[0-9]{4,}/.test(withoutRegistry) && withoutRegistry !== compact) {
    compact = withoutRegistry;
  }
  if (compact.length > 40) return null;
  const digits = compact.replace(/[^0-9]/g, "");
  if (digits.length < 4) return null;
  if (/^[0-9]{4,8}[A-Z]?$/.test(compact)) return compact;
  if (/^[A-Z]{1,2}[0-9]{5,10}$/.test(compact)) return compact;
  if (/^[A-Z0-9]{4,12}$/.test(compact) && digits.length >= 4) return compact;
  return null;
}

function registrationNumberOf(record: Record<string, unknown>) {
  return normalizeHorseAiFillRegistrationNumber(
    firstField(record, [
      "registrationNumber",
      "registration_number",
      "registration",
      "regNumber",
      "reg_number",
      "regNo",
      "reg_no",
      "aqhaNumber",
      "aqha_number",
      "aqha",
      "jcNumber",
      "jc_number",
      "jockeyClubNumber",
      "jockey_club_number",
    ]),
  );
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
  return raw.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

function normalizeColor(value: unknown): string | null {
  return normalizeHorseColor(value);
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
    registrationNumber: null,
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
  } else if (!name) {
    return { ok: false, error: "Enter the horse's registered name to look up a registered horse." };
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

function recordsFromUnknown(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap((item) => recordsFromUnknown(item));
  const row = parentRecord(value);
  return row ? [unwrapFillRow(row)] : [];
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
  const pushAll = (rows: Record<string, unknown>[]) => {
    for (const row of rows) {
      if (!found.includes(row)) found.push(row);
    }
  };
  const tryParse = (text: string) => {
    try {
      return recordsFromUnknown(JSON.parse(repairJsonText(text)) as unknown);
    } catch {
      return [] as Record<string, unknown>[];
    }
  };
  pushAll(tryParse(trimmed));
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
          pushAll(tryParse(trimmed.slice(start, index + 1)));
          break;
        }
      }
    }
  }
  return found;
}

function firstField(row: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    if (row[key] != null && row[key] !== "") return row[key];
  }
  return undefined;
}

function fillScore(row: Record<string, unknown>) {
  let score = 0;
  if (parentRecord(row.sire) && parentRecord(row.dam)) score += 8;
  if (firstField(row, ["name", "registeredName", "registered_name", "horseName", "horse_name", "horse"])) score += 2;
  if (firstField(row, ["sire", "sireName", "sire_name"])) score += 2;
  if (firstField(row, ["dam", "damName", "dam_name"])) score += 1;
  if (row.breed || firstField(row, ["damSire", "dam_sire", "broodmareSire", "broodmare_sire"])) score += 1;
  return score;
}

function unwrapFillRow(row: Record<string, unknown>) {
  let current = row;
  for (let depth = 0; depth < 3; depth += 1) {
    const nested = ["profile", "horse", "result", "data", "registered"]
      .map((key) => {
        const value = current[key];
        if (Array.isArray(value)) return parentRecord(value[0]);
        return parentRecord(value);
      })
      .find((item) => item && fillScore(item) > fillScore(current));
    if (!nested) break;
    current = nested;
  }
  return current;
}

function readFillRecords(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw) || (raw && typeof raw === "object")) return recordsFromUnknown(raw);
  if (typeof raw !== "string") return [];
  return extractJsonObjects(raw).map(unwrapFillRow);
}

function candidateList(body: Record<string, unknown>) {
  return Array.isArray(body.candidates) ? body.candidates : [];
}

function groundingMetaOf(candidate: unknown) {
  if (!candidate || typeof candidate !== "object") return null;
  const meta = (candidate as { groundingMetadata?: unknown }).groundingMetadata;
  return meta && typeof meta === "object" ? (meta as Record<string, unknown>) : null;
}

function groundingLinks(body: Record<string, unknown>) {
  const urls: string[] = [];
  for (const candidate of candidateList(body)) {
    const meta = groundingMetaOf(candidate);
    const chunks = meta?.groundingChunks;
    if (!Array.isArray(chunks)) continue;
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
  }
  return urls;
}

function groundingChunkCount(body: Record<string, unknown>) {
  let count = 0;
  for (const candidate of candidateList(body)) {
    const chunks = groundingMetaOf(candidate)?.groundingChunks;
    if (Array.isArray(chunks)) count += chunks.length;
  }
  return count;
}

function webSearchQueryCount(body: Record<string, unknown>) {
  let count = 0;
  for (const candidate of candidateList(body)) {
    const queries = groundingMetaOf(candidate)?.webSearchQueries;
    if (Array.isArray(queries)) count += queries.length;
  }
  return count;
}

function groundingQueryCount(body: Record<string, unknown>) {
  const queries = webSearchQueryCount(body);
  if (queries) return queries;
  return groundingChunkCount(body) ? 1 : 0;
}

function finishReasonOf(body: Record<string, unknown>) {
  for (const candidate of candidateList(body)) {
    if (!candidate || typeof candidate !== "object") continue;
    const reason = (candidate as { finishReason?: unknown }).finishReason;
    if (typeof reason === "string" && reason.trim()) return reason.trim();
  }
  return null;
}

export type HorseAiFillGrounding = string[] | {
  urls?: string[];
  queryCount?: number;
  supportCount?: number;
  chunkCount?: number;
};

export type HorseAiFillRejectReason =
  | "json_parse_failed"
  | "name_mismatch"
  | "sire_mismatch"
  | "no_extra_fields";

function geminiTexts(body: Record<string, unknown>, includeThought = false) {
  const texts: string[] = [];
  for (const candidate of candidateList(body)) {
    if (!candidate || typeof candidate !== "object") continue;
    const content = (candidate as { content?: unknown }).content;
    if (!content || typeof content !== "object") continue;
    const parts = (content as { parts?: unknown }).parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (!includeThought && (part as { thought?: unknown }).thought === true) continue;
      if (typeof (part as { text?: unknown }).text === "string") {
        const piece = (part as { text: string }).text.trim();
        if (piece) texts.push(piece);
      }
    }
  }
  return texts;
}

function parentRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function registeredNameOf(record: Record<string, unknown>) {
  return nameOf(firstField(record, ["name", "registeredName", "registered_name", "horseName", "horse_name", "horse"]));
}

function registeredSireOf(record: Record<string, unknown>) {
  return nameOf(firstField(record, ["sire", "sireName", "sire_name"]));
}

function registeredDamOf(record: Record<string, unknown>) {
  return nameOf(firstField(record, ["dam", "damName", "dam_name"]));
}

function parseRegisteredRecord(
  record: Record<string, unknown>,
  input: HorseAiFillRequest,
): { profile: HorseAiFillProfile | null; reason: HorseAiFillRejectReason | null } {
  const returnedName = registeredNameOf(record);
  const returnedSire = registeredSireOf(record);
  if (returnedName && !horseNamesMatch(returnedName, input.name)) return { profile: null, reason: "name_mismatch" };
  if (input.sire && returnedSire && !horseSireNamesMatch(returnedSire, input.sire)) return { profile: null, reason: "sire_mismatch" };
  const name = returnedName ?? (input.name || null);
  const sire = returnedSire ?? (input.sire || null);
  if (!name) return { profile: null, reason: "name_mismatch" };
  if (input.sire && !sire) return { profile: null, reason: "sire_mismatch" };
  if (input.dam) {
    const dam = registeredDamOf(record);
    if (dam && !horseNamesMatch(dam, input.dam)) return { profile: null, reason: "name_mismatch" };
  }
  const sex = normalizeSex(record.sex);
  const profile: HorseAiFillProfile = {
    name,
    breed: normalizeBreed(record.breed) ?? input.breed,
    sex,
    foaledYear: yearOf(firstField(record, ["foaledYear", "foaled_year", "yearFoaled", "year_foaled", "year"])) ?? input.foaledYear,
    color: normalizeColor(record.color),
    sire,
    dam: registeredDamOf(record),
    damSire: nameOf(firstField(record, ["damSire", "dam_sire", "broodmareSire", "broodmare_sire"])),
    status: normalizeStatus(record.status),
    trainer: clip(record.trainer, 80),
    location: clip(record.location, 80),
    stateBred: stateCodeFromFoaledIn(firstField(record, ["stateBred", "state_bred", "foaledIn", "foaled_in"])),
    inFoalTo: sex === "mare" || sex === "filly" ? nameOf(firstField(record, ["inFoalTo", "in_foal_to", "coveringSire", "covering_sire"])) : null,
    coverDate: coverDay(firstField(record, ["coverDate", "cover_date"])),
    description: descriptionOf(record),
    registrationNumber: registrationNumberOf(record),
  };
  return { profile, reason: null };
}

function parseRegisteredAiFillResult(
  raw: unknown,
  input: HorseAiFillRequest,
  _grounded: HorseAiFillGrounding,
): { profile: HorseAiFillProfile | null; reason: HorseAiFillRejectReason | null } {
  const records = readFillRecords(raw);
  if (!records.length) return { profile: null, reason: "json_parse_failed" };
  let reason: HorseAiFillRejectReason = "name_mismatch";
  for (const record of records) {
    const parsed = parseRegisteredRecord(record, input);
    if (parsed.profile) return parsed;
    if (parsed.reason) reason = parsed.reason;
  }
  return { profile: null, reason };
}

export function parseRegisteredAiFill(raw: unknown, input: HorseAiFillRequest, grounded: HorseAiFillGrounding = []): HorseAiFillProfile | null {
  return parseRegisteredAiFillResult(raw, input, grounded).profile;
}

function parseUnregisteredRecord(
  record: Record<string, unknown>,
  input: HorseAiFillRequest,
): { profile: HorseAiFillProfile | null; reason: HorseAiFillRejectReason | null } {
  const sireRow = parentRecord(record.sire) ?? record;
  const damRow = parentRecord(record.dam) ?? record;
  const returnedSire = nameOf(
    sireRow.name ?? sireRow.sire ?? firstField(record, ["sireName", "sire_name"]) ?? (typeof record.sire === "string" ? record.sire : null),
  );
  const returnedDam = nameOf(
    damRow.name ?? damRow.dam ?? firstField(record, ["damName", "dam_name"]) ?? (typeof record.dam === "string" ? record.dam : null),
  );
  if (returnedSire && !horseSireNamesMatch(returnedSire, input.sire)) return { profile: null, reason: "sire_mismatch" };
  if (returnedDam && !horseNamesMatch(returnedDam, input.dam)) return { profile: null, reason: "name_mismatch" };
  const sireName = returnedSire ?? (input.sire || null);
  const damName = returnedDam ?? (input.dam || null);
  if (!sireName) return { profile: null, reason: "sire_mismatch" };
  if (!damName) return { profile: null, reason: "name_mismatch" };
  const sireBreed = normalizeBreed(sireRow.breed ?? record.sireBreed ?? record.sire_breed);
  const damBreed = normalizeBreed(damRow.breed ?? record.damBreed ?? record.dam_breed);
  const sharedBreed = sireBreed && damBreed && foldHorseName(sireBreed) === foldHorseName(damBreed) ? sireBreed : null;
  const damSire = nameOf(damRow.sire ?? firstField(damRow, ["damSire", "dam_sire", "broodmareSire", "broodmare_sire"]) ?? firstField(record, ["damSire", "dam_sire", "broodmareSire", "broodmare_sire"]));
  return {
    profile: {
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
      description: descriptionOf(record),
      registrationNumber: null,
    },
    reason: null,
  };
}

function parseUnregisteredAiFillResult(
  raw: unknown,
  input: HorseAiFillRequest,
  _grounded: HorseAiFillGrounding,
): { profile: HorseAiFillProfile | null; reason: HorseAiFillRejectReason | null } {
  const records = readFillRecords(raw);
  if (!records.length) return { profile: null, reason: "json_parse_failed" };
  let reason: HorseAiFillRejectReason = "sire_mismatch";
  for (const record of records) {
    const parsed = parseUnregisteredRecord(record, input);
    if (parsed.profile) return parsed;
    if (parsed.reason) reason = parsed.reason;
  }
  return { profile: null, reason };
}

export function parseUnregisteredAiFill(raw: unknown, input: HorseAiFillRequest, grounded: HorseAiFillGrounding = []): HorseAiFillProfile | null {
  return parseUnregisteredAiFillResult(raw, input, grounded).profile;
}

function promptFor(input: HorseAiFillRequest) {
  if (input.mode === "unregistered") {
    return [
      `Look up the public pedigree of the sire named ${input.sire} and the dam named ${input.dam}.`,
      input.name ? `The foal may be named ${input.name}.` : "The foal is unregistered and may have no public race name.",
      input.breed ? `Breed hint: ${input.breed}.` : "",
      "Use Google Search. Prefer Equibase, AQHA, Equibase Quarter Horse pages, Heritage Place, All Breed Pedigree, PedigreeQuery, BloodHorse, StallioneSearch, sale catalogs, and track charts.",
      "Cover Quarter Horse, Thoroughbred, and Standardbred public records. Matching by sire and dam disambiguates horses that share a name across breeds.",
      "Use public pages only. Do not bypass a login, captcha, or robots restriction.",
      "Return JSON only with keys: sire, dam, notes.",
      "sire is { name, breed }. dam is { name, breed, sire } where sire is the dam's sire.",
      "Write name, sire, and dam without speed ratings such as SI 103, without breed tags such as (QH) or (TB), and without state or country suffixes such as (CA) or (USA).",
      "Copy a parent name or breed only when a public page you actually found published it.",
      "notes is a crisp, compelling 2 to 4 sentence pedigree bio of this mating, up to 1,200 characters, using only verified sire, dam, dam's sire, stakes, Speed Index, and breeder facts.",
      "Write complete sentences that end on a period. Do not cut a word. Do not invent a race, placing, earning, speed figure, trainer, or breeder.",
      "If you cannot verify enough facts for a bio, return notes as null.",
      "Only return facts you are confident are accurate; use null for unknown fields.",
      "Leave every unknown field null. Do not invent a foaling year, sex, color, trainer, location, state bred, covering, or foal identity.",
      "If you cannot verify both the sire and the dam, return null names.",
    ]
      .filter(Boolean)
      .join(" ");
  }
  return [
    input.sire
      ? `Find the verified public profile of the registered horse named ${input.name} whose sire is ${input.sire}.`
      : `Find the verified public profile of the registered horse named ${input.name}.`,
    "This includes broodmares, stallions, and AQHA/Quarter Horses sired by Thoroughbreds, even when the horse has no public race record.",
    input.dam ? `Dam hint: ${input.dam}.` : "",
    input.breed ? `Breed hint: ${input.breed}.` : "",
    input.foaledYear ? `Foaled year hint: ${input.foaledYear}.` : "",
    "Use Google Search. Prefer Equibase, AQHA, Equibase Quarter Horse pages, Heritage Place, All Breed Pedigree, PedigreeQuery, BloodHorse, StallioneSearch, sale catalogs, and track charts.",
    "Cover Quarter Horse (AQHA, Equibase QH, Heritage Place, All Breed Pedigree), Thoroughbred, and Standardbred public records.",
    "When more than one horse shares this name, keep only the horse whose sire matches. A same-name horse of another breed with a different sire is the wrong horse.",
    "Minor spelling variations or typos in the user-provided sire name still count as the same horse. Return the official published sire spelling.",
    "Use public pages only. Do not bypass a login, captcha, or robots restriction.",
    "Return JSON only with keys: name, breed, sex, foaledYear, color, sire, dam, damSire, status, trainer, location, stateBred, inFoalTo, coverDate, description, registrationNumber.",
    "Write name, sire, dam, and damSire without speed ratings such as SI 103, without breed tags such as (QH) or (TB), and without state or country suffixes such as (CA) or (USA).",
    "sex is colt, filly, mare, stallion, gelding, or ridgling. Equibase abbreviations M, F, C, G, H, and R mean mare, filly, colt, gelding, stallion, and ridgling.",
    "color may be a published name or an Equibase code such as SOR, BAY, CH, GR, BLK, BR, PAL, BUC, ROA, or DUN.",
    "status is racing, training, resting, injured, retired, for_sale, or breeding.",
    "stateBred is a 2-letter US state code when the foaling state is published. foaledYear is a 4-digit year. coverDate is YYYY-MM-DD.",
    "registrationNumber is the published AQHA, Jockey Club, or other registry number only, such as 4847210. Copy it only when a public page published it for this horse. Omit labels such as AQHA, QH, JC, or #. Return null when the number is not published. Do not invent a registration number.",
    "description is a crisp, compelling 2 to 4 sentence pedigree and career bio of this horse, up to 1,200 characters.",
    "Highlight verified pedigree, stakes wins or placings, earnings, Speed Index or grade, produce record, and trainer or breeder when a public page published them.",
    "Write complete sentences that end on a period. Do not cut a word. Do not stop mid-sentence.",
    "If you cannot verify enough facts for a bio, return description as null. Never invent a race, placing, earning, speed figure, trainer, or breeder.",
    "Copy a field only when a public page you actually found published it for this horse and this sire.",
    "Only return facts you are confident are accurate; use null for unknown fields.",
    "Leave every unknown field null. If the name does not match, or the sire is a different horse rather than a minor spelling variation, return null for name and sire.",
    "Do not invent a pedigree, a year, a color, a trainer, a location, a registration number, or a URL. Never invent facts that were not found in the search results.",
  ]
    .filter(Boolean)
    .join(" ");
}

function nameOnlyPrompt(input: HorseAiFillRequest) {
  return [
    `Find the verified public profile of the registered horse named ${input.name}.`,
    "This includes broodmares, stallions, and AQHA/Quarter Horses sired by Thoroughbreds, even when the horse has no public race record.",
    input.sire
      ? `The user typed the sire as ${input.sire}. Identify the official published sire from public pages.`
      : "Identify the official published sire from public pages.",
    "Minor spelling variations or typos in that typed sire still count as the same horse. Return the official published sire spelling.",
    input.dam ? `Dam hint: ${input.dam}.` : "",
    input.breed ? `Breed hint: ${input.breed}.` : "",
    input.foaledYear ? `Foaled year hint: ${input.foaledYear}.` : "",
    "Use Google Search. Prefer Equibase, AQHA, Equibase Quarter Horse pages, Heritage Place, All Breed Pedigree, PedigreeQuery, BloodHorse, StallioneSearch, sale catalogs, and track charts.",
    "Cover Quarter Horse (AQHA, Equibase QH, Heritage Place, All Breed Pedigree), Thoroughbred, and Standardbred public records.",
    "When more than one horse shares this name, keep only the horse whose published sire is the same horse as the typed sire. A same-name horse with a different sire is the wrong horse.",
    "Use public pages only. Do not bypass a login, captcha, or robots restriction.",
    "Return JSON only with keys: name, breed, sex, foaledYear, color, sire, dam, damSire, status, trainer, location, stateBred, inFoalTo, coverDate, description, registrationNumber.",
    "Write name, sire, dam, and damSire without speed ratings such as SI 103, without breed tags such as (QH) or (TB), and without state or country suffixes such as (CA) or (USA).",
    "sex is colt, filly, mare, stallion, gelding, or ridgling. Equibase abbreviations M, F, C, G, H, and R mean mare, filly, colt, gelding, stallion, and ridgling.",
    "color may be a published name or an Equibase code such as SOR, BAY, CH, GR, BLK, BR, PAL, BUC, ROA, or DUN.",
    "status is racing, training, resting, injured, retired, for_sale, or breeding.",
    "stateBred is a 2-letter US state code when the foaling state is published. foaledYear is a 4-digit year. coverDate is YYYY-MM-DD.",
    "registrationNumber is the published AQHA, Jockey Club, or other registry number only, such as 4847210. Copy it only when a public page published it for this horse. Omit labels such as AQHA, QH, JC, or #. Return null when the number is not published. Do not invent a registration number.",
    "description is a crisp, compelling 2 to 4 sentence pedigree and career bio of this horse, up to 1,200 characters.",
    "Copy a field only when a public page you actually found published it for this horse.",
    "Only return facts you are confident are accurate; use null for unknown fields.",
    "Leave every unknown field null. If the published sire is a different horse from the typed sire, return null for name and sire.",
    "Do not invent a pedigree, a year, a color, a trainer, a location, a registration number, or a URL. Never invent facts that were not found in the search results.",
    "Return JSON only. Do not include markdown, commentary, or extra text.",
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

function jsonOnlyPrompt(input: HorseAiFillRequest) {
  return [
    promptFor(input),
    "Return JSON only. Do not include markdown, commentary, or extra text.",
    "Only return facts you are confident are accurate; use null for unknown fields.",
  ].join(" ");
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

function parseAnswerTexts(input: HorseAiFillRequest, texts: string[], grounded: HorseAiFillGrounding) {
  const parse = (raw: unknown) => input.mode === "unregistered"
    ? parseUnregisteredAiFillResult(raw, input, grounded)
    : parseRegisteredAiFillResult(raw, input, grounded);
  let reason: HorseAiFillRejectReason = "json_parse_failed";
  for (const piece of texts) {
    const parsed = parse(piece);
    if (parsed.profile) return parsed;
    if (parsed.reason) reason = parsed.reason;
  }
  if (texts.length > 1) {
    const parsed = parse(texts.join("\n"));
    if (parsed.profile) return parsed;
    if (parsed.reason) reason = parsed.reason;
  }
  return { profile: null as HorseAiFillProfile | null, reason };
}

function profileFromAnswer(input: HorseAiFillRequest, body: Record<string, unknown>, grounded: HorseAiFillGrounding) {
  const visible = geminiTexts(body, false);
  const first = parseAnswerTexts(input, visible, grounded);
  if (first.profile || first.reason !== "json_parse_failed") return first;
  const all = geminiTexts(body, true);
  if (all.join("\n") === visible.join("\n")) return first;
  return parseAnswerTexts(input, all, grounded);
}

function answerTextLength(body: Record<string, unknown>) {
  const visible = geminiTexts(body, false);
  const texts = visible.length ? visible : geminiTexts(body, true);
  return texts.join("\n").length;
}

function logDiscardedGemini200(input: {
  model: string;
  candidateCount: number;
  textLength: number;
  finishReason: string | null;
  groundingChunkCount: number;
  groundingQueryCount: number;
  reason: HorseAiFillRejectReason;
}) {
  console.warn("[horse-ai-fill] discarded Gemini 200", {
    model: input.model,
    candidateCount: input.candidateCount,
    textLength: input.textLength,
    finishReason: input.finishReason,
    groundingChunkCount: input.groundingChunkCount,
    groundingQueryCount: input.groundingQueryCount,
    reason: input.reason,
  });
}

export async function lookupHorseAiFill(input: HorseAiFillRequest): Promise<{
  profile: HorseAiFillProfile | null;
  usage: DamGeminiUsage;
  grounded: string[];
  transient: boolean;
  reason: string | null;
  status?: number | null;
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
  const run = async (chosen: string, thinking: boolean, prompt = promptFor(input)) => {
    const remaining = deadline - Date.now();
    if (remaining < 50) return { status: 408, body: null as Record<string, unknown> | null, model: chosen };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const response = await callGemini(chosen, prompt, key, controller.signal, thinking);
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

  // Grounded Gemini 3 can return citations and no final text when thinking is on.
  let answer = await run(model, false);
  if (answer.status === 400) answer = await run(model, false);
  if (answer.status === 404 && !explicitGeminiModel() && model !== GEMINI_NOT_FOUND_FALLBACK) {
    answer = await run(GEMINI_NOT_FOUND_FALLBACK, false);
  }
  if (!answer.body) {
    return {
      profile: null,
      usage: emptyUsage(answer.model, answer.status),
      grounded: [],
      transient: true,
      status: answer.status,
      reason: answer.status == null ? "Gemini request failed." : answer.status === 408 ? "Gemini timed out." : `Gemini returned HTTP ${answer.status}.`,
    };
  }

  const readUsage = (body: Record<string, unknown>) => {
    const usageMeta = body.usageMetadata && typeof body.usageMetadata === "object"
      ? (body.usageMetadata as Record<string, unknown>)
      : {};
    return {
      inputTokens: Number(usageMeta.promptTokenCount ?? 0) || 0,
      outputTokens: (Number(usageMeta.candidatesTokenCount ?? 0) || 0) + (Number(usageMeta.thoughtsTokenCount ?? 0) || 0),
      groundingQueries: groundingQueryCount(body),
    };
  };
  const parseBody = (body: Record<string, unknown>) => {
    const grounded = groundingLinks(body);
    const parsed = profileFromAnswer(input, body, grounded);
    return { grounded, parsed };
  };

  let tokens = readUsage(answer.body);
  let parsedAnswer = parseBody(answer.body);
  let body = answer.body;
  const addUsage = (next: Record<string, unknown>) => {
    const extra = readUsage(next);
    tokens = {
      inputTokens: tokens.inputTokens + extra.inputTokens,
      outputTokens: tokens.outputTokens + extra.outputTokens,
      groundingQueries: tokens.groundingQueries + extra.groundingQueries,
    };
  };
  if (!parsedAnswer.parsed.profile && parsedAnswer.parsed.reason === "json_parse_failed") {
    const retry = await run(answer.model, false, jsonOnlyPrompt(input));
    if (retry.body) {
      addUsage(retry.body);
      answer = retry;
      body = retry.body;
      parsedAnswer = parseBody(retry.body);
    }
  }

  const extraFields = (profile: HorseAiFillProfile | null) =>
    profile ? filledAndMissing(profile, input).filledFields.length : 0;
  const needsNameFallback =
    input.mode === "registered" &&
    !!input.name &&
    !!input.sire &&
    ((!parsedAnswer.parsed.profile && parsedAnswer.parsed.reason === "sire_mismatch") ||
      (!!parsedAnswer.parsed.profile && extraFields(parsedAnswer.parsed.profile) === 0));
  if (needsNameFallback) {
    const fallback = await run(answer.model, false, nameOnlyPrompt(input));
    if (fallback.body) {
      addUsage(fallback.body);
      const fallbackParsed = parseBody(fallback.body);
      const fallbackProfile = fallbackParsed.parsed.profile;
      const fallbackBetter =
        !!fallbackProfile &&
        extraFields(fallbackProfile) > extraFields(parsedAnswer.parsed.profile);
      const fallbackRecovered = !parsedAnswer.parsed.profile && !!fallbackProfile;
      if (fallbackBetter || fallbackRecovered) {
        answer = fallback;
        body = fallback.body;
        parsedAnswer = fallbackParsed;
      }
    }
  }

  const usage: DamGeminiUsage = {
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    groundingQueries: tokens.groundingQueries,
    estimatedUsd: estimateLookupUsd(tokens),
    model: answer.model,
    httpStatus: answer.status,
  };
  const grounded = parsedAnswer.grounded;
  const profile = parsedAnswer.parsed.profile;
  const discardReason = !profile
    ? (parsedAnswer.parsed.reason ?? "json_parse_failed")
    : filledAndMissing(profile, input).filledFields.length
      ? null
      : "no_extra_fields";
  if (discardReason) {
    logDiscardedGemini200({
      model: answer.model,
      candidateCount: candidateList(body).length,
      textLength: answerTextLength(body),
      finishReason: finishReasonOf(body),
      groundingChunkCount: groundingChunkCount(body),
      groundingQueryCount: webSearchQueryCount(body),
      reason: discardReason,
    });
  }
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
  transient?: boolean;
  provider?: HorseAiFillProvider;
  providerFailures?: HorseAiFillProviderFailure[];
  code?: HorseAiFillResult["code"];
  liveLookupUnavailable?: boolean;
  source?: LiveLookupSource;
  candidates?: HorseAiFillCandidate[];
  fieldConfidence?: HorseAiFillResult["fieldConfidence"];
  timedOutSources?: string[];
}): HorseAiFillResult {
  const { filledFields, missingFields } = filledAndMissing(input.profile, input.request);
  const timedOutSources = input.timedOutSources ?? [];
  const partial = timedOutSources.length > 0 || (input.matched && (input.request.mode === "unregistered" || registeredPartial(input.profile)));
  const transient = input.transient === true;
  return {
    matched: input.matched,
    partial,
    profile: input.profile,
    filledFields,
    missingFields,
    sources: input.sources,
    note: input.note,
    billing: input.billing,
    transient,
    provider: input.provider ?? "none",
    providerFailures: input.providerFailures ?? [],
    code: input.code ?? (input.matched ? "matched" : transient ? "live_lookup_unavailable" : "not_found"),
    liveLookupUnavailable: input.liveLookupUnavailable === true,
    source: input.source ?? (input.matched ? (input.provider === "stored" ? "stayblz_records" : "public_records") : "none"),
    candidates: input.candidates ?? [],
    fieldConfidence: input.fieldConfidence ?? {
      registrationNumber: input.profile.registrationNumber ? (input.provider === "stored" ? "stored" : "provider") : null,
    },
    timedOutSources,
  };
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

function xaiCitations(body: Record<string, unknown>) {
  const citations: string[] = [];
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
        const url = httpsUrl((note as { url?: unknown }).url);
        if (url && !citations.includes(url)) citations.push(url);
      }
    }
  }
  return citations;
}

async function lookupHorseAiFillXai(input: HorseAiFillRequest): Promise<{
  profile: HorseAiFillProfile | null;
  grounded: string[];
  transient: boolean;
  reason: string | null;
  status?: number | null;
}> {
  if (process.env.NODE_ENV === "test" && !fetcher) {
    return { profile: null, grounded: [], transient: true, reason: "Tests do not call live xAI." };
  }
  if (!webSearchEnabled()) {
    return { profile: null, grounded: [], transient: false, reason: "xAI web search is off." };
  }
  const connection = aiConnection();
  if (!connection) {
    return { profile: null, grounded: [], transient: false, reason: "xAI key is not set." };
  }
  const send = fetcher ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), xaiTimeoutMs());
  try {
    const response = await send(`${connection.baseUrl}/responses`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${connection.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzAI/1.0",
      },
      body: JSON.stringify({
        model: (process.env.STAYBLZ_AI_WEB_SEARCH_MODEL ?? "").trim() || (connection.model.startsWith("grok-3") ? "grok-4-fast-non-reasoning" : connection.model),
        input: promptFor(input),
        tools: [{ type: "web_search" }],
      }),
    });
    if (!response.ok) {
      console.warn(`[horse-ai-fill] xAI returned HTTP ${response.status}`);
      return { profile: null, grounded: [], transient: true, status: response.status, reason: `xAI returned HTTP ${response.status}.` };
    }
    const body = (await response.json()) as Record<string, unknown>;
    const text = xaiOutputText(body);
    const grounded = xaiCitations(body);
    const parsed = input.mode === "unregistered"
      ? parseUnregisteredAiFillResult(text, input, grounded)
      : parseRegisteredAiFillResult(text, input, grounded);
    if (!parsed.profile) {
      console.warn("[horse-ai-fill] discarded xAI answer", { reason: parsed.reason ?? "json_parse_failed" });
      return { profile: null, grounded, transient: false, reason: "No verified horse details were found." };
    }
    return { profile: parsed.profile, grounded, transient: false, reason: null };
  } catch (error) {
    const timedOut = aborted(error);
    console.warn(`[horse-ai-fill] xAI ${timedOut ? "timed out" : "request failed"}`);
    return { profile: null, grounded: [], transient: true, status: timedOut ? 408 : null, reason: timedOut ? "xAI timed out." : "xAI request failed." };
  } finally {
    clearTimeout(timer);
  }
}

function aqhaRegistrationNumber(value: unknown, breed: string | null) {
  const normalized = normalizeHorseAiFillRegistrationNumber(value);
  if (!normalized) return null;
  if (breed && /quarter horse|^qh$/i.test(breed) && !/^[0-9]{7}$/.test(normalized)) return null;
  return normalized;
}

function registrationPrompt(input: HorseAiFillRequest, profile: HorseAiFillProfile) {
  const sire = profile.sire || input.sire;
  const dam = profile.dam || input.dam;
  return [
    `Find the published AQHA registration number of the horse named ${input.name || profile.name}.`,
    sire ? `Sire: ${sire}.` : "",
    dam ? `Dam: ${dam}.` : "",
    "Ask for the AQHA registration number of this horse by name, sire, and dam.",
    "Return JSON only with key registrationNumber.",
    "registrationNumber is the published 7-digit AQHA number only, such as 4847210. Omit labels such as AQHA, QH, or #.",
    "Return null when the number is not published. Do not invent a registration number.",
  ]
    .filter(Boolean)
    .join(" ");
}

async function lookupRegistrationNumber(input: HorseAiFillRequest, profile: HorseAiFillProfile): Promise<string | null> {
  const prompt = registrationPrompt(input, profile);
  const key = geminiKey();
  if (key && !(process.env.NODE_ENV === "test" && !fetcher)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs());
    try {
      const response = await callGemini(geminiModel(), prompt, key, controller.signal, false);
      if (response.ok) {
        const body = (await response.json()) as Record<string, unknown>;
        const text = geminiTexts(body, true).join("\n");
        const record = readFillRecords(text)[0] ?? {};
        const number = aqhaRegistrationNumber(record.registrationNumber ?? record.registration_number, profile.breed);
        if (number) return number;
      }
    } catch {
      // Fall through to xAI.
    } finally {
      clearTimeout(timer);
    }
  }
  if (!webSearchEnabled()) return null;
  const connection = aiConnection();
  if (!connection) return null;
  const send = fetcher ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), xaiTimeoutMs());
  try {
    const response = await send(`${connection.baseUrl}/responses`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${connection.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzAI/1.0",
      },
      body: JSON.stringify({
        model: (process.env.STAYBLZ_AI_WEB_SEARCH_MODEL ?? "").trim() || (connection.model.startsWith("grok-3") ? "grok-4-fast-non-reasoning" : connection.model),
        input: prompt,
        tools: [{ type: "web_search" }],
      }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Record<string, unknown>;
    const record = readFillRecords(xaiOutputText(body))[0] ?? {};
    return aqhaRegistrationNumber(record.registrationNumber ?? record.registration_number, profile.breed);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function withRegistration(profile: HorseAiFillProfile, input: HorseAiFillRequest, provider: HorseAiFillProvider) {
  if (profile.registrationNumber) {
    return {
      profile,
      fieldConfidence: { registrationNumber: provider === "stored" ? "stored" as const : "provider" as const },
    };
  }
  if (provider !== "stored") return { profile, fieldConfidence: { registrationNumber: null } };
  const found = await lookupRegistrationNumber(input, profile);
  if (!found) return { profile, fieldConfidence: { registrationNumber: null } };
  return {
    profile: { ...profile, registrationNumber: found },
    fieldConfidence: { registrationNumber: "provider" as const },
  };
}

type StoredFill = { profile: HorseAiFillProfile | null; timedOut: boolean };

async function storedHorseAiFill(input: HorseAiFillRequest, actorId?: string | null): Promise<StoredFill> {
  if (input.mode !== "registered" || !input.name) return { profile: null, timedOut: false };
  try {
    if (process.env.NODE_ENV === "test" && storedFaultForTests === "busy") {
      throw Object.assign(new Error("database_busy"), { code: "database_busy", name: "DatabaseBusyError" });
    }
    if (process.env.NODE_ENV === "test" && storedFaultForTests === "slow") {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        timer.unref?.();
      });
    }
    const found = await withPublicFactsDeadline(() => loadPublicHorseFacts({
      name: input.name,
      sire: input.sire,
      dam: input.dam || null,
      year: input.foaledYear,
      breed: input.breed,
      userId: actorId,
    }), dbTimeoutMs());
    const fields = found.profileFields;
    const sire = typeof fields.sire === "string" ? fields.sire : null;
    if (input.sire && sire && !horseSireNamesMatch(sire, input.sire)) return { profile: null, timedOut: false };
    const profile: HorseAiFillProfile = {
      ...emptyHorseAiFillProfile(),
      name: input.name,
      breed: typeof fields.breed === "string" ? fields.breed : null,
      sex: typeof fields.sex === "string" ? fields.sex : null,
      foaledYear: typeof fields.foaledYear === "number" ? fields.foaledYear : null,
      color: typeof fields.color === "string" ? fields.color : null,
      sire,
      dam: typeof fields.dam === "string" ? fields.dam : null,
      damSire: typeof fields.damSire === "string" ? fields.damSire : null,
      trainer: typeof fields.trainer === "string" ? fields.trainer : null,
      location: typeof fields.location === "string" ? fields.location : null,
      stateBred: typeof fields.stateBred === "string" ? fields.stateBred : null,
      description: typeof fields.description === "string" ? fields.description : null,
      registrationNumber: fields.registrationNumber != null ? normalizeHorseAiFillRegistrationNumber(fields.registrationNumber) : null,
    };
    if (typeof fields.stateBred !== "string" && typeof found.suggestions.stateBred?.value === "string") {
      profile.stateBred = found.suggestions.stateBred.value;
    }
    return { profile: filledAndMissing(profile, input).filledFields.length ? profile : null, timedOut: false };
  } catch (error) {
    const timedOut = isDatabaseBusy(error) || (error instanceof Error && /database_busy|timeout/i.test(error.message));
    console.warn("[horse-ai-fill] stored public records skipped", error instanceof Error ? error.message : "unknown");
    return { profile: null, timedOut };
  }
}

type ProviderHealth = {
  keyPresent: boolean;
  model: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastLatencyMs: number | null;
  lastOkAt: string | null;
};

const providerHealth: Record<"gemini" | "xai" | "stored", ProviderHealth> = {
  gemini: { keyPresent: false, model: null, lastErrorCode: null, lastErrorMessage: null, lastLatencyMs: null, lastOkAt: null },
  xai: { keyPresent: false, model: null, lastErrorCode: null, lastErrorMessage: null, lastLatencyMs: null, lastOkAt: null },
  stored: { keyPresent: true, model: null, lastErrorCode: null, lastErrorMessage: null, lastLatencyMs: null, lastOkAt: null },
};

function redactSecret(value: string) {
  return value
    .replace(/(?:api[_-]?key|token|bearer|secret)[=: ]+[A-Za-z0-9._\-]{8,}/gi, "[redacted]")
    .replace(/AIza[0-9A-Za-z_\-]{10,}/g, "[redacted]")
    .slice(0, 240);
}

function noteProvider(provider: "gemini" | "xai" | "stored", ok: boolean, latencyMs: number, error?: string | null) {
  const row = providerHealth[provider];
  row.lastLatencyMs = latencyMs;
  if (ok) {
    row.lastOkAt = new Date().toISOString();
    row.lastErrorCode = null;
    row.lastErrorMessage = null;
    return;
  }
  const message = redactSecret(error || "failed");
  row.lastErrorMessage = message;
  row.lastErrorCode = healthErrorCode(null, message);
}

function failureOf(provider: HorseAiFillProvider, reason: string, status?: number | null, timedOut?: boolean): HorseAiFillProviderFailure {
  const classified = classifyLiveLookupFailure({ status, timedOut, reason });
  const code = classified ?? (/not set|off|daily cap/i.test(reason) ? "unconfigured" : "not_found");
  return { provider, reason, code };
}

function logFillOutcome(entry: Record<string, unknown>) {
  console.log("[horse-ai-fill]", JSON.stringify({ ...entry, providerFailures: entry.providerFailures ?? entry.failures ?? [] }));
}

export function horseAiFillHealthSnapshot() {
  const connection = aiConnection();
  providerHealth.gemini.keyPresent = !!geminiKey();
  providerHealth.gemini.model = geminiModel();
  providerHealth.xai.keyPresent = !!connection;
  providerHealth.xai.model = connection
    ? ((process.env.STAYBLZ_AI_WEB_SEARCH_MODEL ?? "").trim() || (connection.model.startsWith("grok-3") ? "grok-4-fast-non-reasoning" : connection.model))
    : null;
  return {
    gemini: { ...providerHealth.gemini, explicitModel: !!explicitGeminiModel() },
    xai: { ...providerHealth.xai, webSearchEnabled: webSearchEnabled() },
    stored: { ...providerHealth.stored },
  };
}

export async function probeHorseAiFillProviders() {
  const startedGemini = Date.now();
  if (!geminiKey()) {
    noteProvider("gemini", false, 0, "GEMINI_API_KEY is not set.");
  } else {
    try {
      const send = fetcher ?? fetch;
      const response = await send(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(geminiModel())}`, {
        method: "GET",
        headers: { "x-goog-api-key": geminiKey() as string, "User-Agent": "StayblzAI/1.0" },
      });
      noteProvider("gemini", response.ok, Date.now() - startedGemini, response.ok ? null : `Gemini returned HTTP ${response.status}.`);
    } catch (error) {
      noteProvider("gemini", false, Date.now() - startedGemini, error instanceof Error ? error.message : "Gemini probe failed.");
    }
  }
  const startedXai = Date.now();
  const connection = aiConnection();
  if (!webSearchEnabled() || !connection) {
    noteProvider("xai", false, 0, !connection ? "xAI key is not set." : "xAI web search is off.");
  } else {
    try {
      const send = fetcher ?? fetch;
      const response = await send(`${connection.baseUrl}/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${connection.apiKey}`, "User-Agent": "StayblzAI/1.0" },
      });
      noteProvider("xai", response.ok, Date.now() - startedXai, response.ok ? null : `xAI returned HTTP ${response.status}.`);
    } catch (error) {
      noteProvider("xai", false, Date.now() - startedXai, error instanceof Error ? error.message : "xAI probe failed.");
    }
  }
  return horseAiFillHealthSnapshot();
}

function cacheKey(actorId: string, request: HorseAiFillRequest) {
  return `${actorId}|${foldHorseName(request.name)}|${foldHorseName(request.sire)}|${request.mode}`;
}

function readFillCache(actorId: string, request: HorseAiFillRequest) {
  const key = cacheKey(actorId, request);
  const hit = fillCache.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) {
    fillCache.delete(key);
    return null;
  }
  return hit.result;
}

function writeFillCache(actorId: string, request: HorseAiFillRequest, result: HorseAiFillResult) {
  if (!result.matched || result.partial || result.timedOutSources.length) return;
  const ttl = cacheTtlMs();
  if (ttl <= 0) return;
  fillCache.set(cacheKey(actorId, request), { expires: Date.now() + ttl, result });
}

function profileComplete(profile: HorseAiFillProfile) {
  return !!(profile.registrationNumber && profile.sire && profile.dam && profile.damSire && profile.sex && profile.foaledYear != null && profile.color);
}

function mergeFillProfiles(parts: Array<HorseAiFillProfile | null | undefined>): HorseAiFillProfile {
  const merged = emptyHorseAiFillProfile();
  for (const part of parts) {
    if (!part) continue;
    for (const field of HORSE_AI_FILL_FIELDS) {
      const current = merged[field];
      const next = part[field];
      if ((current == null || current === "") && next != null && next !== "") {
        (merged as Record<string, unknown>)[field] = next;
      }
    }
    if (part.sire && merged.sire && horseSireNamesMatch(part.sire, merged.sire) && !horseNamesMatch(part.sire, merged.sire)) {
      merged.sire = part.sire;
    }
  }
  return merged;
}

async function storedHorseAiFillBounded(input: HorseAiFillRequest, actorId?: string | null): Promise<StoredFill> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      storedHorseAiFill(input, actorId),
      new Promise<StoredFill>((resolve) => {
        timer = setTimeout(() => resolve({ profile: null, timedOut: true }), dbTimeoutMs());
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fillHorseWithGemini(input: {
  request: HorseAiFillRequest;
  actor: HorseWebActor;
  stableId?: string | null;
}): Promise<HorseAiFillResult> {
  const complimentary = horseWebComplimentary(input.actor);
  const unbilled = horseWebUnbilled(input.actor);
  if (unbilled) noteHorseWebBillingExemption(input.actor);
  const priceCents = horseWebPriceCents();
  const empty = emptyHorseAiFillProfile();
  const cached = readFillCache(input.actor.id, input.request);
  if (cached) {
    return {
      ...cached,
      billing: { ...cached.billing, cached: true, billed: false },
    };
  }
  let liveBillingOk = unbilled;
  if (!unbilled) {
    try {
      await withAcquireTimeout(400, () => withDatabaseDeadline(dbTimeoutMs(), () => horseWebLiveDecision(input.actor, horseWebReturnTo(input.request.returnTo))));
      liveBillingOk = true;
    } catch (error) {
      if (!isDatabaseBusy(error)) throw error;
      liveBillingOk = false;
    }
  }
  if (!takeUserSlot(input.actor.id)) {
    return resultOf({
      request: input.request,
      matched: false,
      profile: empty,
      sources: [],
      note: "AI Fill is paused until tomorrow.",
      billing: billingMeta({ cached: false, complimentary, priceCents }),
      code: "unavailable",
    });
  }
  const dailyBudget = takeAiDailyBudget(input.actor.id);
  if (!dailyBudget.ok) {
    return resultOf({
      request: input.request,
      matched: false,
      profile: empty,
      sources: [],
      note: AI_BUDGET_MESSAGE,
      billing: billingMeta({ cached: false, complimentary, priceCents }),
      code: "unavailable",
    });
  }
  if (input.request.mode === "registered" && input.request.name && !input.request.sire) {
    try {
      const candidates = await withPublicFactsDeadline(() => listStayblzHorseCandidates({ name: input.request.name, userId: input.actor.id }));
      if (candidates.length > 1) {
        return resultOf({
          request: input.request,
          matched: false,
          profile: empty,
          sources: [],
          note: "More than one horse with this name is in Stayblz. Choose the matching sire.",
          billing: billingMeta({ cached: false, complimentary, priceCents }),
          code: "candidates",
          candidates,
          source: "stayblz_records",
        });
      }
    } catch (error) {
      console.warn("[horse-ai-fill] candidate lookup skipped", error instanceof Error ? error.message : "unknown");
    }
  }

  const budget = fillBudgetMs();
  const notFoundBudget = Math.min(budget, notFoundBudgetMs());
  const started = Date.now();
  return fillDeadline.run(started + budget, async () => {
    const failures: HorseAiFillProviderFailure[] = [];
    const timedOutSources: string[] = [];
    const geminiAllowed = liveBillingOk && takeProvider();
    if (!liveBillingOk) failures.push(failureOf("gemini", "Live lookup billing check timed out."));
    else if (!geminiAllowed) failures.push(failureOf("gemini", "AI Fill Gemini daily cap reached."));

    const finishMatch = async (
      profile: HorseAiFillProfile,
      sources: string[],
      provider: HorseAiFillProvider,
      fallback = false,
    ) => {
      const registered = await withRegistration(profile, input.request, provider);
      profile = registered.profile;
      const filledFields = filledAndMissing(profile, input.request).filledFields;
      let billed = false;
      if (!unbilled && filledFields.length && (provider === "gemini" || provider === "xai")) {
        billed = await recordHorseWebLookupCharge({
          userId: input.actor.id,
          stableId: input.stableId ?? null,
          horseName: chargeName(input.request),
          provider,
          priceCents,
        });
      }
      const sireNote = horseSireSpellingCorrected(profile.sire, input.request.sire)
        ? `Sire spelling was corrected to ${profile.sire}.`
        : null;
      const emptyNote = filledFields.length ? null : "No extra verified horse details were found.";
      const liveDown = fallback && liveLookupUnavailable(failures);
      const fallbackNote = liveDown ? "Live lookup unavailable — showing Stayblz data." : null;
      const timeoutNote = timedOutSources.length ? "Some sources timed out. Showing the details verified so far." : null;
      logFillOutcome({ matched: true, provider, failures, providerFailures: failures, liveLookupUnavailable: liveDown, timedOutSources, horse: input.request.name || chargeName(input.request) });
      const result = resultOf({
        request: input.request,
        matched: true,
        profile,
        sources,
        note: [fallbackNote, timeoutNote, sireNote, emptyNote].filter(Boolean).join(" ") || null,
        billing: billingMeta({ cached: false, complimentary, priceCents, billed }),
        transient: false,
        provider,
        providerFailures: failures,
        code: "matched",
        liveLookupUnavailable: liveDown,
        source: provider === "stored" ? "stayblz_records" : "public_records",
        fieldConfidence: registered.fieldConfidence,
        timedOutSources,
      });
      writeFillCache(input.actor.id, input.request, result);
      return result;
    };

    const state = {
      geminiDone: !geminiAllowed,
      xaiDone: false,
      storedDone: false,
      geminiLookup: null as Awaited<ReturnType<typeof lookupHorseAiFill>> | null,
      xaiLookup: null as Awaited<ReturnType<typeof lookupHorseAiFillXai>> | null,
      storedLookup: null as StoredFill | null,
    };

    const geminiWork = geminiAllowed
      ? lookupHorseAiFill(input.request).then((lookup) => {
          state.geminiLookup = lookup;
          state.geminiDone = true;
        })
      : Promise.resolve();
    const xaiWork = liveBillingOk
      ? lookupHorseAiFillXai(input.request).then((lookup) => {
          state.xaiLookup = lookup;
          state.xaiDone = true;
        })
      : Promise.resolve().then(() => {
          state.xaiDone = true;
        });
    const storedWork = storedHorseAiFillBounded(input.request, input.actor.id).then((lookup) => {
      state.storedLookup = lookup;
      state.storedDone = true;
    });

    const pending = Promise.allSettled([geminiWork, xaiWork, storedWork]);
    const snapshot = () => {
      const storedProfile = state.storedLookup?.profile ?? null;
      const geminiProfile = state.geminiLookup?.profile ?? null;
      const xaiProfile = state.xaiLookup?.profile ?? null;
      return {
        storedProfile,
        geminiProfile,
        xaiProfile,
        merged: mergeFillProfiles([geminiProfile, xaiProfile, storedProfile]),
      };
    };

    while (Date.now() - started < budget) {
      const current = snapshot();
      const matched = !!(current.geminiProfile || current.xaiProfile || current.storedProfile);
      if (state.geminiDone && state.xaiDone && state.storedDone) break;
      if (matched && profileComplete(current.merged) && state.storedDone) break;
      if (!matched && state.storedDone && Date.now() - started >= notFoundBudget) break;
      const slice = Math.min(40, budget - (Date.now() - started));
      if (slice <= 0) break;
      await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, slice))]);
    }

    const currentMatch = snapshot();
    const haveComplete = !!(currentMatch.geminiProfile || currentMatch.xaiProfile || currentMatch.storedProfile) && profileComplete(currentMatch.merged);
    if ((!state.storedDone || state.storedLookup?.timedOut) && !timedOutSources.includes("stored")) timedOutSources.push("stored");
    if (!haveComplete) {
      if (!state.geminiDone && geminiAllowed) timedOutSources.push("gemini");
      if (!state.xaiDone && liveBillingOk) timedOutSources.push("xai");
    }

    if (state.geminiLookup) {
      noteProvider("gemini", !!state.geminiLookup.profile, Date.now() - started, state.geminiLookup.profile ? null : state.geminiLookup.reason);
      if (!state.geminiLookup.profile) {
        failures.push(failureOf("gemini", state.geminiLookup.reason ?? (state.geminiLookup.transient ? "Gemini lookup failed." : "No verified horse details were found."), state.geminiLookup.status, state.geminiLookup.reason === "Gemini timed out."));
      }
    } else if (geminiAllowed) {
      failures.push(failureOf("gemini", "Gemini timed out.", 408, true));
    }
    if (state.xaiLookup) {
      noteProvider("xai", !!state.xaiLookup.profile, Date.now() - started, state.xaiLookup.profile ? null : state.xaiLookup.reason);
      if (!state.xaiLookup.profile) failures.push(failureOf("xai", state.xaiLookup.reason ?? "xAI lookup failed.", state.xaiLookup.status, state.xaiLookup.reason === "xAI timed out."));
    } else if (liveBillingOk) {
      failures.push(failureOf("xai", "xAI timed out.", 408, true));
    }
    const storedProfile = state.storedLookup?.profile ?? null;
    noteProvider("stored", !!storedProfile, Date.now() - started, storedProfile ? null : state.storedLookup?.timedOut ? "Stored lookup timed out." : "No verified stored public records matched.");
    if (!storedProfile) failures.push(failureOf("stored", state.storedLookup?.timedOut ? "Stored lookup timed out." : "No verified stored public records matched."));

    const current = snapshot();
    const matched = !!(current.geminiProfile || current.xaiProfile || current.storedProfile);
    if (matched) {
      const provider: HorseAiFillProvider = current.geminiProfile ? "gemini" : current.xaiProfile ? "xai" : "stored";
      const sources = [
        ...(current.geminiProfile ? state.geminiLookup?.grounded ?? [] : []),
        ...(current.xaiProfile ? state.xaiLookup?.grounded ?? [] : []),
        ...(current.storedProfile ? ["Stayblz records"] : []),
      ];
      return finishMatch(current.merged, sources, provider, provider === "stored");
    }

    if (!geminiAllowed && liveBillingOk) {
      logFillOutcome({ matched: false, transient: false, provider: "none", failures, providerFailures: failures, timedOutSources, horse: input.request.name || chargeName(input.request) });
      return resultOf({
        request: input.request,
        matched: false,
        profile: empty,
        sources: [],
        note: "AI Fill is paused for today. Try later.",
        billing: billingMeta({ cached: false, complimentary, priceCents }),
        transient: false,
        provider: "none",
        providerFailures: failures,
        code: "unavailable",
        liveLookupUnavailable: liveLookupUnavailable(failures),
        source: "none",
        timedOutSources,
      });
    }

    const liveDown = liveLookupUnavailable(failures) || timedOutSources.length > 0;
    logFillOutcome({ matched: false, transient: liveDown, provider: "none", failures, providerFailures: failures, liveLookupUnavailable: liveDown, timedOutSources, horse: input.request.name || chargeName(input.request) });
    if (liveDown) {
      return resultOf({
        request: input.request,
        matched: false,
        profile: empty,
        sources: [],
        note: "Live lookup is unavailable. Try again.",
        billing: billingMeta({ cached: false, complimentary, priceCents, billed: false }),
        transient: true,
        provider: "none",
        providerFailures: failures,
        code: "live_lookup_unavailable",
        liveLookupUnavailable: true,
        source: "none",
        timedOutSources,
      });
    }
    return resultOf({
      request: input.request,
      matched: false,
      profile: empty,
      sources: [],
      note: "No verified horse details were found.",
      billing: billingMeta({ cached: false, complimentary, priceCents, billed: false }),
      transient: false,
      provider: "none",
      providerFailures: failures,
      code: "not_found",
      liveLookupUnavailable: false,
      source: "none",
      timedOutSources,
    });
  });
}
