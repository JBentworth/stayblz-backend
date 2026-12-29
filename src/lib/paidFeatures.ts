import type { Request } from "express";
import { supabase } from "./supabase";
import { visitorAddress } from "./clientAddress";
import { BillingError } from "./billing/errors";
import { hasActivePaymentMethod, requirePaymentMethodOnFile } from "./billing/engine";

/** The wording a person approved. A price change uses a new version, so the old row stays as the record. */
export const PAID_FEATURE_TERMS_VERSION = "2026-12-17";
/** New Stayblz Texting price. An older $0.05-only approval does not cover setup or the monthly barn fee. */
export const SMS_TERMS_VERSION = "2026-12-29";

export type PaidFeatureKey = "sms" | "bank_link" | "ai_collections" | "postgrid_mail" | "horse_web_lookup" | "barn_assistant";

export interface PaidFeatureOffer {
  featureKey: PaidFeatureKey;
  title: string;
  description: string;
  priceSummary: string;
  priceCents: number;
  billingUnit: "per_segment" | "monthly" | "per_piece" | "per_lookup";
  termsVersion: string;
}

const KEYS: PaidFeatureKey[] = ["sms", "bank_link", "ai_collections", "postgrid_mail", "horse_web_lookup", "barn_assistant"];

function centsFrom(name: string, fallback: number) {
  const raw = (process.env[name] ?? "").trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return value <= 1_000_000 ? value : fallback;
}

function usd(cents: number) {
  const abs = Math.abs(Math.trunc(cents));
  return `${cents < 0 ? "-" : ""}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** Stayblz prices. The words are Stayblz's price, not a third-party pass-through. */
export function paidFeatureCatalog(): PaidFeatureOffer[] {
  const sms = centsFrom("SMS_PRICE_CENTS_PER_SEGMENT", 5);
  const smsSetup = centsFrom("SMS_SETUP_PRICE_CENTS", 2900);
  const smsMonthly = centsFrom("SMS_MONTHLY_PRICE_CENTS", 900);
  const bank = centsFrom("BANK_LINK_PRICE_CENTS_MONTHLY", 900);
  const collections = centsFrom("AI_COLLECTIONS_PRICE_CENTS_MONTHLY", 1900);
  const mail = centsFrom("POSTGRID_PRICE_CENTS_PER_ITEM", 250);
  const horseWeb = centsFrom("HORSE_WEB_LOOKUP_PRICE_CENTS", 10);
  const assistant = centsFrom("BARN_ASSISTANT_PRICE_CENTS_MONTHLY", 4900);
  const termsVersion = PAID_FEATURE_TERMS_VERSION;
  return [
    {
      featureKey: "sms",
      title: "Stayblz Texting",
      description: "Text from the barn. Stayblz bills a one-time setup, a monthly barn fee, and each text segment.",
      priceSummary: `Stayblz Texting — ${usd(smsSetup)} setup, ${usd(smsMonthly)} per month per barn, ${usd(sms)} per text segment`,
      priceCents: sms,
      billingUnit: "per_segment",
      termsVersion: SMS_TERMS_VERSION,
    },
    {
      featureKey: "bank_link",
      title: "Stayblz Bank & Profit Linking",
      description: "Link the barn's bank and read profit. Stayblz bills the barn each month.",
      priceSummary: `Stayblz Bank & Profit Linking — ${usd(bank)} per month per barn`,
      priceCents: bank,
      billingUnit: "monthly",
      termsVersion,
    },
    {
      featureKey: "ai_collections",
      title: "Stayblz Automated Collections",
      description: "Automatic reminders for open invoices. Stayblz bills the barn each month.",
      priceSummary: `Stayblz Automated Collections — ${usd(collections)} per month per barn`,
      priceCents: collections,
      billingUnit: "monthly",
      termsVersion,
    },
    {
      featureKey: "postgrid_mail",
      title: "Stayblz Mailed Checks & Notices",
      description: "Mail a check or a notice. Stayblz bills each mailed item.",
      priceSummary: `Stayblz Mailed Checks & Notices — ${usd(mail)} per mailed item`,
      priceCents: mail,
      billingUnit: "per_piece",
      termsVersion,
    },
    {
      featureKey: "horse_web_lookup",
      title: "Stayblz Horse Web Lookup",
      description: "Look up one horse on the public web. Stayblz bills each live web lookup. A Stayblz record or a saved lookup is not billed. This is a Stayblz price.",
      priceSummary: `Stayblz Horse Web Lookup — ${usd(horseWeb)} per live web lookup`,
      priceCents: horseWeb,
      billingUnit: "per_lookup",
      termsVersion,
    },
    {
      featureKey: "barn_assistant",
      title: "Anna, Stayblz Barn Assistant",
      description: "Chat or talk with Anna. She helps with horse billing, reminders, nomination payments, and Barn Office setup. Stayblz bills the barn each month.",
      priceSummary: `Anna, Stayblz Barn Assistant — ${usd(assistant)} per month per barn`,
      priceCents: assistant,
      billingUnit: "monthly",
      termsVersion,
    },
  ];
}

export function smsSetupPriceCents() {
  return centsFrom("SMS_SETUP_PRICE_CENTS", 2900);
}

export function smsMonthlyPriceCents() {
  return centsFrom("SMS_MONTHLY_PRICE_CENTS", 900);
}

/** Anna prices Jason approved. Every figure still comes from env, with these defaults. */
export function barnAssistantOffer() {
  const monthly = centsFrom("BARN_ASSISTANT_PRICE_CENTS_MONTHLY", 4900);
  const yearly = centsFrom("BARN_ASSISTANT_PRICE_CENTS_YEARLY", 49000);
  const founding = centsFrom("BARN_ASSISTANT_FOUNDING_PRICE_CENTS_MONTHLY", 2900);
  const foundingMonths = centsFrom("BARN_ASSISTANT_FOUNDING_MONTHS", 3);
  const plus = centsFrom("BARN_ASSISTANT_PLUS_PRICE_CENTS_MONTHLY", 7900);
  return {
    monthlyCents: monthly,
    yearlyCents: yearly,
    foundingMonthlyCents: founding,
    foundingMonths,
    plusMonthlyCents: plus,
    monthlySummary: `${usd(monthly)} per month per barn`,
    yearlySummary: `${usd(yearly)} per year per barn`,
    foundingSummary: `${usd(founding)} per month for ${foundingMonths} months`,
    plusSummary: `${usd(plus)} per month per barn`,
    approved: true,
  };
}

export function paidFeature(key: string): PaidFeatureOffer | null {
  return paidFeatureCatalog().find((feature) => feature.featureKey === key) ?? null;
}

export function isPaidFeatureKey(key: string): key is PaidFeatureKey {
  return KEYS.includes(key as PaidFeatureKey);
}

function missingTable(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  const message = String(error.message ?? "");
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    (/paid_feature_consents/i.test(message) && /does not exist|schema cache|Could not find the table/i.test(message))
  );
}

interface ConsentRow {
  id: string;
  stable_id: string | null;
  user_id: string;
  feature_key: string;
  price_summary: string;
  price_cents: number | null;
  billing_unit: string;
  terms_version: string;
  accepted_at: string;
}

function guide(feature: PaidFeatureOffer) {
  return {
    featureKey: feature.featureKey,
    title: feature.title,
    priceSummary: feature.priceSummary,
    billingUnit: feature.billingUnit,
    termsVersion: feature.termsVersion,
    billingMethodsPath: "/billing/methods",
  };
}

async function rowsFor(stableId: string | null, userId: string | null): Promise<ConsentRow[] | "missing"> {
  let query = supabase
    .from("paid_feature_consents")
    .select("id,stable_id,user_id,feature_key,price_summary,price_cents,billing_unit,terms_version,accepted_at")
    .is("revoked_at", null)
    .order("accepted_at", { ascending: false });
  if (stableId) query = query.eq("stable_id", stableId);
  if (userId) query = query.eq("user_id", userId);
  const { data, error } = await query;
  if (error) {
    if (missingTable(error)) return "missing";
    throw new BillingError(503, "consent_unavailable", "Paid feature records aren't ready yet.");
  }
  return (data ?? []) as ConsentRow[];
}

export async function listPaidFeatureConsents(userId: string, stableId: string) {
  let hasPaymentMethod = false;
  try {
    hasPaymentMethod = (await hasActivePaymentMethod(userId)).hasPaymentMethodOnFile;
  } catch (error) {
    if (!(error instanceof BillingError)) throw error;
    hasPaymentMethod = false;
  }
  const rows = await rowsFor(stableId, null);
  const saved = rows === "missing" ? [] : rows;
  return {
    hasPaymentMethod,
    features: paidFeatureCatalog().map((feature) => {
      const row = saved.find((item) => item.feature_key === feature.featureKey && item.terms_version === feature.termsVersion);
      return {
        ...feature,
        approved: !!row,
        acceptedAt: row?.accepted_at ?? null,
        acceptedByUserId: row?.user_id ?? null,
      };
    }),
  };
}

export async function acceptPaidFeatureConsent(input: {
  userId: string;
  stableId: string | null;
  body: { featureKey?: unknown; accepted?: unknown; termsVersion?: unknown };
  ip: string | null;
  userAgent: string | null;
}) {
  if (input.body?.accepted !== true) {
    throw new BillingError(400, "consent_required", "Approve the Stayblz price before continuing.");
  }
  const key = typeof input.body.featureKey === "string" ? input.body.featureKey : "";
  const feature = paidFeature(key);
  if (!feature) throw new BillingError(400, "invalid_feature", "That feature isn't a Stayblz paid feature.");
  if (input.body.termsVersion !== feature.termsVersion) {
    throw new BillingError(400, "terms_changed", "Review the current Stayblz price and approve it again.");
  }
  const stableId = input.stableId && input.stableId.trim() ? input.stableId : null;
  if (!stableId && feature.featureKey !== "horse_web_lookup") {
    throw new BillingError(403, "stable_required", "Choose a stable you belong to.");
  }
  const ip = input.ip && input.ip !== "unknown" ? input.ip.slice(0, 80) : null;
  const userAgent = input.userAgent ? input.userAgent.slice(0, 300) : null;
  const { data, error } = await supabase
    .from("paid_feature_consents")
    .insert({
      stable_id: stableId,
      user_id: input.userId,
      feature_key: feature.featureKey,
      price_summary: feature.priceSummary,
      price_cents: feature.priceCents,
      billing_unit: feature.billingUnit,
      terms_version: feature.termsVersion,
      ip_address: ip,
      user_agent: userAgent,
    })
    .select("id,stable_id,user_id,feature_key,price_summary,price_cents,billing_unit,terms_version,accepted_at")
    .single();
  if (error || !data) {
    if (missingTable(error)) throw new BillingError(503, "consent_unavailable", "Paid feature records aren't ready yet.");
    throw new BillingError(503, "consent_unavailable", "The approval couldn't be saved. Try again.");
  }
  const row = data as ConsentRow;
  return {
    id: row.id,
    stableId: row.stable_id,
    userId: row.user_id,
    featureKey: row.feature_key,
    priceSummary: row.price_summary,
    priceCents: row.price_cents,
    billingUnit: row.billing_unit,
    termsVersion: row.terms_version,
    acceptedAt: row.accepted_at,
  };
}

/**
 * A paid write needs a card or bank on file (once paywalls are on), then a stored approval of the current price.
 * Staff skip both, matching the payment-method gate, so existing staff tests stay open.
 * A missing table fails closed with 503.
 * Barn text sends go through the same check. A missing approval there is a 402, and autopilot sends the reminder as email instead.
 */
export async function requirePaidFeatureConsent(
  user: { id: string; role: string },
  featureKey: PaidFeatureKey,
  stableId: string | null,
) {
  if (user.role === "admin" || user.role === "superadmin") return;
  const feature = paidFeature(featureKey);
  if (!feature) throw new BillingError(400, "invalid_feature", "That feature isn't a Stayblz paid feature.");
  try {
    await requirePaymentMethodOnFile(user);
  } catch (error) {
    if (error instanceof BillingError && error.code === "PAYMENT_METHOD_REQUIRED") {
      throw new BillingError(error.status, error.code, error.message, { ...error.extra, ...guide(feature) });
    }
    throw error;
  }
  const rows = await rowsFor(stableId, stableId ? null : user.id);
  if (rows === "missing") {
    throw new BillingError(503, "consent_unavailable", "Paid feature records aren't ready yet.");
  }
  const row = stableId
    ? rows.find((item) => item.feature_key === feature.featureKey && item.terms_version === feature.termsVersion)
    : rows.find((item) => item.feature_key === feature.featureKey && item.user_id === user.id && item.terms_version === feature.termsVersion);
  if (!row) {
    throw new BillingError(
      402,
      "FEATURE_CONSENT_REQUIRED",
      `Approve ${feature.priceSummary} before using this.`,
      guide(feature),
    );
  }
}

export function consentRequestMeta(req: Request) {
  const agent = req.get("user-agent");
  return {
    ip: visitorAddress(req),
    userAgent: agent ? agent.slice(0, 300) : null,
  };
}
