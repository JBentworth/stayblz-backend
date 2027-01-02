import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";
import { hasActivePaymentMethod } from "./billing/engine";
import { isComplimentary } from "./stayblzAiEngine";
import { paidFeature, type PaidFeatureOffer } from "./paidFeatures";

/**
 * Stayblz price for one live public-web horse lookup.
 * A Stayblz database match and a cached lookup are not billed.
 * Admins, superadmins, and STAYBLZ_AI_COMPLIMENTARY_EMAILS are not billed.
 */

export const HORSE_WEB_LOOKUP_KEY = "horse_web_lookup";
export const HORSE_WEB_RETURN_PATH = "/community/horses";

export type HorseWebActor = {
  id: string;
  role?: string;
  platformRole?: string | null;
  email?: string | null;
};

export type HorseWebBillingMeta = {
  billed: boolean;
  priceCents: number;
  cached: boolean;
  complimentary: boolean;
};

export function horseWebLookupOffer(): PaidFeatureOffer {
  const feature = paidFeature(HORSE_WEB_LOOKUP_KEY);
  if (!feature) throw new BillingError(500, "invalid_feature", "Horse web lookup isn't available.");
  return feature;
}

export function horseWebPriceCents() {
  return horseWebLookupOffer().priceCents;
}

export function horseWebReturnTo(next = HORSE_WEB_RETURN_PATH) {
  const path = next.startsWith("/") ? next : HORSE_WEB_RETURN_PATH;
  return `/billing/methods?returnTo=${path}`;
}

export function horseWebComplimentary(actor: HorseWebActor) {
  return isComplimentary({
    role: actor.role,
    platformRole: actor.platformRole ?? null,
    email: actor.email ?? null,
  });
}

const DEFAULT_BILLING_EXEMPT_EMAIL = "jason.berry208@mail.grokbot.com";

/** A full mailbox only. Domain-only or substring entries never match. */
function exactAllowlistEmail(value: string) {
  const email = value.trim().toLowerCase();
  const at = email.indexOf("@");
  if (at < 1 || at !== email.lastIndexOf("@") || at === email.length - 1) return "";
  if (email.includes(" ") || email.startsWith("@") || email.endsWith("@")) return "";
  return email;
}

/** Comma-separated allowlist. Unset defaults to the live AI Fill smoke account. An empty value exempts nobody. */
export function billingExemptEmails() {
  if (process.env.BILLING_EXEMPT_EMAILS === undefined) return [DEFAULT_BILLING_EXEMPT_EMAIL];
  return process.env.BILLING_EXEMPT_EMAILS.split(",")
    .map((email) => exactAllowlistEmail(email))
    .filter((email) => email.length > 0);
}

export function horseWebBillingExempt(actor: HorseWebActor) {
  const email = exactAllowlistEmail(actor.email ?? "");
  if (!email) return false;
  return billingExemptEmails().some((allowed) => allowed === email);
}

/** Complimentary staff and the billing-exempt smoke account skip the card gate and are not charged. */
export function horseWebUnbilled(actor: HorseWebActor) {
  return horseWebComplimentary(actor) || horseWebBillingExempt(actor);
}

export function noteHorseWebBillingExemption(actor: HorseWebActor) {
  if (!horseWebBillingExempt(actor) || horseWebComplimentary(actor)) return;
  console.info("[horse-web] billing exemption applied", actor.id);
}

function guide(feature: PaidFeatureOffer, returnTo: string) {
  return {
    featureKey: feature.featureKey,
    title: feature.title,
    description: feature.description,
    priceSummary: feature.priceSummary,
    priceCents: feature.priceCents,
    billingUnit: feature.billingUnit,
    termsVersion: feature.termsVersion,
    billingMethodsPath: "/billing/methods",
    setupUrl: "/billing/methods",
    returnTo,
  };
}

/** Payment method, then a stored approval of the current Stayblz price. Throws before any live web call. */
export async function horseWebLiveDecision(actor: HorseWebActor, returnTo = horseWebReturnTo()) {
  const feature = horseWebLookupOffer();
  let method;
  try {
    method = await hasActivePaymentMethod(actor.id);
  } catch (error) {
    if (error instanceof BillingError) throw error;
    throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
  }
  if (!method.hasPaymentMethodOnFile) {
    throw new BillingError(402, "PAYMENT_METHOD_REQUIRED", "Add a card or US bank account before a live web horse lookup.", guide(feature, returnTo));
  }
  const { data, error } = await supabase
    .from("paid_feature_consents")
    .select("id,price_cents,terms_version")
    .eq("user_id", actor.id)
    .eq("feature_key", feature.featureKey)
    .eq("terms_version", feature.termsVersion)
    .is("revoked_at", null)
    .order("accepted_at", { ascending: false })
    .limit(20);
  if (error) {
    if (schemaMissing(error)) throw new BillingError(503, "consent_unavailable", "Paid feature records aren't ready yet.");
    throw new BillingError(503, "consent_unavailable", "Paid feature records aren't ready yet.");
  }
  const approved = (data ?? []).some((row) => Number(row.price_cents) === feature.priceCents);
  if (!approved) {
    throw new BillingError(402, "FEATURE_CONSENT_REQUIRED", `Approve ${feature.priceSummary} before using this.`, guide(feature, returnTo));
  }
}

/** One Stayblz charge for a live web lookup that actually ran. A missing table does not throw. */
export async function recordHorseWebLookupCharge(input: {
  userId: string;
  stableId: string | null;
  horseName: string;
  provider: "gemini" | "xai";
  priceCents: number;
}) {
  const stableId = input.stableId && input.stableId.trim() ? input.stableId : null;
  const { error } = await supabase.from("horse_web_lookup_charges").insert({
    user_id: input.userId,
    stable_id: stableId,
    horse_name: input.horseName.slice(0, 80),
    provider: input.provider,
    price_cents: input.priceCents,
    billed_cents: input.priceCents,
  });
  if (error) {
    if (schemaMissing(error)) warnOnce("horse-web-charges", "[horse-web] lookup charges aren't ready yet.");
    else warnOnce("horse-web-charge-save", "[horse-web] a live lookup could not be recorded.");
    return false;
  }
  return true;
}
