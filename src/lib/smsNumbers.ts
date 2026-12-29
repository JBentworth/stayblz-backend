/**
 * Barn owners order and release their own Telnyx texting number.
 * Quiet unless FEATURE_SMS and FEATURE_SMS_SELF_SERVE_NUMBERS are both exactly "on".
 * Never logs or returns the Telnyx key.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { SmsError, assignNumber, assignedNumber } from "./smsDelivery";
import { smsAvailable, smsFetch, smsPriceCents } from "./sms";
import { billingSettings } from "./billing/engine";
import { BillingError } from "./billing/errors";
import {
  PAID_FEATURE_TERMS_VERSION,
  acceptPaidFeatureConsent,
  paidFeature,
  requirePaidFeatureConsent,
} from "./paidFeatures";
import { recordUserBillingConsent } from "./billing/consents";

const TELNYX = "https://api.telnyx.com/v2";

export function smsSelfServeNumbersOn() {
  return (process.env.FEATURE_SMS ?? "").trim() === "on" && (process.env.FEATURE_SMS_SELF_SERVE_NUMBERS ?? "").trim() === "on";
}

export function smsNumberMonthlyCents() {
  const raw = Number(process.env.SMS_NUMBER_MONTHLY_CENTS ?? 500);
  return Number.isInteger(raw) && raw >= 0 && raw <= 100_000 ? raw : 500;
}

function telnyxKey() {
  return (process.env.TELNYX_API_KEY ?? "").trim();
}

function profileId() {
  return (process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim();
}

function campaignId() {
  return (process.env.TELNYX_10DLC_CAMPAIGN_ID ?? "").trim();
}

function periodStart(when = new Date()) {
  return `${when.getUTCFullYear()}-${String(when.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

function areaCodeOf(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" && typeof value !== "number") {
    throw new SmsError(400, "bad_area_code", "Enter a 3-digit US area code, or leave it blank for any US local number.");
  }
  const digits = String(value).replace(/\D/g, "");
  if (!/^[2-9][0-9]{2}$/.test(digits)) {
    throw new SmsError(400, "bad_area_code", "Enter a 3-digit US area code, or leave it blank for any US local number.");
  }
  return digits;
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

async function telnyx(path: string, init: RequestInit = {}) {
  const key = telnyxKey();
  if (!key) throw new SmsError(503, "sms_unavailable", "Texting is not ready yet.");
  try {
    const response = await smsFetch(`${TELNYX}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return { ok: response.ok, status: response.status, payload };
  } catch {
    console.error("[sms] telnyx number request failed");
    throw new SmsError(502, "order_failed", "The texting number could not be ordered. Try again.");
  }
}

async function searchNumber(areaCode: string | null) {
  const params = new URLSearchParams();
  params.set("filter[country_code]", "US");
  params.set("filter[phone_number_type]", "local");
  params.append("filter[features][]", "sms");
  params.set("filter[limit]", "1");
  if (areaCode) params.set("filter[national_destination_code]", areaCode);
  const found = await telnyx(`/available_phone_numbers?${params.toString()}`, { method: "GET" });
  const rows = Array.isArray((found.payload as { data?: unknown } | null)?.data)
    ? ((found.payload as { data: { phone_number?: string }[] }).data ?? [])
    : [];
  const phone = typeof rows[0]?.phone_number === "string" ? rows[0].phone_number : "";
  if (found.ok && phone) return phone;
  if (areaCode) return searchNumber(null);
  throw new SmsError(409, "no_number_available", "No texting number is available right now. Try another area code or try again later.");
}

async function orderNumber(phone: string, stableId: string) {
  const ordered = await telnyx("/number_orders", {
    method: "POST",
    body: JSON.stringify({
      phone_numbers: [{ phone_number: phone }],
      messaging_profile_id: profileId(),
      customer_reference: `stayblz-barn-${stableId}`,
    }),
  });
  if (!ordered.ok) {
    console.error(`[sms] telnyx refused the number order (${ordered.status})`);
    throw new SmsError(502, "order_failed", "The texting number could not be ordered. Try again.");
  }
  const data = (ordered.payload as { data?: { id?: string; phone_numbers?: { phone_number?: string; id?: string }[] } } | null)?.data;
  const orderId = typeof data?.id === "string" ? data.id : null;
  const listed = data?.phone_numbers?.[0];
  return {
    orderId,
    phone: typeof listed?.phone_number === "string" ? listed.phone_number : phone,
    phoneNumberId: typeof listed?.id === "string" ? listed.id : null,
  };
}

async function lookupNumberId(phone: string) {
  const params = new URLSearchParams();
  params.set("filter[phone_number]", phone);
  const found = await telnyx(`/phone_numbers?${params.toString()}`, { method: "GET" });
  const rows = Array.isArray((found.payload as { data?: unknown } | null)?.data)
    ? ((found.payload as { data: { id?: string; phone_number?: string }[] }).data ?? [])
    : [];
  const id = rows.find((row) => row.phone_number === phone)?.id ?? rows[0]?.id;
  return typeof id === "string" ? id : null;
}

async function attachProfile(phoneNumberId: string) {
  const attached = await telnyx(`/phone_numbers/${encodeURIComponent(phoneNumberId)}/messaging`, {
    method: "PATCH",
    body: JSON.stringify({ messaging_profile_id: profileId() }),
  });
  if (!attached.ok) {
    console.error(`[sms] telnyx refused the messaging profile attach (${attached.status})`);
    throw new SmsError(502, "order_failed", "The texting number was ordered but could not be attached to Stayblz texting. Try again.");
  }
}

async function assignCampaign(phone: string) {
  const campaign = campaignId();
  if (!campaign) return;
  const assigned = await telnyx("/10dlc/phone_number_campaigns", {
    method: "POST",
    body: JSON.stringify({ phoneNumber: phone, campaignId: campaign }),
  });
  if (!assigned.ok) {
    console.error(`[sms] telnyx refused the 10DLC campaign assign (${assigned.status})`);
    throw new SmsError(502, "order_failed", "The texting number was ordered but could not be added to the texting campaign. Try again.");
  }
}

async function releaseOnTelnyx(phoneNumberId: string | null, phone: string) {
  const id = phoneNumberId || (await lookupNumberId(phone));
  if (!id) throw new SmsError(502, "release_failed", "The texting number could not be released. Try again.");
  const released = await telnyx(`/phone_numbers/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!released.ok && released.status !== 404) {
    console.error(`[sms] telnyx refused the number release (${released.status})`);
    throw new SmsError(502, "release_failed", "The texting number could not be released. Try again.");
  }
}

async function recordMonthlyFee(stableId: string, accountId: string, from: string) {
  const billed = smsNumberMonthlyCents();
  const { error } = await supabase.from("sms_number_monthly_charges").upsert(
    {
      stable_id: stableId,
      account_id: accountId,
      from_e164: from,
      period_start: periodStart(),
      billed_cents: billed,
      status: "recorded",
    },
    { onConflict: "stable_id,period_start" },
  );
  if (error) {
    if (schemaMissing(error)) throw new SmsError(503, "schema_pending", "Barn texting numbers aren't ready yet.");
    throw new SmsError(503, "sms_unavailable", "The monthly texting-number fee could not be recorded.");
  }
}

async function stopMonthlyFee(stableId: string) {
  await supabase
    .from("sms_number_monthly_charges")
    .update({ status: "stopped" })
    .eq("stable_id", stableId)
    .eq("status", "recorded");
}

async function claimLock(stableId: string, accountId: string, areaCode: string | null) {
  const { error } = await supabase.from("sms_number_provision_locks").insert({
    stable_id: stableId,
    account_id: accountId,
    status: "ordering",
    area_code: areaCode,
    updated_at: new Date().toISOString(),
  });
  if (!error) return true;
  if (schemaMissing(error)) throw new SmsError(503, "schema_pending", "Barn texting numbers aren't ready yet.");
  return false;
}

async function clearLock(stableId: string) {
  await supabase.from("sms_number_provision_locks").delete().eq("stable_id", stableId);
}

async function saveSelfServeNumber(
  stableId: string,
  from: string,
  telnyxPhoneNumberId: string | null,
  orderId: string | null,
) {
  const saved = await assignNumber(stableId, from, telnyxPhoneNumberId, profileId() || null);
  const { error } = await supabase
    .from("stable_sms_numbers")
    .update({
      source: "self_serve",
      telnyx_order_id: orderId,
      monthly_fee_cents: smsNumberMonthlyCents(),
      released_at: null,
      status: "active",
      updated_at: new Date().toISOString(),
    })
    .eq("stable_id", stableId);
  if (error && !schemaMissing(error)) {
    throw new SmsError(503, "sms_unavailable", "The texting number could not be saved.");
  }
  return saved;
}

const inflight = new Map<string, Promise<{ from: string; alreadyAssigned: boolean; monthlyFeeCents: number; status: string }>>();

async function barnOwnerId(stableId: string, fallback: string) {
  const { data } = await supabase.from("member_stables").select("owner_id").eq("id", stableId).maybeSingle();
  return typeof data?.owner_id === "string" && data.owner_id ? data.owner_id : fallback;
}

export async function smsNumberStatus(stableId: string, accountId: string, role: string) {
  const number = await assignedNumber(stableId);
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
    hasNumber: !!number,
    from: number?.from_e164 ?? null,
    status: number ? "active" : "none",
    monthlyFeeCents: smsNumberMonthlyCents(),
    priceCentsPerSegment: smsPriceCents(),
    hasPaymentMethod,
    hasConsent,
    missing,
    canProvision: role === "owner" && !number,
    canRelease: role === "owner" && !!number,
    enforcePaywalls: paywalls,
    termsVersion: feature?.termsVersion ?? PAID_FEATURE_TERMS_VERSION,
    priceSummary: feature?.priceSummary ?? null,
    billingMethodsPath: "/billing/methods",
  };
}

async function provisionOnce(input: {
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
  const existing = await assignedNumber(input.stableId);
  if (existing) {
    return { from: existing.from_e164, alreadyAssigned: true, monthlyFeeCents: smsNumberMonthlyCents(), status: "active" };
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
  const areaCode = areaCodeOf(input.areaCode);
  const claimed = await claimLock(input.stableId, input.accountId, areaCode);
  if (!claimed) {
    for (let i = 0; i < 8; i++) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const ready = await assignedNumber(input.stableId);
      if (ready) {
        return { from: ready.from_e164, alreadyAssigned: true, monthlyFeeCents: smsNumberMonthlyCents(), status: "active" };
      }
    }
    throw new SmsError(409, "provision_in_progress", "This barn's texting number is already being set up. Try again in a moment.");
  }
  try {
    const again = await assignedNumber(input.stableId);
    if (again) {
      await clearLock(input.stableId);
      return { from: again.from_e164, alreadyAssigned: true, monthlyFeeCents: smsNumberMonthlyCents(), status: "active" };
    }
    const phone = await searchNumber(areaCode);
    const ordered = await orderNumber(phone, input.stableId);
    const phoneNumberId = ordered.phoneNumberId || (await lookupNumberId(ordered.phone));
    if (!phoneNumberId) throw new SmsError(502, "order_failed", "The texting number could not be ordered. Try again.");
    await attachProfile(phoneNumberId);
    await assignCampaign(ordered.phone);
    const saved = await saveSelfServeNumber(input.stableId, ordered.phone, phoneNumberId, ordered.orderId);
    await recordMonthlyFee(input.stableId, input.accountId, saved.from);
    await clearLock(input.stableId);
    return { from: saved.from, alreadyAssigned: false, monthlyFeeCents: smsNumberMonthlyCents(), status: "active" };
  } catch (error) {
    await clearLock(input.stableId);
    throw error;
  }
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
  const pending = inflight.get(input.stableId);
  if (pending) return pending;
  const run = provisionOnce(input).finally(() => inflight.delete(input.stableId));
  inflight.set(input.stableId, run);
  return run;
}

export async function releaseBarnNumber(stableId: string) {
  if (!smsSelfServeNumbersOn()) throw new SmsError(404, "route_not_found", "Route not found.");
  const { data, error } = await supabase
    .from("stable_sms_numbers")
    .select("from_e164,telnyx_phone_number_id,status")
    .eq("stable_id", stableId)
    .maybeSingle();
  if (error) {
    if (schemaMissing(error)) throw new SmsError(503, "schema_pending", "Barn texting numbers aren't ready yet.");
    throw new SmsError(503, "sms_unavailable", "The texting number could not be read.");
  }
  if (!data || data.status !== "active" || !data.from_e164) {
    return { released: true, from: null, status: "none" };
  }
  await releaseOnTelnyx(data.telnyx_phone_number_id ?? null, data.from_e164);
  const { error: saved } = await supabase
    .from("stable_sms_numbers")
    .update({
      status: "inactive",
      released_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("stable_id", stableId)
    .eq("status", "active");
  if (saved) throw new SmsError(503, "sms_unavailable", "The texting number was released but could not be marked inactive.");
  await stopMonthlyFee(stableId);
  return { released: true, from: null, status: "none" };
}

/** Records this month's number fee for each active self-serve barn. Does not charge a card. */
export async function recordDueSmsNumberFees() {
  if (!smsSelfServeNumbersOn()) return 0;
  const { data, error } = await supabase
    .from("stable_sms_numbers")
    .select("stable_id,from_e164,source,status")
    .eq("status", "active")
    .eq("source", "self_serve");
  if (error) {
    if (schemaMissing(error)) {
      warnOnce("sms-number-fees", "[sms] self-serve number fees aren't ready yet.");
      return 0;
    }
    return 0;
  }
  let recorded = 0;
  const start = periodStart();
  for (const row of data ?? []) {
    const { data: existing } = await supabase
      .from("sms_number_monthly_charges")
      .select("id,status")
      .eq("stable_id", row.stable_id)
      .eq("period_start", start)
      .maybeSingle();
    if (existing) continue;
    const { error: inserted } = await supabase.from("sms_number_monthly_charges").insert({
      stable_id: row.stable_id,
      from_e164: row.from_e164,
      period_start: start,
      billed_cents: smsNumberMonthlyCents(),
      status: "recorded",
    });
    if (!inserted) recorded++;
  }
  return recorded;
}
