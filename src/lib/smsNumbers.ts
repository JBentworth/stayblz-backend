/**
 * Barn Texting add-on. POST turns texting on, DELETE turns it off.
 * No barn buys its own number. Quiet unless both SMS flags are exactly "on".
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { assignedNumber } from "./smsDelivery";
import { SmsError } from "./smsError";
import { smsAvailable, smsPriceCents } from "./sms";
import { billingSettings } from "./billing/engine";
import { BillingError } from "./billing/errors";
import {
  PAID_FEATURE_TERMS_VERSION,
  acceptPaidFeatureConsent,
  paidFeature,
  requirePaidFeatureConsent,
} from "./paidFeatures";
import { recordUserBillingConsent } from "./billing/consents";
import { barnTextingOn, seedSmsPool, smsSelfServeNumbersOn } from "./smsPool";

export { smsSelfServeNumbersOn };

export function smsNumberMonthlyCents() {
  // Fold the $5 number fee into the plan allowance while platform plans are on, so a barn is not billed twice.
  if ((process.env.BILLING_PLANS_ENABLED ?? "").trim() === "on") return 0;
  const raw = Number(process.env.SMS_NUMBER_MONTHLY_CENTS ?? 500);
  return Number.isInteger(raw) && raw >= 0 && raw <= 100_000 ? raw : 500;
}

function periodStart(when = new Date()) {
  return `${when.getUTCFullYear()}-${String(when.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

async function barnHasPaymentMethod(accountId: string) {
  const { data } = await supabase.from("billing_methods").select("id").eq("account_id", accountId).eq("status", "active").limit(1);
  return (data ?? []).length > 0;
}

async function barnHasSmsConsent(stableId: string) {
  const { data, error } = await supabase
    .from("paid_feature_consents")
    .select("id")
    .eq("stable_id", stableId)
    .eq("feature_key", "sms")
    .eq("terms_version", PAID_FEATURE_TERMS_VERSION)
    .is("revoked_at", null)
    .limit(1);
  if (error) {
    if (schemaMissing(error)) return false;
    throw new SmsError(503, "consent_unavailable", "Paid feature records aren't ready yet.");
  }
  return (data ?? []).length > 0;
}

async function barnOwnerId(stableId: string, fallback: string) {
  const { data } = await supabase.from("member_stables").select("owner_id").eq("id", stableId).maybeSingle();
  return typeof data?.owner_id === "string" && data.owner_id ? data.owner_id : fallback;
}

async function recordMonthlyFee(stableId: string, accountId: string) {
  const { error } = await supabase.from("sms_number_monthly_charges").upsert(
    {
      stable_id: stableId,
      account_id: accountId,
      from_e164: "pool",
      period_start: periodStart(),
      billed_cents: smsNumberMonthlyCents(),
      status: "recorded",
    },
    { onConflict: "stable_id,period_start" },
  );
  if (error) {
    if (schemaMissing(error)) throw new SmsError(503, "schema_pending", "Barn texting isn't ready yet.");
    throw new SmsError(503, "sms_unavailable", "The monthly texting fee could not be recorded.");
  }
}

async function stopMonthlyFee(stableId: string) {
  await supabase.from("sms_number_monthly_charges").update({ status: "stopped" }).eq("stable_id", stableId).eq("status", "recorded");
}

export async function smsNumberStatus(stableId: string, accountId: string, role: string) {
  await seedSmsPool();
  const dedicated = await assignedNumber(stableId);
  const addon = await barnTextingOn(stableId);
  const on = !!dedicated || addon;
  const feature = paidFeature("sms");
  const ownerId = await barnOwnerId(stableId, accountId);
  let hasPaymentMethod = false;
  try {
    hasPaymentMethod = await barnHasPaymentMethod(ownerId);
  } catch {
    hasPaymentMethod = false;
  }
  const hasConsent = await barnHasSmsConsent(stableId);
  const missing: string[] = [];
  if (!hasPaymentMethod) missing.push("payment_method");
  if (!hasConsent) missing.push("consent");
  let paywalls = false;
  try {
    paywalls = (await billingSettings()).enforcePaywalls;
  } catch {
    paywalls = false;
  }
  return {
    smsSelfServeNumbers: smsSelfServeNumbersOn(),
    mode: dedicated ? "dedicated" : "pool",
    hasNumber: on,
    from: dedicated?.from_e164 ?? null,
    status: on ? "active" : "none",
    monthlyFeeCents: smsNumberMonthlyCents(),
    priceCentsPerSegment: smsPriceCents(),
    hasPaymentMethod,
    hasConsent,
    missing,
    canProvision: role === "owner" && !on,
    canRelease: role === "owner" && on,
    enforcePaywalls: paywalls,
    termsVersion: feature?.termsVersion ?? PAID_FEATURE_TERMS_VERSION,
    priceSummary: feature?.priceSummary ?? null,
    billingMethodsPath: "/billing/methods",
  };
}

export async function provisionBarnNumber(input: {
  stableId: string;
  accountId: string;
  role: string;
  areaCode: unknown;
  accepted: unknown;
  termsVersion: unknown;
  ip: string | null;
  userAgent: string | null;
}) {
  if (!smsAvailable() || !smsSelfServeNumbersOn()) throw new SmsError(404, "route_not_found", "Route not found.");
  const dedicated = await assignedNumber(input.stableId);
  if (dedicated) {
    return { mode: "dedicated", from: dedicated.from_e164, alreadyAssigned: true, monthlyFeeCents: smsNumberMonthlyCents(), status: "active" };
  }
  if (await barnTextingOn(input.stableId)) {
    return { mode: "pool", from: null, alreadyAssigned: true, monthlyFeeCents: smsNumberMonthlyCents(), status: "active" };
  }
  if (!(await barnHasPaymentMethod(input.accountId))) {
    throw new SmsError(402, "PAYMENT_METHOD_REQUIRED", "Add a card or bank account on file before turning on a barn texting number.");
  }
  const consented = await barnHasSmsConsent(input.stableId);
  if (!consented) {
    if (input.accepted !== true) {
      throw new SmsError(402, "FEATURE_CONSENT_REQUIRED", "Approve Stayblz Texting before turning on a barn number.");
    }
    try {
      const saved = await acceptPaidFeatureConsent({
        userId: input.accountId,
        stableId: input.stableId,
        body: { featureKey: "sms", accepted: true, termsVersion: input.termsVersion },
        ip: input.ip,
        userAgent: input.userAgent,
      });
      await recordUserBillingConsent({
        userId: input.accountId,
        stableId: input.stableId,
        consentKind: "paid_feature",
        featureKey: saved.featureKey,
        termsVersion: saved.termsVersion,
        disclosureSummary: saved.priceSummary,
        amountCents: saved.priceCents,
        ip: input.ip,
        userAgent: input.userAgent,
      });
    } catch (error) {
      if (error instanceof BillingError) throw new SmsError(error.status, error.code, error.message);
      throw error;
    }
  }
  try {
    await requirePaidFeatureConsent({ id: input.accountId, role: input.role }, "sms", input.stableId);
  } catch (error) {
    if (error instanceof BillingError) throw new SmsError(error.status, error.code, error.message);
    throw error;
  }
  await seedSmsPool();
  const { error } = await supabase.from("stable_sms_addons").upsert(
    {
      stable_id: input.stableId,
      status: "active",
      monthly_fee_cents: smsNumberMonthlyCents(),
      enabled_at: new Date().toISOString(),
      disabled_at: null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "stable_id" },
  );
  if (error) {
    if (schemaMissing(error)) throw new SmsError(503, "schema_pending", "Barn texting isn't ready yet.");
    throw new SmsError(503, "sms_unavailable", "Texting could not be turned on.");
  }
  await recordMonthlyFee(input.stableId, input.accountId);
  return { mode: "pool", from: null, alreadyAssigned: false, monthlyFeeCents: smsNumberMonthlyCents(), status: "active" };
}

export async function releaseBarnNumber(stableId: string) {
  if (!smsSelfServeNumbersOn()) throw new SmsError(404, "route_not_found", "Route not found.");
  const dedicated = await assignedNumber(stableId);
  if (dedicated) {
    throw new SmsError(409, "dedicated_number", "This barn uses a dedicated Stayblz number. Contact Stayblz support to change it.");
  }
  const { error } = await supabase
    .from("stable_sms_addons")
    .update({ status: "inactive", disabled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("stable_id", stableId);
  if (error && !schemaMissing(error)) throw new SmsError(503, "sms_unavailable", "Texting could not be turned off.");
  await stopMonthlyFee(stableId);
  return { released: true, from: null, status: "none", mode: "pool" };
}

/** Records this month's add-on fee for each barn with texting on. Does not charge a card. */
export async function recordDueSmsNumberFees() {
  if (!smsSelfServeNumbersOn()) return 0;
  const { data, error } = await supabase.from("stable_sms_addons").select("stable_id,status").eq("status", "active");
  if (error) {
    if (schemaMissing(error)) return 0;
    return 0;
  }
  let recorded = 0;
  const start = periodStart();
  for (const row of data ?? []) {
    const { data: existing } = await supabase
      .from("sms_number_monthly_charges")
      .select("id")
      .eq("stable_id", row.stable_id)
      .eq("period_start", start)
      .maybeSingle();
    if (existing) continue;
    const { error: inserted } = await supabase.from("sms_number_monthly_charges").insert({
      stable_id: row.stable_id,
      from_e164: "pool",
      period_start: start,
      billed_cents: smsNumberMonthlyCents(),
      status: "recorded",
    });
    if (!inserted) recorded++;
  }
  return recorded;
}
