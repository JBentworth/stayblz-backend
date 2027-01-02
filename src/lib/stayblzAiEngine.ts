import { createHash } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { APP_ZONE } from "./appTime";
import { billingSettings, hasActivePaymentMethod } from "./billing/engine";
import { BillingError } from "./billing/errors";
import { noteStayblzAiProvider, outcomeFromHttp } from "./stayblzAiProviderStatus";
import type { User } from "../types";
import { noteAiProviderHttp, noteAiProviderOutcome } from "./aiProviderOutcomes";

/**
 * Stayblz AI. $19/month, 100 included runs, and $0.25 per extra run are Stayblz prices.
 * They are not a third-party pass-through. Admins, superadmins, and an optional email
 * allowlist use Stayblz AI without a card and without an overage charge.
 * While Paid access is off, every signed-in member can use Stayblz AI with no card.
 * A missing migration answers 503. A missing API key answers 503 and never invents a reply.
 */

export const FEATURES = [
  "barn_copilot",
  "sale_hip_analyze",
  "stallion_match",
  "race_briefing",
  "invoice_draft",
  "listing_writer",
  "claiming_value",
] as const;

export type StayblzAiFeature = (typeof FEATURES)[number];
export type StayblzAiUsageFeature = StayblzAiFeature | "global_assistant";

export const BILLING_RETURN_PATH = "/billing/methods?returnTo=/ai";
export const PAYMENT_REQUIRED_BODY = {
  error: "Add a payment method to use Stayblz AI.",
  code: "PAYMENT_METHOD_REQUIRED",
  returnTo: BILLING_RETURN_PATH,
} as const;

const DEFAULT_PRICE_CENTS = 1900;
const DEFAULT_INCLUDED_CREDITS = 100;
const DEFAULT_OVERAGE_CENTS = 25;
const XAI_BASE = "https://api.x.ai/v1";
const XAI_MODEL = "grok-3-mini";
const OPENAI_BASE = "https://api.openai.com/v1";
const OPENAI_MODEL = "gpt-4o-mini";

export const GUARDRAILS = [
  "You are Stayblz AI, helping a signed-in Stayblz member with their own barn, horses, and drafts.",
  "The price of Stayblz AI is a Stayblz price. Do not describe it as a third-party pass-through.",
  "NEVER fabricate stats, earnings, pedigrees, race results, or vet or sales facts.",
  "Use only the facts in the user message. If a fact is not there, leave it out.",
  'Say "Registry papers on file" when papers are on file. NEVER say "Verified owner".',
  "Always include notChecked: an array of the data you were not given and did not check.",
  "NEVER send, email, text, or post anything to a barn's clients. Drafts only, for explicit owner approval.",
  "Return one JSON object and nothing else.",
].join(" ");

export class StayblzAiUnavailable extends Error {
  readonly status = 503;
  readonly code: string;
  constructor(code = "stayblz_ai_unavailable", message = "Stayblz AI isn't ready yet.") {
    super(message);
    this.code = code;
  }
}

type Row = Record<string, unknown>;

export interface StayblzAiPricing {
  priceCents: number;
  includedCredits: number;
  overageCents: number;
}

export interface StayblzAiPeriodUsage {
  creditsUsed: number;
  creditsRemaining: number | null;
  overageRuns: number;
  overageCentsAccrued: number;
}

export interface StayblzAiStatus extends StayblzAiPricing, StayblzAiPeriodUsage {
  available: boolean;
  complimentary: boolean;
  paywallsOff: boolean;
  hasAccess: boolean;
  consented: boolean;
  hasConsent: boolean;
  hasPaymentMethod: boolean;
  billingDown: boolean;
  consentText: string;
  priceFormatted: string;
  overageFormatted: string;
  billingReturnPath: string;
  aiConfigured: boolean;
  byFeature: FeatureUsage[];
}

export interface RunUsage extends StayblzAiPeriodUsage {
  feature: StayblzAiFeature;
  creditsUsedThisRun: number;
  overageCents: number;
  inputTokens: number;
  outputTokens: number;
  model: string;
  used: number;
  included: number;
  remaining: number | null;
  overage: number;
  cycle: string;
  byFeature: FeatureUsage[];
}

export interface AiConnection {
  apiKey: string;
  baseUrl: string;
  model: string;
  source: "stayblz" | "xai" | "openai";
}

function whole(raw: string, fallback: number, max: number) {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return fallback;
  const value = Number(text);
  return value <= max ? value : fallback;
}

export function stayblzAiPricing(): StayblzAiPricing {
  return {
    priceCents: whole(process.env.STAYBLZ_AI_PRICE_CENTS ?? "", DEFAULT_PRICE_CENTS, 1_000_000),
    includedCredits: whole(process.env.STAYBLZ_AI_INCLUDED_CREDITS ?? "", DEFAULT_INCLUDED_CREDITS, 100_000),
    overageCents: whole(process.env.STAYBLZ_AI_OVERAGE_CENTS ?? "", DEFAULT_OVERAGE_CENTS, 100_000),
  };
}

export function money(cents: number) {
  const dollars = cents / 100;
  const body = Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2);
  return `$${body}`;
}

export function consentCopy(pricing: StayblzAiPricing = stayblzAiPricing()) {
  return `Stayblz AI is ${money(pricing.priceCents)}/month. That Stayblz price includes ${pricing.includedCredits} Stayblz AI runs each month. Each extra Stayblz AI run is ${money(pricing.overageCents)}. This is a Stayblz price. I agree to this Stayblz price.`;
}

export function complimentaryEmails() {
  return (process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS ?? "")
    .split(/[,;\s]+/)
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email.includes("@"));
}

export function isComplimentary(user: { role?: string; platformRole?: string | null; email?: string | null }) {
  if (user.role === "admin" || user.role === "superadmin") return true;
  if (user.platformRole === "admin" || user.platformRole === "superadmin") return true;
  const email = (user.email ?? "").trim().toLowerCase();
  return !!email && complimentaryEmails().includes(email);
}

function envValue(name: string) {
  const value = (process.env[name] ?? "").trim();
  return value || null;
}

function hostOf(baseUrl: string) {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Which OpenAI-compatible chat endpoint this process will call. Null when no key is set. */
export function aiConnection(): AiConnection | null {
  const stayblz = envValue("STAYBLZ_AI_API_KEY");
  const xai = envValue("XAI_API_KEY");
  const openai = envValue("OPENAI_API_KEY");
  const apiKey = stayblz || xai || openai;
  if (!apiKey) return null;
  const source: AiConnection["source"] = stayblz ? "stayblz" : xai ? "xai" : "openai";
  const xaiDefault = source === "xai" || (source === "stayblz" && !!xai) || (source === "stayblz" && !openai);
  const baseDefault = xaiDefault ? XAI_BASE : OPENAI_BASE;
  const modelDefault = xaiDefault ? XAI_MODEL : OPENAI_MODEL;
  const baseUrl = (envValue("STAYBLZ_AI_BASE_URL") ?? baseDefault).replace(/\/+$/, "");
  const host = hostOf(baseUrl);
  const hostDefault = host === "api.x.ai" ? XAI_MODEL : host === "api.openai.com" ? OPENAI_MODEL : modelDefault;
  const requested = envValue("STAYBLZ_AI_MODEL");
  // Chat can be switched to Gemini with STAYBLZ_AI_MODEL=gemini-*. The OpenAI-compatible
  // tool path must keep the xAI or OpenAI default instead of sending that name onward.
  const model = requested && !(/^gemini-/i.test(requested) && host !== "generativelanguage.googleapis.com") ? requested : hostDefault;
  return { apiKey, baseUrl, model, source };
}

export function aiConfigured() {
  return geminiFlashConnection() != null || aiConnection() != null;
}

/**
 * Invoice drafts use Gemini first when GEMINI_API_KEY is set.
 * Other Stayblz AI tools keep the xAI/OpenAI order unless
 * STAYBLZ_AI_TOOLS_GEMINI is exactly on.
 */
export function stayblzAiGeminiFirst(feature: StayblzAiFeature) {
  if (!geminiFlashConnection()) return false;
  if (feature === "invoice_draft") return true;
  return (process.env.STAYBLZ_AI_TOOLS_GEMINI ?? "").trim().toLowerCase() === "on";
}

const GEMINI_HOST_NAME = "generativelanguage.googleapis.com";
/** Flash-tier default. This billed project already uses gemini-3.8-flash; gemini-2.5-flash 404s on new keys. */
const DEFAULT_GEMINI_CHAT_MODEL = "gemini-3.8-flash";
const DEFAULT_GEMINI_TIER1_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_GEMINI_TIER4_MODEL = "gemini-2.5-pro";

export type GeminiRouteTier = 1 | 2 | 3 | 4;

export type GeminiRoute = {
  tier: GeminiRouteTier;
  model: string;
  search: boolean;
};

export type GeminiAssistantConnection = {
  apiKey: string;
  model: string;
  host: string;
};

/**
 * Stayblz AI chat uses Gemini only after an explicit switch.
 * A GEMINI_API_KEY already on the server for horse search does not change chat.
 */
export function assistantUsesGemini() {
  const key = envValue("GEMINI_API_KEY");
  if (!key) return false;
  const provider = (envValue("STAYBLZ_AI_PROVIDER") ?? "").toLowerCase();
  if (provider === "gemini") return true;
  const model = envValue("STAYBLZ_AI_MODEL") ?? "";
  if (/^gemini-/i.test(model)) return true;
  const base = envValue("STAYBLZ_AI_BASE_URL");
  return !!base && hostOf(base) === GEMINI_HOST_NAME;
}

/** Shared Flash connection for Loop 2 engine and Anna wiring. Null when no Gemini key is set. */
export function geminiFlashConnection(): GeminiAssistantConnection | null {
  const apiKey = envValue("GEMINI_API_KEY");
  if (!apiKey) return null;
  const requested = envValue("STAYBLZ_AI_MODEL") ?? "";
  const model = /^gemini-/i.test(requested) ? requested : envValue("GEMINI_MODEL") ?? DEFAULT_GEMINI_CHAT_MODEL;
  return { apiKey, model, host: GEMINI_HOST_NAME };
}

export function geminiAssistantConnection(): GeminiAssistantConnection | null {
  if (!assistantUsesGemini()) return null;
  return geminiFlashConnection();
}

export function assistantChatConfigured() {
  return geminiAssistantConnection() != null || aiConnection() != null;
}

/** Google Search grounding for Stayblz AI chat. Off in tests unless STAYBLZ_AI_WEB_SEARCH=on. */
export function assistantWebSearchEnabled() {
  const flag = (process.env.STAYBLZ_AI_WEB_SEARCH ?? "").trim().toLowerCase();
  if (flag === "off") return false;
  if (process.env.NODE_ENV === "test" && flag !== "on") return false;
  if (geminiAssistantConnection()) return true;
  const connection = aiConnection();
  if (!connection) return flag === "on";
  const host = hostOf(connection.baseUrl);
  return host === "api.x.ai" || host.endsWith(".x.ai") || flag === "on";
}

function narrowedAssistantWebSearchOn() {
  return (process.env.STAYBLZ_AI_NARROW_WEB_SEARCH ?? "").trim().toLowerCase() === "on";
}

function currentAssistantQuestionNeedsWebSearch(message: string) {
  const text = message.toLowerCase();
  if (/^(remind me|set a reminder|open |go to |take me to |navigate)\b/.test(text.trim())) return false;
  if (/\b(remind me|set a reminder)\b/.test(text) && !/\b(race|stakes|stud|entry|pedigree)\b/.test(text)) return false;
  // Stayblz Stallion Directory filters are answered from live DB rows, not a web pre-pass.
  if (/\bstallion directory\b/.test(text) && /\b(recommend|under|below|stud fee|budget)\b/.test(text) && !/\b(cite|sources?)\b/.test(text)) return false;
  if (/\b(cite sources?|sources?)\b/.test(text) && /\b(stakes|schedule|purse|race|graded|weekend|days?)\b/.test(text)) return true;
  return /\b(race|racing|stakes|entry|entries|pedigree|sire|dam|stud fee|stud-fee|claim|claiming|results?|news|current|season|weekend|who won|workout|odds|purse|graded|schedule|cite|thoroughbred|quarter horse|qh|tb|stallion|horse)\b/.test(text);
}

function narrowedAssistantQuestionNeedsWebSearch(message: string) {
  const text = message.toLowerCase();
  if (/^(remind me|set a reminder|open |go to |take me to |navigate)\b/.test(text.trim())) return false;
  if (/\b(remind me|set a reminder)\b/.test(text) && !/\b(race|stakes|stud|entry|pedigree)\b/.test(text)) return false;
  if (/\bstallion directory\b/.test(text) && /\b(recommend|under|below|stud fee|budget)\b/.test(text) && !/\b(cite|sources?)\b/.test(text)) return false;
  if (/\b(barn office|invoice|billing|farrier invoice|my horses?|my barn)\b/.test(text) && !/\b(stakes|stud fee|who won|odds|cite sources?)\b/.test(text)) return false;
  if (/\b(cite sources?|sources?)\b/.test(text) && /\b(stakes|schedule|purse|race|graded|weekend|days?)\b/.test(text)) return true;
  if (/\b(today|tonight|tomorrow|this weekend|this week|current|latest|live|news|odds|who won|scratches|coming up|upcoming|next \d+ days?)\b/.test(text)) return true;
  if (/\b(stakes|graded|stud fee|stud-fee|workout|results?|purse|schedule)\b/.test(text)) return true;
  if (/\b(pedigree|career record|sale price|produce record|black[- ]type|sire|dam)\b/.test(text)) return true;
  return false;
}

export function assistantQuestionNeedsWebSearch(message: string) {
  return narrowedAssistantWebSearchOn()
    ? narrowedAssistantQuestionNeedsWebSearch(message)
    : currentAssistantQuestionNeedsWebSearch(message);
}

function geminiTierModel(tier: GeminiRouteTier) {
  const named =
    tier === 1
      ? envValue("STAYBLZ_AI_GEMINI_TIER1_MODEL")
      : tier === 4
        ? envValue("STAYBLZ_AI_GEMINI_TIER4_MODEL")
        : tier === 3
          ? envValue("STAYBLZ_AI_GEMINI_TIER3_MODEL")
          : envValue("STAYBLZ_AI_GEMINI_TIER2_MODEL");
  if (named) return named;
  if (tier === 1) return DEFAULT_GEMINI_TIER1_MODEL;
  if (tier === 4) return envValue("STAYBLZ_AI_GEMINI_PRO_MODEL") ?? DEFAULT_GEMINI_TIER4_MODEL;
  const requested = envValue("STAYBLZ_AI_MODEL") ?? "";
  if (/^gemini-/i.test(requested) && !/pro/i.test(requested)) return requested;
  return envValue("GEMINI_MODEL") ?? DEFAULT_GEMINI_CHAT_MODEL;
}

/** Flash is the baseline. Flash-Lite is only for trivial nav and reminders. Quality wins ties. */
export function routeGeminiTier(input: {
  message: string;
  feature?: string;
  hasImages?: boolean;
  liveVision?: boolean;
}): GeminiRoute {
  const text = input.message.toLowerCase();
  const feature = (input.feature ?? "").toLowerCase();
  const deep =
    input.hasImages === true ||
    input.liveVision === true ||
    feature === "sale_hip_analyze" ||
    feature === "claiming_value" ||
    /\b(hip|pedigree|photo|claiming strategy|claiming versus|nicking|inbreeding|broodmare|conformation)\b/.test(text);
  const search = assistantQuestionNeedsWebSearch(input.message) || feature === "race_briefing";
  if (deep) return { tier: 4, model: geminiTierModel(4), search };
  if (search) return { tier: 3, model: geminiTierModel(3), search: true };
  const trivialNavOrReminder =
    /^(remind me|set a reminder|open |go to |take me to |navigate to )\b/.test(text.trim()) ||
    (/^(hi|hello|hey|thanks|thank you)[\s!.]*$/.test(text.trim()));
  if (trivialNavOrReminder) return { tier: 1, model: geminiTierModel(1), search: false };
  return { tier: 2, model: geminiTierModel(2), search: false };
}

export function geminiUsageModelLabel(route: GeminiRoute) {
  return `${route.model}|t${route.tier}|gs${route.search ? 1 : 0}`.slice(0, 80);
}

function visionCapableModel(model: string) {
  return /vision|grok-4|gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-4-vision/i.test(model);
}

/** Vision-capable chat model for photo attachments. Does not log or return the API key. */
export function visionModelFor(connection: AiConnection) {
  const override = (process.env.STAYBLZ_AI_VISION_MODEL ?? "").trim();
  if (override) return override;
  if (visionCapableModel(connection.model)) return connection.model;
  const host = hostOf(connection.baseUrl);
  if (host === "api.x.ai" || connection.source === "xai") return "grok-2-vision-1212";
  if (host === "api.openai.com" || connection.source === "openai") return "gpt-4o-mini";
  return connection.model;
}

function denverOffsetMinutes(date: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: APP_ZONE,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "0");
  const hour = pick("hour") % 24;
  const asUtc = Date.UTC(pick("year"), pick("month") - 1, pick("day"), hour, pick("minute"), pick("second"));
  return Math.round((asUtc - date.getTime()) / 60000);
}

/** The current Stayblz billing month, America/Denver, as UTC instants. */
const unloggedAssistantRuns = new Map<string, { period: string; count: number }>();

export function resetAssistantChatUsageMemory() {
  unloggedAssistantRuns.clear();
}

export function bumpUnloggedAssistantRun(userId: string) {
  const period = billingPeriod().start;
  const current = unloggedAssistantRuns.get(userId);
  if (!current || current.period !== period) unloggedAssistantRuns.set(userId, { period, count: 1 });
  else current.count += 1;
}

export function unloggedAssistantRunCount(userId: string) {
  const current = unloggedAssistantRuns.get(userId);
  if (!current || current.period !== billingPeriod().start) return 0;
  return current.count;
}

export function billingPeriod(now = new Date()) {
  const label = new Intl.DateTimeFormat("en-CA", { timeZone: APP_ZONE, year: "numeric", month: "2-digit" }).format(now);
  const [year, month] = label.split("-").map(Number);
  const startAnchor = new Date(Date.UTC(year, month - 1, 1, 12, 0, 0));
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  const endAnchor = new Date(Date.UTC(nextYear, nextMonth - 1, 1, 12, 0, 0));
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0) - denverOffsetMinutes(startAnchor) * 60000);
  const end = new Date(Date.UTC(nextYear, nextMonth - 1, 1, 0, 0, 0) - denverOffsetMinutes(endAnchor) * 60000);
  return { start: start.toISOString(), end: end.toISOString() };
}

/** Cycle label the Stayblz AI usage meter shows, such as "Dec 2026". */
export function cycleLabel(now = new Date()) {
  return new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, month: "short", year: "numeric" }).format(now);
}

export function hashIp(ip: string | null) {
  if (!ip || ip === "unknown") return null;
  return createHash("sha256").update(ip).digest("hex");
}

function blank(value: unknown, max: number) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, max);
}

function usageFrom(rows: Row[], complimentary: boolean, included: number): StayblzAiPeriodUsage {
  let creditsUsed = 0;
  let overageRuns = 0;
  let overageCentsAccrued = 0;
  for (const row of rows) {
    creditsUsed += Number(row.credits_used ?? 0);
    const overage = Number(row.overage_cents ?? 0);
    if (overage > 0) {
      overageRuns += 1;
      overageCentsAccrued += overage;
    }
  }
  return {
    creditsUsed,
    creditsRemaining: complimentary ? null : Math.max(0, included - creditsUsed),
    overageRuns,
    overageCentsAccrued,
  };
}

async function readRows(table: string, build: (query: ReturnType<typeof supabase.from>) => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  const result = await build(supabase.from(table));
  if (result.error) {
    if (schemaMissing(result.error)) {
      warnOnce(`stayblz-ai-${table}`, `[stayblz-ai] ${table} is not available yet.`);
      return { rows: [] as Row[], missing: true };
    }
    warnOnce(`stayblz-ai-${table}-error`, `[stayblz-ai] ${table} could not be read.`);
    return { rows: [] as Row[], missing: false, failed: true };
  }
  return { rows: (result.data ?? []) as Row[], missing: false, failed: false };
}

const USAGE_PAGE = 1000;
const USAGE_CAP_USER = 5000;
const USAGE_CAP_PLATFORM = 20000;

async function periodRows(userId: string | null) {
  const period = billingPeriod();
  const cap = userId ? USAGE_CAP_USER : USAGE_CAP_PLATFORM;
  const rows: Row[] = [];
  for (let from = 0; from < cap; from += USAGE_PAGE) {
    const to = Math.min(from + USAGE_PAGE, cap) - 1;
    const found = await readRows("stayblz_ai_usage_logs", () => {
      let query = supabase
        .from("stayblz_ai_usage_logs")
        .select("user_id,feature,credits_used,overage_cents,input_tokens,output_tokens,status,created_at")
        .gte("created_at", period.start)
        .lt("created_at", period.end)
        .order("created_at", { ascending: false })
        .range(from, to);
      if (userId) query = query.eq("user_id", userId);
      return query;
    });
    if (found.missing || found.failed) return { ...found, rows, period };
    rows.push(...found.rows);
    if (found.rows.length < to - from + 1) break;
  }
  return { rows, missing: false, failed: false, period };
}

function isAiStaff(user: User) {
  return user.role === "admin" || user.role === "superadmin" || user.platformRole === "admin" || user.platformRole === "superadmin";
}

async function paymentOnFile(userId: string) {
  try {
    const { appleEntitlementActive } = await import("./appleIap.js");
    if (await appleEntitlementActive(userId, "stayblz.ai")) {
      return { hasPaymentMethod: true, billingDown: false };
    }
  } catch {
    /* Apple purchases are optional until that migration is applied. */
  }
  try {
    const status = await hasActivePaymentMethod(userId);
    return { hasPaymentMethod: status.hasPaymentMethodOnFile, billingDown: false };
  } catch (error) {
    if (error instanceof BillingError) return { hasPaymentMethod: false, billingDown: error.code === "billing_unavailable" };
    throw error;
  }
}

function statusFrom(input: {
  available: boolean;
  complimentary: boolean;
  paywallsOff: boolean;
  consented: boolean;
  hasPaymentMethod: boolean;
  billingDown: boolean;
  usage: StayblzAiPeriodUsage;
  byFeature: FeatureUsage[];
}): StayblzAiStatus {
  const pricing = stayblzAiPricing();
  const free = input.complimentary || input.paywallsOff;
  const consented = free || input.consented;
  const unlocked = free || (!input.billingDown && consented && input.hasPaymentMethod);
  return {
    ...pricing,
    ...input.usage,
    available: input.available,
    complimentary: input.complimentary,
    paywallsOff: input.paywallsOff,
    hasAccess: input.available && unlocked,
    consented,
    hasConsent: consented,
    hasPaymentMethod: input.hasPaymentMethod,
    billingDown: input.billingDown,
    consentText: consentCopy(pricing),
    priceFormatted: `${money(pricing.priceCents)}/month`,
    overageFormatted: money(pricing.overageCents),
    billingReturnPath: BILLING_RETURN_PATH,
    aiConfigured: aiConfigured(),
    byFeature: input.byFeature,
  };
}

export function publicStatus(status: StayblzAiStatus) {
  return {
    priceCents: status.priceCents,
    includedCredits: status.includedCredits,
    overageCents: status.overageCents,
    complimentary: status.complimentary,
    hasAccess: status.hasAccess,
    consented: status.consented,
    hasConsent: status.hasConsent,
    creditsUsed: status.creditsUsed,
    creditsRemaining: status.creditsRemaining,
    overageRuns: status.overageRuns,
    overageCentsAccrued: status.overageCentsAccrued,
    billingReturnPath: status.billingReturnPath,
    aiConfigured: status.aiConfigured,
    configured: status.aiConfigured,
    includedRuns: status.includedCredits,
    available: status.available,
    hasPaymentMethod: status.hasPaymentMethod,
    consentText: status.consentText,
    priceFormatted: status.priceFormatted,
    overageFormatted: status.overageFormatted,
    used: status.creditsUsed,
    included: status.includedCredits,
    remaining: status.creditsRemaining,
    overage: status.overageRuns,
    cycle: cycleLabel(),
    byFeature: status.byFeature,
    usage: {
      used: status.creditsUsed,
      included: status.includedCredits,
      remaining: status.creditsRemaining,
      overage: status.overageRuns,
      cycle: cycleLabel(),
      byFeature: status.byFeature,
    },
  };
}

export async function loadStatus(user: User): Promise<StayblzAiStatus> {
  const complimentary = isComplimentary(user);
  const pricing = stayblzAiPricing();
  const [payment, usage, consents, settings] = await Promise.all([
    paymentOnFile(user.id),
    periodRows(user.id),
    readRows("stayblz_ai_consents", () => supabase.from("stayblz_ai_consents").select("price_cents,included_credits,overage_cents").eq("user_id", user.id).order("created_at", { ascending: false }).limit(20)),
    billingSettings(),
  ]);
  const missing = usage.missing || consents.missing;
  const consented = consents.rows.some(
    (row) => Number(row.price_cents) === pricing.priceCents && Number(row.included_credits) === pricing.includedCredits && Number(row.overage_cents) === pricing.overageCents,
  );
  const paywallsOff = settings.enforcePaywalls !== true;
  const free = complimentary || paywallsOff;
  const periodUsage = usageFrom(usage.rows, free, pricing.includedCredits);
  const extra = unloggedAssistantRunCount(user.id);
  periodUsage.creditsUsed += extra;
  if (!free) periodUsage.creditsRemaining = Math.max(0, pricing.includedCredits - periodUsage.creditsUsed);
  const { aiPaidRunsOn } = await import("./aiPaidRunsConfig.js");
  if (aiPaidRunsOn() && !complimentary) {
    try {
      const { ledgerBalance } = await import("./aiCreditLedger.js");
      periodUsage.creditsRemaining = await ledgerBalance(user.id);
    } catch {
      /* Flag on but the ledger migration is not applied: keep the usage-log remainder. */
    }
  }
  return statusFrom({
    available: !missing && !usage.failed && !consents.failed,
    complimentary,
    paywallsOff,
    consented,
    hasPaymentMethod: payment.hasPaymentMethod,
    usage: periodUsage,
    billingDown: payment.billingDown,
    byFeature: byFeature(usage.rows),
  });
}

function paymentRequired() {
  const error = new BillingError(402, PAYMENT_REQUIRED_BODY.code, PAYMENT_REQUIRED_BODY.error);
  (error as BillingError & { body: typeof PAYMENT_REQUIRED_BODY }).body = PAYMENT_REQUIRED_BODY;
  return error;
}

export function assertAccess(status: StayblzAiStatus) {
  if (!status.available) throw new StayblzAiUnavailable();
  if (status.complimentary || status.paywallsOff) return;
  if (status.billingDown) throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
  if (!status.hasPaymentMethod) throw paymentRequired();
  if (!status.consented) {
    throw new BillingError(402, "CONSENT_REQUIRED", "Approve the Stayblz AI price before using it.", publicStatus(status));
  }
}

export async function recordConsent(user: User, ip: string | null, userAgent: string | null) {
  const status = await loadStatus(user);
  if (!status.available) throw new StayblzAiUnavailable();
  if (status.paywallsOff) return status;
  if (!status.complimentary && status.billingDown) {
    throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
  }
  if (!status.complimentary && !status.hasPaymentMethod) throw paymentRequired();
  const { error } = await supabase.from("stayblz_ai_consents").insert({
    user_id: user.id,
    price_cents: status.priceCents,
    included_credits: status.includedCredits,
    overage_cents: status.overageCents,
    consent_text: status.consentText,
    ip_hash: hashIp(ip),
    user_agent: blank(userAgent, 300),
  });
  if (error) {
    if (schemaMissing(error)) throw new StayblzAiUnavailable();
    warnOnce("stayblz-ai-consent-save", "[stayblz-ai] consent could not be saved.");
    throw new StayblzAiUnavailable("The approval couldn't be saved. Try again.");
  }
  return loadStatus(user);
}

export interface FeatureUsage {
  feature: string;
  runs: number;
  creditsUsed: number;
  overageCents: number;
  inputTokens: number;
  outputTokens: number;
}

function byFeature(rows: Row[]): FeatureUsage[] {
  const map = new Map<string, FeatureUsage>();
  for (const row of rows) {
    const feature = String(row.feature ?? "");
    const current = map.get(feature) ?? { feature, runs: 0, creditsUsed: 0, overageCents: 0, inputTokens: 0, outputTokens: 0 };
    current.runs += 1;
    current.creditsUsed += Number(row.credits_used ?? 0);
    current.overageCents += Number(row.overage_cents ?? 0);
    current.inputTokens += Number(row.input_tokens ?? 0);
    current.outputTokens += Number(row.output_tokens ?? 0);
    map.set(feature, current);
  }
  return [...map.values()].sort((a, b) => a.feature.localeCompare(b.feature));
}

export async function loadUsage(user: User) {
  const status = await loadStatus(user);
  if (!status.available) throw new StayblzAiUnavailable();
  const mine = await periodRows(user.id);
  if (mine.missing || mine.failed) throw new StayblzAiUnavailable();
  const body: Record<string, unknown> = {
    periodStart: mine.period.start,
    periodEnd: mine.period.end,
    creditsUsed: status.creditsUsed,
    creditsRemaining: status.creditsRemaining,
    overageRuns: status.overageRuns,
    overageCentsAccrued: status.overageCentsAccrued,
    complimentary: status.complimentary,
    used: status.creditsUsed,
    included: status.includedCredits,
    remaining: status.creditsRemaining,
    overage: status.overageRuns,
    cycle: cycleLabel(),
    byFeature: byFeature(mine.rows),
    usage: {
      used: status.creditsUsed,
      included: status.includedCredits,
      remaining: status.creditsRemaining,
      overage: status.overageRuns,
      cycle: cycleLabel(),
      byFeature: byFeature(mine.rows),
    },
  };
  const { loadFeatureOutcomes } = await import("./stayblzAiFeatureOutcomes.js");
  body.outcomes = await loadFeatureOutcomes({
    userId: user.id,
    periodStart: mine.period.start,
    periodEnd: mine.period.end,
    usageRows: mine.rows,
  });
  if (isAiStaff(user)) {
    const all = await periodRows(null);
    if (all.missing || all.failed) throw new StayblzAiUnavailable();
    const accounts = new Set(all.rows.map((row) => String(row.user_id ?? "")).filter(Boolean));
    body.platform = {
      accounts: accounts.size,
      runs: all.rows.length,
      creditsUsed: all.rows.reduce((sum, row) => sum + Number(row.credits_used ?? 0), 0),
      overageCentsAccrued: all.rows.reduce((sum, row) => sum + Number(row.overage_cents ?? 0), 0),
      byFeature: byFeature(all.rows),
      outcomes: await loadFeatureOutcomes({
        userId: null,
        periodStart: all.period.start,
        periodEnd: all.period.end,
        usageRows: all.rows,
      }),
    };
  }
  return body;
}

function scrubText(value: string) {
  return value.replace(/verified owner/gi, "Registry papers on file");
}

export function scrubValue(value: unknown): unknown {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubValue(item);
    return out;
  }
  return value;
}

export function stringList(value: unknown, max = 8) {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of value) {
    const text = scrubText(String(item ?? "").trim()).slice(0, 240);
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    list.push(text);
    if (list.length >= max) break;
  }
  return list;
}

function parseModelJson(content: string) {
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const parsed = JSON.parse(trimmed) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not_object");
  return scrubValue(parsed) as Record<string, unknown>;
}

function logModelFailure(input: { host: string; model: string; status?: number | null; errorType: string; errorCode?: string | null; feature: string }) {
  const status = input.status == null ? "none" : String(input.status);
  const code = input.errorCode ? ` code=${input.errorCode}` : "";
  console.warn(`[stayblz-ai] model call failed host=${input.host || "unknown"} model=${input.model} status=${status} error=${input.errorType}${code} feature=${input.feature}`);
}

function providerNameFor(connection: AiConnection): "xai" | "openai" {
  const host = hostOf(connection.baseUrl);
  if (host === "api.openai.com" || connection.source === "openai") return "openai";
  return "xai";
}

function geminiShouldFallback(status: number | null, timeout: boolean) {
  if (timeout) return true;
  if (status == null) return true;
  return status === 402 || status === 429 || status >= 500;
}

function geminiTexts(body: Record<string, unknown>) {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const texts: string[] = [];
  for (const candidate of candidates) {
    const content = candidate && typeof candidate === "object" ? (candidate as Record<string, unknown>).content : null;
    const parts = content && typeof content === "object" && Array.isArray((content as Record<string, unknown>).parts)
      ? ((content as Record<string, unknown>).parts as unknown[])
      : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const row = part as Record<string, unknown>;
      if (row.thought === true) continue;
      if (typeof row.text === "string" && row.text.trim()) texts.push(row.text);
    }
  }
  return texts;
}

function geminiThinkingConfig(model: string) {
  if (/gemini-3/i.test(model)) return { thinkingLevel: "minimal" };
  return { thinkingBudget: 0 };
}

async function geminiJson(
  connection: GeminiAssistantConnection,
  instructions: string,
  facts: unknown,
  timeoutMs: number,
  feature: string,
): Promise<
  | { ok: true; json: Record<string, unknown>; inputTokens: number; outputTokens: number; model: string }
  | { ok: false; status: number | null; timeout: boolean }
> {
  const models = [connection.model, DEFAULT_GEMINI_TIER1_MODEL].filter((model, index, list) => list.indexOf(model) === index);
  let lastStatus: number | null = null;
  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const generationConfig: Record<string, unknown> = {
        temperature: 0,
        responseMimeType: "application/json",
        thinkingConfig: geminiThinkingConfig(model),
      };
      const post = (config: Record<string, unknown>) =>
        fetch(`https://${GEMINI_HOST_NAME}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": connection.apiKey,
            "User-Agent": "StayblzAI/1.0",
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: `${GUARDRAILS} ${instructions}` }] },
            contents: [{ role: "user", parts: [{ text: JSON.stringify(facts) }] }],
            generationConfig: config,
          }),
        });
      let response = await post(generationConfig);
      if (response.status === 400) {
        const retryConfig = { ...generationConfig };
        delete retryConfig.thinkingConfig;
        response = await post(retryConfig);
      }
      lastStatus = response.status;
      if (response.status === 404 && model !== DEFAULT_GEMINI_TIER1_MODEL) continue;
      if (!response.ok) {
        noteStayblzAiProvider("gemini", outcomeFromHttp(response.status), response.status);
        noteAiProviderHttp("gemini", response.status);
        logModelFailure({ host: GEMINI_HOST_NAME, model, status: response.status, errorType: "http", feature });
        return { ok: false, status: response.status, timeout: false };
      }
      noteAiProviderHttp("gemini", response.status);
      const body = (await response.json()) as Record<string, unknown>;
      const content = geminiTexts(body).join("\n");
      if (!content) {
        noteStayblzAiProvider("gemini", "error", response.status);
        logModelFailure({ host: GEMINI_HOST_NAME, model, status: response.status, errorType: "empty", feature });
        return { ok: false, status: response.status, timeout: false };
      }
      try {
        const json = parseModelJson(content);
        const usage = body.usageMetadata && typeof body.usageMetadata === "object" ? (body.usageMetadata as Record<string, unknown>) : {};
        noteStayblzAiProvider("gemini", "ok", response.status);
        return {
          ok: true,
          json,
          inputTokens: Math.max(0, Math.min(2_000_000, Number(usage.promptTokenCount ?? 0) || 0)),
          outputTokens: Math.max(0, Math.min(2_000_000, Number(usage.candidatesTokenCount ?? 0) || 0)),
          model,
        };
      } catch {
        noteStayblzAiProvider("gemini", "error", response.status);
        logModelFailure({ host: GEMINI_HOST_NAME, model, status: response.status, errorType: "syntax", feature });
        return { ok: false, status: response.status, timeout: false };
      }
    } catch (error) {
      const name = error && typeof error === "object" && "name" in error ? String((error as { name?: string }).name ?? "") : "";
      const timeout = name === "AbortError";
      noteStayblzAiProvider("gemini", timeout ? "timeout" : "error", lastStatus);
      noteAiProviderOutcome("gemini", timeout ? "timeout" : "error", lastStatus);
      logModelFailure({
        host: GEMINI_HOST_NAME,
        model,
        errorType: timeout ? "timeout" : "exception",
        errorCode: name || null,
        feature,
      });
      return { ok: false, status: lastStatus, timeout };
    } finally {
      clearTimeout(timer);
    }
  }
  noteStayblzAiProvider("gemini", lastStatus == null ? "error" : outcomeFromHttp(lastStatus), lastStatus);
  return { ok: false, status: lastStatus, timeout: false };
}

async function chat(connection: AiConnection, instructions: string, facts: unknown, timeoutMs = 25000, feature = "stayblz_ai") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const host = hostOf(connection.baseUrl);
  const provider = providerNameFor(connection);
  try {
    const response = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${connection.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzAI/1.0",
      },
      body: JSON.stringify({
        model: connection.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: `${GUARDRAILS} ${instructions}` },
          { role: "user", content: JSON.stringify(facts) },
        ],
      }),
    });
    if (!response.ok) {
      noteStayblzAiProvider(provider, outcomeFromHttp(response.status), response.status);
      if (provider === "xai" || host === "generativelanguage.googleapis.com") {
        noteAiProviderHttp(host === "generativelanguage.googleapis.com" ? "gemini" : "xai", response.status);
      }
      logModelFailure({ host, model: connection.model, status: response.status, errorType: "http", feature });
      throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
    }
    if (provider === "xai" || host === "generativelanguage.googleapis.com") {
      noteAiProviderHttp(host === "generativelanguage.googleapis.com" ? "gemini" : "xai", response.status);
    }
    const body = (await response.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = body.choices?.[0]?.message?.content;
    if (!content) {
      noteStayblzAiProvider(provider, "error", response.status);
      logModelFailure({ host, model: connection.model, status: response.status, errorType: "empty", feature });
      throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
    }
    noteStayblzAiProvider(provider, "ok", response.status);
    return {
      json: parseModelJson(content),
      inputTokens: Math.max(0, Math.min(2_000_000, Number(body.usage?.prompt_tokens ?? 0) || 0)),
      outputTokens: Math.max(0, Math.min(2_000_000, Number(body.usage?.completion_tokens ?? 0) || 0)),
    };
  } catch (error) {
    if (error instanceof StayblzAiUnavailable) throw error;
    const name = error && typeof error === "object" && "name" in error ? String((error as { name?: string }).name ?? "") : "";
    if (name === "AbortError" && (provider === "xai" || host === "generativelanguage.googleapis.com")) {
      noteAiProviderOutcome(host === "generativelanguage.googleapis.com" ? "gemini" : "xai", "timeout", 408);
    }
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: string }).code ?? "") : "";
    if (error instanceof SyntaxError) {
      noteStayblzAiProvider(provider, "error", null);
      logModelFailure({ host, model: connection.model, errorType: "syntax", errorCode: code || null, feature });
      throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
    }
    noteStayblzAiProvider(provider, name === "AbortError" ? "timeout" : "error", null);
    logModelFailure({
      host,
      model: connection.model,
      errorType: name === "AbortError" ? "timeout" : "exception",
      errorCode: code || name || null,
      feature,
    });
    throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
  } finally {
    clearTimeout(timer);
  }
}

async function meter(user: User, feature: StayblzAiFeature, tokens: { inputTokens: number; outputTokens: number }, model: string, complimentary: boolean) {
  const pricing = stayblzAiPricing();
  const prior = await periodRows(user.id);
  if (prior.missing || prior.failed) throw new StayblzAiUnavailable();
  const used = prior.rows.reduce((sum, row) => sum + Number(row.credits_used ?? 0), 0);
  const { aiPaidRunsOn, aiRunWeight } = await import("./aiPaidRunsConfig.js");
  const paid = aiPaidRunsOn();
  const weight = paid ? aiRunWeight(feature) : 1;
  const overage = !paid && !complimentary && used >= pricing.includedCredits;
  if (paid && !complimentary && weight > 0) {
    const { settleAiReservation, chargeAiRuns } = await import("./aiCreditLedger.js");
    const reserved = await settleAiReservation(user, feature);
    if (!reserved) {
      await chargeAiRuns(user.id, weight, feature, `usage:${user.id}:${feature}:${Date.now()}:${Math.random().toString(16).slice(2)}`);
    }
  }
  const { error } = await supabase.from("stayblz_ai_usage_logs").insert({
    user_id: user.id,
    feature,
    credits_used: Math.max(1, weight),
    overage_cents: overage ? pricing.overageCents : 0,
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    model: model.slice(0, 80),
    status: "succeeded",
  });
  if (error) {
    if (schemaMissing(error)) throw new StayblzAiUnavailable();
    warnOnce("stayblz-ai-meter", "[stayblz-ai] a run could not be metered.");
    throw new StayblzAiUnavailable();
  }
  const again = await periodRows(user.id);
  const period = usageFrom(again.rows, complimentary, pricing.includedCredits);
  if (paid && !complimentary) {
    try {
      const { ledgerBalance } = await import("./aiCreditLedger.js");
      period.creditsRemaining = await ledgerBalance(user.id);
    } catch {
      /* Keep the usage-log remainder if the ledger is unavailable. */
    }
  }
  const usage: RunUsage = {
    ...period,
    feature,
    creditsUsedThisRun: paid ? weight : 1,
    overageCents: overage ? pricing.overageCents : 0,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    model,
    used: period.creditsUsed,
    included: pricing.includedCredits,
    remaining: period.creditsRemaining,
    overage: period.overageRuns,
    cycle: cycleLabel(),
    byFeature: byFeature(again.rows),
  };
  return usage;
}

/** Current meter, without charging a run. Used when a briefing falls back to stored facts. */
export async function usageSnapshot(user: User, feature: StayblzAiFeature): Promise<RunUsage> {
  const status = await loadStatus(user);
  assertAccess(status);
  const { aiPaidRunsOn } = await import("./aiPaidRunsConfig.js");
  if (aiPaidRunsOn()) {
    const { releaseAiReservation } = await import("./aiCreditLedger.js");
    await releaseAiReservation(user, feature);
  }
  const pricing = stayblzAiPricing();
  const prior = await periodRows(user.id);
  if (prior.missing || prior.failed) throw new StayblzAiUnavailable();
  const period = usageFrom(prior.rows, status.complimentary || status.paywallsOff, pricing.includedCredits);
  if (aiPaidRunsOn() && !status.complimentary) {
    try {
      const { ledgerBalance } = await import("./aiCreditLedger.js");
      period.creditsRemaining = await ledgerBalance(user.id);
    } catch {
      /* Keep the usage-log remainder if the ledger is unavailable. */
    }
  }
  return {
    ...period,
    feature,
    creditsUsedThisRun: 0,
    overageCents: 0,
    inputTokens: 0,
    outputTokens: 0,
    model: "stored-facts",
    used: period.creditsUsed,
    included: pricing.includedCredits,
    remaining: period.creditsRemaining,
    overage: period.overageRuns,
    cycle: cycleLabel(),
    byFeature: byFeature(prior.rows),
  };
}

/** Meter a finished Stayblz AI run that did not go through the chat model, such as a Gemini hip analysis. */
export async function meterStayblzAiRun(
  user: User,
  feature: StayblzAiFeature,
  tokens: { inputTokens: number; outputTokens: number },
  model: string,
) {
  const status = await loadStatus(user);
  assertAccess(status);
  return meter(user, feature, tokens, model, status.complimentary || status.paywallsOff);
}

/** Calls the model, then meters the run. Refuses when the member has not unlocked Stayblz AI. */
export async function runStayblzAi(
  user: User,
  feature: StayblzAiFeature,
  instructions: string,
  facts: unknown,
  options: { timeoutMs?: number; meter: false },
): Promise<{ json: Record<string, unknown>; usage: null; tokens: { inputTokens: number; outputTokens: number }; model: string }>;
export async function runStayblzAi(
  user: User,
  feature: StayblzAiFeature,
  instructions: string,
  facts: unknown,
  options?: { timeoutMs?: number; meter?: true },
): Promise<{ json: Record<string, unknown>; usage: RunUsage; tokens: { inputTokens: number; outputTokens: number }; model: string }>;
export async function runStayblzAi(
  user: User,
  feature: StayblzAiFeature,
  instructions: string,
  facts: unknown,
  options?: { timeoutMs?: number; meter?: boolean },
) {
  const status = await loadStatus(user);
  assertAccess(status);
  const { aiPaidRunsOn, aiRunWeight } = await import("./aiPaidRunsConfig.js");
  const paid = aiPaidRunsOn();
  if (paid) {
    const { assertPaidAiRunAllowed, reserveAiRuns } = await import("./aiCreditLedger.js");
    const weight = aiRunWeight(feature);
    await assertPaidAiRunAllowed(user, feature, weight);
    await reserveAiRuns(user, feature, weight);
  }
  const timeoutMs = options?.timeoutMs ?? 25000;
  const gemini = stayblzAiGeminiFirst(feature) ? geminiFlashConnection() : null;
  const { takeAiDailyBudget, AI_BUDGET_CODE, AI_BUDGET_MESSAGE } = await import("./aiSpendGuard.js");
  const budget = takeAiDailyBudget(user.id);
  if (!budget.ok) throw new StayblzAiUnavailable(AI_BUDGET_CODE, AI_BUDGET_MESSAGE);
  const connection = aiConnection();
  if (!gemini && !connection) {
    if (paid) {
      const { releaseAiReservation } = await import("./aiCreditLedger.js");
      await releaseAiReservation(user, feature);
    }
    throw new StayblzAiUnavailable("ai_not_configured", "Stayblz AI isn't configured yet.");
  }
  let completed: { json: Record<string, unknown>; inputTokens: number; outputTokens: number };
  let model: string;
  try {
    if (gemini) {
      const modeled = await geminiJson(gemini, instructions, facts, timeoutMs, feature);
      if (modeled.ok) {
        completed = modeled;
        model = modeled.model;
      } else if (connection && geminiShouldFallback(modeled.status, modeled.timeout)) {
        completed = await chat(connection, instructions, facts, timeoutMs, feature);
        model = connection.model;
      } else {
        throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
      }
    } else {
      completed = await chat(connection!, instructions, facts, timeoutMs, feature);
      model = connection!.model;
    }
  } catch (error) {
    if (paid) {
      const { releaseAiReservation } = await import("./aiCreditLedger.js");
      await releaseAiReservation(user, feature);
    }
    throw error;
  }
  if (options?.meter === false) {
    return {
      json: completed.json,
      usage: null,
      tokens: { inputTokens: completed.inputTokens, outputTokens: completed.outputTokens },
      model,
    };
  }
  const usage = await meter(user, feature, completed, model, status.complimentary || status.paywallsOff);
  return { json: completed.json, usage, tokens: { inputTokens: completed.inputTokens, outputTokens: completed.outputTokens }, model };
}
