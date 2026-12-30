/**
 * Each barn registers its own 10DLC brand and campaign. Numbers are not shared across brands.
 * The EIN is sent to Telnyx and then kept only as the last four digits. It is never logged.
 */
import { supabase } from "./supabase";
import { normalizePhoneE164, normalizeUsPhoneE164, smsAvailable, telnyxAuthHeaders, telnyxFetch } from "./sms";
import { SmsError } from "./smsDelivery";
import {
  addUtcMonth,
  isoDate,
  chargeTextingMonth,
  chargeTextingSetup,
  ensureMonthlyInvoice,
  ensureSetupInvoice,
  invoiceChargeState,
  invoicePaid,
  registrationSchemaMissing,
} from "./barnSmsBilling";
import { ensureNumberCapacity, isReservedBarnPhone, provisionBarnNumber, releaseBarnNumber } from "./smsNumbers";
import { barnSmsConsentText } from "./barnSmsConsent";
import { siteOrigin } from "./site";

const FREE_RESUBMITS = 1;
const MONTHLY_RETRY_CAP = 4;
const PROVISION_RETRY_CAP = 4;
const PROVISION_BACKOFF_MS = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];
const REJECTED_CAMPAIGN = new Set(["TCR_FAILED", "TELNYX_FAILED", "MNO_REJECTED", "MNO_PROVISIONING_FAILED"]);
const ENTITY = new Set(["PRIVATE_PROFIT", "PUBLIC_PROFIT", "NON_PROFIT", "GOVERNMENT", "SOLE_PROPRIETOR"]);
const US_STATES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA",
  "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR",
  "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY",
]);

type Registration = Record<string, unknown>;

const submitLocks = new Map<string, Promise<unknown>>();

function text(value: unknown, max: number) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function digitsEin(value: unknown) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length === 9 ? digits : "";
}

function clip(value: string, max: number) {
  return value.length <= max ? value : value.slice(0, max);
}

function normalizeWebsite(value: unknown) {
  const given = text(value, 255);
  if (!given) return "";
  if (/^https?:\/\//i.test(given)) return given;
  return `https://${given.replace(/^\/+/, "")}`;
}

async function telnyx(path: string, init?: RequestInit, { ignoreMissing = false } = {}) {
  const response = await telnyxFetch(`https://api.telnyx.com/v2${path}`, {
    ...init,
    headers: { ...telnyxAuthHeaders(), ...(init?.headers ?? {}) },
  });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status === 404 && ignoreMissing) return body ?? {};
  if (!response.ok) {
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    const first = errors[0] as { detail?: string; title?: string } | undefined;
    throw new SmsError(502, "telnyx_failed", first?.detail || first?.title || "Telnyx could not finish that registration.");
  }
  return body ?? {};
}

function reasonText(value: unknown) {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => (item && typeof item === "object" && "description" in item ? String((item as { description?: unknown }).description ?? "") : ""))
    .filter(Boolean)
    .join(" ");
}

function barnWebsite(stableId: string, website: unknown) {
  const given = normalizeWebsite(website);
  if (given) return given;
  return `${siteOrigin()}/barn-texting/barn/${stableId}`;
}

function campaignCopy(barn: string, stableId: string, email: string) {
  const name = barn || "this barn";
  const short = clip(name, 40);
  const site = siteOrigin();
  const optIn = `${site}/barn-texting/barn/${stableId}`;
  const pay = `${site}/pay/inv-1001`;
  return {
    description: clip(`${name} sends invoice and account texts to its own clients through Stayblz. Messages name the barn and may include an invoice amount, due date, and pay link.`, 4096),
    messageFlow: clip(
      `A client of ${name} opts in on the public page ${optIn}, on the barn pay page, or on the opt-in link the barn emails. The consent box starts unchecked. The disclosure is: "${barnSmsConsentText(name)}" Privacy: ${site}/privacy. Terms: ${site}/terms. Stayblz stores the consent wording and time. Reply STOP to opt out, HELP for help, and START to opt back in. Opt-in is not required to pay an invoice.`,
      2048,
    ),
    sample1: clip(`${short}: invoice 1001 for $120.00 is due 2027-01-15. Pay: ${pay} Reply STOP to opt out. Reply HELP for help.`, 255),
    sample2: clip(`${short}: Your invoice is ready. Reply STOP to opt out. Reply HELP for help.`, 255),
    helpMessage: clip(`${short} texts: reply HELP for help or STOP to opt out. Contact ${email || "the barn"}.`, 255),
    helpKeywords: "HELP",
    optinKeywords: "START",
    optinMessage: clip(`${short}: You agreed to invoice texts. Message frequency varies. Message and data rates may apply. Reply HELP for help, STOP to cancel.`, 255),
    optoutKeywords: "STOP",
    optoutMessage: clip(`${short}: You are opted out and will not receive more texts. Reply START to opt back in.`, 255),
    privacyPolicyLink: `${site}/privacy`,
    termsAndConditionsLink: `${site}/terms`,
    embeddedLinkSample: pay,
  };
}

function publicRow(row: Registration) {
  return {
    status: row.status,
    entityType: row.entity_type,
    legalName: row.legal_name,
    displayName: row.display_name,
    einLast4: row.ein_last4 ?? null,
    einOnFile: !!row.ein_last4 || !!row.ein,
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
    mobilePhone: row.mobile_phone,
    street: row.street,
    city: row.city,
    state: row.state,
    postalCode: row.postal_code,
    website: row.website,
    brandId: row.brand_id ?? null,
    campaignId: row.campaign_id ?? null,
    usecase: row.usecase ?? null,
    rejectionReason: row.rejection_reason ?? null,
    reviewNotes: row.status === "campaign_pending" || row.status === "brand_pending" ? null : row.review_notes ?? null,
    resubmitCount: Number(row.resubmit_count ?? 0),
    setupPaid: !!row.setup_paid_at,
    setupProcessing: row.status === "setup_processing",
    billingStatus: row.billing_status,
    nextBillOn: row.next_bill_on ?? null,
    cancelled: !!row.cancelled_at,
  };
}

async function load(stableId: string) {
  const { data, error } = await supabase.from("barn_sms_registrations").select("*").eq("stable_id", stableId).maybeSingle();
  if (error) {
    if (registrationSchemaMissing(error)) throw new SmsError(503, "schema_pending", "Barn texting registration isn't ready yet.");
    throw new SmsError(503, "sms_unavailable", "Barn texting registration could not be read.");
  }
  return (data as Registration | null) ?? null;
}

export async function readRegistration(stableId: string) {
  const row = await load(stableId);
  if (row) return publicRow(row);
  const { data: stable } = await supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle();
  const { data: merchant } = await supabase.from("billing_merchants").select("legal_name,email,phone").eq("stable_id", stableId).maybeSingle();
  return {
    status: "draft",
    displayName: stable?.name ?? "",
    legalName: merchant?.legal_name ?? stable?.name ?? "",
    email: merchant?.email ?? "",
    phone: merchant?.phone ?? "",
    website: "",
  };
}

export async function saveRegistration(stableId: string, accountId: string, body: Record<string, unknown>) {
  return withStableLock(stableId, () => saveLocked(stableId, accountId, body));
}

async function saveLocked(stableId: string, accountId: string, body: Record<string, unknown>) {
  const existing = await load(stableId);
  if (existing) {
    const locked = await claimLock(stableId);
    if (!locked) throw new SmsError(409, "submit_in_progress", "This barn's texting registration is already being updated.");
  }
  try {
    return await saveUnlocked(stableId, accountId, body);
  } finally {
    if (existing) await releaseLock(stableId);
  }
}

async function saveUnlocked(stableId: string, accountId: string, body: Record<string, unknown>) {
  const entityType = text(body.entityType, 32) || "PRIVATE_PROFIT";
  if (!ENTITY.has(entityType)) throw new SmsError(400, "bad_entity", "Choose the barn's business type.");
  const sole = entityType === "SOLE_PROPRIETOR";
  const ein = sole ? "" : digitsEin(body.ein);
  const current = await load(stableId);
  if (!sole && !ein && !current?.ein && !current?.ein_last4) throw new SmsError(400, "ein_required", "Enter the barn's 9-digit EIN.");
  const phone = normalizeUsPhoneE164(text(body.phone, 32));
  const mobile = sole ? normalizeUsPhoneE164(text(body.mobilePhone, 32) || text(body.phone, 32)) : phone;
  if (!phone || !mobile) throw new SmsError(400, "bad_phone", "Enter a US phone number.");
  const state = text(body.state, 2).toUpperCase();
  if (!US_STATES.has(state)) throw new SmsError(400, "bad_state", "Use a real 2-letter US state code.");
  const row: Record<string, unknown> = {
    stable_id: stableId,
    account_id: accountId,
    status: current?.status === "live" ? "live" : current?.brand_id && !current?.cancelled_at ? current.status : "draft",
    entity_type: entityType,
    legal_name: text(body.legalName, 100),
    display_name: text(body.displayName, 100) || text(body.legalName, 100),
    ein: ein || (sole ? null : current?.ein ?? null),
    ein_last4: ein ? ein.slice(-4) : sole ? null : current?.ein_last4 ?? null,
    first_name: text(body.firstName, 100),
    last_name: text(body.lastName, 100),
    email: text(body.email, 100),
    phone,
    mobile_phone: mobile,
    street: text(body.street, 100),
    city: text(body.city, 100),
    state,
    postal_code: text(body.postalCode, 10),
    website: normalizeWebsite(body.website),
    updated_at: new Date().toISOString(),
  };
  if (!row.legal_name || !row.first_name || !row.last_name || !String(row.email).includes("@") || !row.street || !row.city || !/^\d{5}(-\d{4})?$/.test(String(row.postal_code))) {
    throw new SmsError(400, "details_required", "Enter the barn's legal name, contact, and address.");
  }
  if (current?.cancelled_at) {
    const einChanged = !sole && !!ein && !!current.ein_last4 && ein.slice(-4) !== String(current.ein_last4);
    const entityChanged = entityType !== current.entity_type;
    Object.assign(row, {
      cancelled_at: null,
      status: "draft",
      billing_status: "none",
      campaign_id: null,
      campaign_reference_id: null,
      campaign_generation: Number(current.campaign_generation ?? 0) + 1,
      rejection_reason: null,
      setup_invoice_id: null,
      setup_paid_at: null,
      setup_attempt: 0,
      monthly_started_at: null,
      next_bill_on: null,
      last_monthly_invoice_id: null,
      monthly_period: null,
      monthly_attempts: 0,
      monthly_last_attempt_at: null,
      brand_id: entityChanged || einChanged ? null : current.brand_id ?? null,
    });
  }
  const saved = await supabase.from("barn_sms_registrations").upsert(row, { onConflict: "stable_id" }).select("*").single();
  if (saved.error) {
    if (registrationSchemaMissing(saved.error) || /column|schema cache/i.test(String(saved.error.message ?? ""))) {
      throw new SmsError(503, "schema_pending", "Barn texting registration isn't ready yet.");
    }
    throw new SmsError(503, "sms_unavailable", "The barn details could not be saved.");
  }
  return publicRow(saved.data as Registration);
}

async function patch(stableId: string, values: Record<string, unknown>) {
  const { error } = await supabase.from("barn_sms_registrations").update({ ...values, updated_at: new Date().toISOString() }).eq("stable_id", stableId);
  if (error) {
    if (registrationSchemaMissing(error) || /column|schema cache/i.test(String(error.message ?? ""))) {
      throw new SmsError(503, "schema_pending", "Barn texting registration isn't ready yet.");
    }
    throw new SmsError(503, "sms_unavailable", "Barn texting registration could not be updated.");
  }
}

function brandBody(row: Registration) {
  const sole = row.entity_type === "SOLE_PROPRIETOR";
  return {
    entityType: row.entity_type,
    displayName: row.display_name,
    companyName: sole ? undefined : row.legal_name,
    ein: sole ? undefined : row.ein,
    einIssuingCountry: sole ? undefined : "US",
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
    mobilePhone: row.mobile_phone,
    street: row.street,
    city: row.city,
    state: row.state,
    postalCode: row.postal_code,
    country: "US",
    website: barnWebsite(String(row.stable_id), row.website),
    vertical: "AGRICULTURE",
  };
}

async function claimLock(stableId: string) {
  const now = new Date().toISOString();
  const until = new Date(Date.now() + 90_000).toISOString();
  const open = await supabase
    .from("barn_sms_registrations")
    .update({ refresh_lock_until: until, updated_at: now })
    .eq("stable_id", stableId)
    .is("refresh_lock_until", null)
    .select("*")
    .maybeSingle();
  if (open.error) {
    if (registrationSchemaMissing(open.error) || /column|schema cache/i.test(String(open.error.message ?? ""))) {
      throw new SmsError(503, "schema_pending", "Barn texting registration isn't ready yet.");
    }
    throw new SmsError(503, "sms_unavailable", "Barn texting registration could not be locked.");
  }
  if (open.data) return open.data as Registration;
  const expired = await supabase
    .from("barn_sms_registrations")
    .update({ refresh_lock_until: until, updated_at: now })
    .eq("stable_id", stableId)
    .lt("refresh_lock_until", now)
    .select("*")
    .maybeSingle();
  if (expired.error) throw new SmsError(503, "sms_unavailable", "Barn texting registration could not be locked.");
  return (expired.data as Registration | null) ?? null;
}

async function releaseLock(stableId: string) {
  await supabase.from("barn_sms_registrations").update({ refresh_lock_until: null, updated_at: new Date().toISOString() }).eq("stable_id", stableId);
}

async function withStableLock<T>(stableId: string, work: () => Promise<T>): Promise<T> {
  const previous = submitLocks.get(stableId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  submitLocks.set(stableId, queued);
  await previous.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    if (submitLocks.get(stableId) === queued) submitLocks.delete(stableId);
  }
}

function brandNeedsCreate(row: Registration) {
  return !row.brand_id;
}

function brandNeedsEin(row: Registration) {
  return row.entity_type !== "SOLE_PROPRIETOR" && (brandNeedsCreate(row) || row.status === "brand_rejected");
}

async function settleSetup(row: Registration) {
  if (row.setup_paid_at) return row;
  const state = await invoiceChargeState((row.setup_invoice_id as string | null) ?? null);
  if (state === "paid") {
    await patch(String(row.stable_id), { setup_paid_at: new Date().toISOString(), status: row.brand_id ? row.status : "draft" });
    return (await load(String(row.stable_id)))!;
  }
  if (state === "failed" && row.status === "setup_processing") {
    await patch(String(row.stable_id), { status: "draft", setup_payment_id: null });
    return (await load(String(row.stable_id)))!;
  }
  return row;
}

export async function submitRegistration(stableId: string, accountId: string) {
  return withStableLock(stableId, () => submitLocked(stableId, accountId));
}

async function submitLocked(stableId: string, accountId: string) {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const locked = await claimLock(stableId);
  if (!locked) {
    const current = await load(stableId);
    if (!current) throw new SmsError(409, "details_required", "Save the barn's business details before submitting.");
    throw new SmsError(409, "submit_in_progress", "This barn's texting registration is already being submitted.");
  }
  try {
    let row = locked;
    if (row.cancelled_at) throw new SmsError(409, "cancelled", "Texting for this barn was cancelled. Save the details again to start over.");
    if (!row.legal_name || !row.email || !row.phone || !row.street || !row.city || !row.state || !row.postal_code) {
      throw new SmsError(400, "details_required", "Save the barn's business details before submitting.");
    }
    if (brandNeedsEin(row) && !row.ein) throw new SmsError(400, "ein_required", "Enter the barn's 9-digit EIN.");
    if ((row.status === "brand_rejected" || row.status === "campaign_rejected") && Number(row.resubmit_count ?? 0) >= FREE_RESUBMITS) {
      throw new SmsError(409, "resubmit_limit", "This barn has used its free registration resubmission. Contact Stayblz before another carrier review.");
    }
    if (row.last_cancelled_at) {
      const { data: consent } = await supabase
        .from("paid_feature_consents")
        .select("accepted_at")
        .eq("stable_id", stableId)
        .eq("feature_key", "sms")
        .is("revoked_at", null)
        .gt("accepted_at", String(row.last_cancelled_at))
        .limit(1)
        .maybeSingle();
      if (!consent) throw new SmsError(409, "consent_required", "Approve Stayblz Texting again before restarting this barn.");
    }
    if (!row.setup_paid_at) {
      await ensureNumberCapacity(stableId);
      const invoiceId = await ensureSetupInvoice(accountId, stableId, (row.setup_invoice_id as string | null) ?? null);
      await patch(stableId, { setup_invoice_id: invoiceId, account_id: accountId });
      const attempt = Number(row.setup_attempt ?? 0) + 1;
      await patch(stableId, { setup_attempt: attempt });
      const charged = await chargeTextingSetup(accountId, invoiceId, attempt);
      if (charged.status === "processing") {
        await patch(stableId, { status: "setup_processing", setup_payment_id: charged.paymentId });
        return publicRow((await load(stableId))!);
      }
      if (charged.status !== "paid") throw new SmsError(402, "payment_failed", charged.message);
      await patch(stableId, { setup_paid_at: new Date().toISOString(), setup_payment_id: charged.paymentId });
    }
    row = (await load(stableId))!;
    await submitBrandOrCampaign(row);
    return refreshLocked(stableId);
  } finally {
    await releaseLock(stableId);
  }
}

async function submitBrandOrCampaign(row: Registration) {
  const stableId = String(row.stable_id);
  if (row.brand_id && row.status === "campaign_rejected") {
    if (row.campaign_id) await telnyx(`/10dlc/campaign/${encodeURIComponent(String(row.campaign_id))}`, { method: "DELETE" }, { ignoreMissing: true });
    await patch(stableId, {
      campaign_id: null,
      campaign_reference_id: null,
      campaign_generation: Number(row.campaign_generation ?? 0) + 1,
      status: "brand_pending",
      rejection_reason: null,
      resubmit_count: Number(row.resubmit_count ?? 0) + 1,
    });
    return;
  }
  if (row.brand_id && row.status === "brand_rejected") {
    if (row.entity_type !== "SOLE_PROPRIETOR" && !row.ein) throw new SmsError(400, "ein_required", "Enter the barn's EIN again to resubmit.");
    await telnyx(`/10dlc/brand/${encodeURIComponent(String(row.brand_id))}`, { method: "PUT", body: JSON.stringify(brandBody(row)) });
    const updated = await brandState(String(row.brand_id));
    if (updated.identityStatus === "UNVERIFIED" || updated.status === "REGISTRATION_FAILED") {
      try {
        await telnyx(`/10dlc/brand/${encodeURIComponent(String(row.brand_id))}/revet`, { method: "PUT", body: JSON.stringify({}) });
      } catch (error) {
        const again = await brandState(String(row.brand_id)).catch(() => updated);
        if (again.status === "REGISTRATION_FAILED" || updated.status === "REGISTRATION_FAILED") {
          await patch(stableId, { brand_id: null, campaign_id: null, ein: row.ein ?? null });
          await submitBrandOrCampaign({ ...(await load(stableId))!, ein: row.ein, status: "draft" });
          return;
        }
        const message = error instanceof SmsError ? error.message : "The brand could not be rechecked.";
        throw new SmsError(502, "revet_refused", `Telnyx refused another brand review. ${message}`);
      }
    }
    await patch(stableId, {
      ein: null,
      status: row.entity_type === "SOLE_PROPRIETOR" ? "otp_required" : "brand_pending",
      rejection_reason: null,
      resubmit_count: Number(row.resubmit_count ?? 0) + 1,
    });
    if (row.entity_type === "SOLE_PROPRIETOR") await triggerOtp(String(row.brand_id));
    return;
  }
  if (!row.brand_id) {
    if (row.entity_type !== "SOLE_PROPRIETOR" && !row.ein) throw new SmsError(400, "ein_required", "Enter the barn's EIN again to resubmit.");
    const created = await telnyx("/10dlc/brand", { method: "POST", body: JSON.stringify(brandBody(row)) });
    const brandId = String(created.brandId ?? (created.data as { brandId?: string } | undefined)?.brandId ?? "");
    if (!brandId) throw new SmsError(502, "telnyx_failed", "Telnyx did not return a brand.");
    await patch(stableId, {
      brand_id: brandId,
      ein: null,
      status: row.entity_type === "SOLE_PROPRIETOR" ? "otp_required" : "brand_pending",
      rejection_reason: null,
    });
    if (row.entity_type === "SOLE_PROPRIETOR") await triggerOtp(brandId);
  }
}

export async function verifyRegistrationOtp(stableId: string, pin: string) {
  const row = await load(stableId);
  if (!row?.brand_id) throw new SmsError(409, "brand_required", "Submit the barn registration before the verification code.");
  const code = pin.replace(/\D/g, "");
  if (code.length < 4) throw new SmsError(400, "bad_otp", "Enter the verification code.");
  await telnyx(`/10dlc/brand/${encodeURIComponent(String(row.brand_id))}/smsOtp`, { method: "PUT", body: JSON.stringify({ otpPin: code }) });
  return refreshRegistration(stableId);
}

export async function resendRegistrationOtp(stableId: string) {
  const row = await load(stableId);
  if (!row?.brand_id) throw new SmsError(409, "brand_required", "Submit the barn registration before the verification code.");
  if (row.status !== "otp_required") throw new SmsError(409, "otp_not_required", "A verification code can be resent only while the barn is waiting for that code.");
  await triggerOtp(String(row.brand_id));
  await patch(stableId, { status: "otp_required" });
  return publicRow((await load(stableId))!);
}

async function triggerOtp(brandId: string) {
  await telnyx(`/10dlc/brand/${encodeURIComponent(brandId)}/smsOtp`, {
    method: "POST",
    body: JSON.stringify({
      pinSms: "Stayblz barn texting PIN: @OTP_PIN@",
      successSms: "Stayblz: your barn texting registration is verified.",
    }),
  });
}

async function brandState(brandId: string) {
  const body = await telnyx(`/10dlc/brand/${encodeURIComponent(brandId)}`);
  const data = ((body.data as Record<string, unknown> | undefined) ?? body) as { identityStatus?: string; status?: string; failureReasons?: unknown };
  return data;
}

async function campaignState(campaignId: string) {
  const body = await telnyx(`/10dlc/campaign/${encodeURIComponent(campaignId)}`);
  const data = ((body.data as Record<string, unknown> | undefined) ?? body) as { campaignStatus?: string; status?: string; failureReasons?: unknown };
  return data;
}

async function recoverCampaign(brandId: string, referenceId: string) {
  const body = await telnyx(`/10dlc/campaign?brandId=${encodeURIComponent(brandId)}`);
  const rows = Array.isArray(body?.records) ? body.records : Array.isArray(body?.data) ? body.data : [];
  for (const item of rows) {
    const row = item as { campaignId?: string; referenceId?: string };
    if (row.referenceId === referenceId && row.campaignId) return String(row.campaignId);
  }
  return "";
}

function campaignReference(stableId: string, row: Registration) {
  if (row.campaign_reference_id) return String(row.campaign_reference_id);
  return `stayblz-${stableId}-g${Number(row.campaign_generation ?? 0)}`;
}

export async function refreshRegistration(stableId: string) {
  return withStableLock(stableId, async () => {
    const locked = await claimLock(stableId);
    if (!locked) {
      const current = await load(stableId);
      return current ? publicRow(current) : null;
    }
    try {
      return await refreshLocked(stableId);
    } finally {
      await releaseLock(stableId);
    }
  });
}

async function refreshLocked(stableId: string) {
  let row = await load(stableId);
  if (!row) return null;
  if (row.cancelled_at) return publicRow(row);
  row = await settleSetup(row);
  if (!row.setup_paid_at) return publicRow(row);
  if (!row.brand_id && !row.campaign_id && !row.cancelled_at) {
    await submitBrandOrCampaign(row);
    row = (await load(stableId))!;
  }
  if (row.status === "setup_processing" && !row.setup_paid_at) return publicRow(row);
  if (!row.brand_id && !row.campaign_id) return publicRow(row);
  const brand = row.brand_id ? await brandState(String(row.brand_id)) : { identityStatus: "VERIFIED", status: "OK" };
  if (row.entity_type === "SOLE_PROPRIETOR" && brand.identityStatus !== "VERIFIED" && brand.identityStatus !== "VETTED_VERIFIED" && brand.status !== "REGISTRATION_FAILED") {
    await patch(stableId, { status: "otp_required" });
    return publicRow((await load(stableId))!);
  }
  if (brand.status === "REGISTRATION_FAILED" || (brand.status === "OK" && brand.identityStatus === "UNVERIFIED")) {
    await patch(stableId, {
      status: "brand_rejected",
      rejection_reason: reasonText(brand.failureReasons) || "The brand identity could not be verified. Update the details and submit again.",
    });
    return publicRow((await load(stableId))!);
  }
  const verified = brand.identityStatus === "VERIFIED" || brand.identityStatus === "VETTED_VERIFIED";
  if (!verified) {
    await patch(stableId, { status: row.entity_type === "SOLE_PROPRIETOR" ? "otp_required" : "brand_pending" });
    return publicRow((await load(stableId))!);
  }
  if (!row.campaign_id) {
    const referenceId = campaignReference(stableId, row);
    await patch(stableId, { campaign_reference_id: referenceId });
    const recovered = await recoverCampaign(String(row.brand_id), referenceId);
    if (recovered) {
      await patch(stableId, { campaign_id: recovered, status: "campaign_pending", rejection_reason: null });
    } else {
      const copy = campaignCopy(String(row.display_name || row.legal_name), stableId, String(row.email || ""));
      const usecase = row.entity_type === "SOLE_PROPRIETOR" ? "SOLE_PROPRIETOR" : "LOW_VOLUME";
      const qualified = await telnyx(`/10dlc/campaignBuilder/brand/${encodeURIComponent(String(row.brand_id))}/usecase/${usecase}`);
      const meta = ((qualified.data as Record<string, unknown> | undefined) ?? qualified) as { minSubUsecases?: number };
      const minSubs = Number(meta.minSubUsecases ?? (usecase === "LOW_VOLUME" ? 1 : 0));
      const subUsecases = minSubs > 0 ? ["ACCOUNT_NOTIFICATION"] : [];
      try {
        const created = await telnyx("/10dlc/campaignBuilder", {
          method: "POST",
          body: JSON.stringify({
            brandId: row.brand_id,
            usecase,
            subUsecases,
            ...copy,
            subscriberOptin: true,
            subscriberOptout: true,
            subscriberHelp: true,
            embeddedLink: true,
            embeddedPhone: false,
            termsAndConditions: true,
            autoRenewal: true,
            referenceId,
          }),
        });
        const campaignId = String(created.campaignId ?? (created.data as { campaignId?: string } | undefined)?.campaignId ?? "");
        if (!campaignId) throw new SmsError(502, "telnyx_failed", "Telnyx did not return a campaign.");
        await patch(stableId, { campaign_id: campaignId, usecase, status: "campaign_pending", rejection_reason: null });
      } catch (error) {
        const recoveredAfter = await recoverCampaign(String(row.brand_id), referenceId);
        if (recoveredAfter) {
          await patch(stableId, { campaign_id: recoveredAfter, usecase, status: "campaign_pending", rejection_reason: null });
        } else {
          const message = error instanceof SmsError ? error.message : "The texting campaign could not be created.";
          console.error("[sms] campaign create failed", stableId, message);
          await patch(stableId, {
            status: "campaign_failed",
            rejection_reason: message,
            provision_attempts: Number(row.provision_attempts ?? 0) + 1,
            provision_last_attempt_at: new Date().toISOString(),
          });
          throw error instanceof SmsError ? error : new SmsError(502, "telnyx_failed", message);
        }
      }
    }
  }
  const current = await load(stableId);
  if (!current?.campaign_id) return publicRow(current ?? row);
  const campaign = await campaignState(String(current.campaign_id));
  const status = String(campaign.campaignStatus || campaign.status || "");
  const notes = reasonText(campaign.failureReasons);
  if (REJECTED_CAMPAIGN.has(status)) {
    await patch(stableId, { status: "campaign_rejected", rejection_reason: notes || status || "The campaign was rejected.", review_notes: notes || null });
    return publicRow((await load(stableId))!);
  }
  if (status !== "MNO_PROVISIONED") {
    await patch(stableId, { status: "campaign_pending", rejection_reason: null, review_notes: notes || null });
    return publicRow((await load(stableId))!);
  }
  if (current.monthly_started_at && (current.status === "live" || current.status === "past_due" || current.billing_status === "processing")) {
    if (current.status !== "live" && current.status !== "past_due" && current.billing_status === "processing") {
      await patch(stableId, { status: "live" });
      return publicRow((await load(stableId))!);
    }
    return publicRow(current);
  }
  if (current.billing_status === "past_due") {
    await patch(stableId, { status: "past_due", rejection_reason: null });
    return publicRow((await load(stableId))!);
  }
  await patch(stableId, { status: "approved", rejection_reason: null });
  try {
    const provisioned = await provisionBarnNumber({ stableId, accountId: String(current.account_id), campaignId: String(current.campaign_id) });
    if (provisioned.campaignError) {
      console.error("[sms] campaign attach failed", stableId, provisioned.campaignError);
      await patch(stableId, { status: "number_pending", rejection_reason: provisioned.campaignError });
      return publicRow((await load(stableId))!);
    }
    if (provisioned.sendingReady) await startLiveBilling(stableId);
    else await patch(stableId, { status: "number_pending", provision_attempts: 0 });
  } catch (error) {
    const message = error instanceof SmsError ? error.message : "The barn texting number could not be set up.";
    console.error("[sms] number setup failed", stableId, message);
    await patch(stableId, {
      status: "number_failed",
      rejection_reason: message,
      provision_attempts: Number(current.provision_attempts ?? 0) + 1,
      provision_last_attempt_at: new Date().toISOString(),
    });
    throw error instanceof SmsError ? error : new SmsError(502, "telnyx_failed", message);
  }
  return publicRow((await load(stableId))!);
}

async function startLiveBilling(stableId: string) {
  const row = await load(stableId);
  if (!row) return;
  if (row.billing_status === "past_due") return;
  if (row.monthly_started_at) {
    if (row.billing_status === "processing") return;
    await patch(stableId, { status: "live" });
    return;
  }
  await chargeMonthlyPeriod(stableId, row, new Date().toISOString().slice(0, 10), true);
}

async function chargeMonthlyPeriod(stableId: string, row: Registration, period: string, first: boolean) {
  const invoiceId = await ensureMonthlyInvoice(String(row.account_id), stableId, period, (row.last_monthly_invoice_id as string | null) ?? null);
  await patch(stableId, { last_monthly_invoice_id: invoiceId, monthly_period: period, next_bill_on: first ? period : row.next_bill_on });
  const attempt = Number(row.monthly_attempts ?? 0) + 1;
  const keyAttempt = Number(row.monthly_key_attempt ?? 0) + 1;
  await patch(stableId, { monthly_key_attempt: keyAttempt, monthly_attempts: attempt, monthly_last_attempt_at: new Date().toISOString() });
  let charged: Awaited<ReturnType<typeof chargeTextingMonth>>;
  try {
    charged = await chargeTextingMonth(String(row.account_id), invoiceId, period, keyAttempt);
  } catch (error) {
    const message = error instanceof SmsError ? error.message : "The monthly texting payment could not be started.";
    console.error("[sms] monthly charge failed", stableId, message);
    await patch(stableId, {
      status: "past_due",
      billing_status: "past_due",
      monthly_started_at: row.monthly_started_at ?? new Date().toISOString(),
      last_monthly_invoice_id: invoiceId,
      monthly_period: period,
      next_bill_on: first ? period : row.next_bill_on ?? period,
    });
    return { status: "failed" as const, invoiceId, paymentId: null, message };
  }
  if (charged.status === "processing") {
    await patch(stableId, {
      status: first || row.status !== "past_due" ? "live" : "past_due",
      billing_status: "processing",
      monthly_started_at: row.monthly_started_at ?? new Date().toISOString(),
      monthly_attempts: attempt,
      monthly_last_attempt_at: new Date().toISOString(),
      last_monthly_invoice_id: invoiceId,
    });
    return charged;
  }
  if (charged.status === "paid") {
    await patch(stableId, {
      status: "live",
      billing_status: "active",
      monthly_started_at: row.monthly_started_at ?? new Date().toISOString(),
      last_monthly_invoice_id: invoiceId,
      monthly_attempts: 0,
      monthly_period: null,
      next_bill_on: addUtcMonth(period),
    });
    return charged;
  }
  await patch(stableId, {
    status: "past_due",
    billing_status: "past_due",
    monthly_started_at: row.monthly_started_at ?? new Date().toISOString(),
    last_monthly_invoice_id: invoiceId,
    monthly_attempts: attempt,
    monthly_last_attempt_at: new Date().toISOString(),
    next_bill_on: period,
  });
  return charged;
}

async function settleMonthly(stableId: string, row: Registration) {
  const state = await invoiceChargeState((row.last_monthly_invoice_id as string | null) ?? null);
  if (state === "paid") {
    const period = String(row.monthly_period || isoDate(row.next_bill_on) || new Date().toISOString().slice(0, 10));
    await patch(stableId, {
      billing_status: "active",
      status: "live",
      monthly_attempts: 0,
      monthly_period: null,
      next_bill_on: addUtcMonth(period),
    });
    return true;
  }
  if (state === "failed" && row.billing_status === "processing") {
    await patch(stableId, { billing_status: "past_due", status: "past_due" });
  }
  return false;
}

export async function retryBarnSmsBilling(stableId: string) {
  return withStableLock(stableId, async () => {
    const locked = await claimLock(stableId);
    if (!locked) throw new SmsError(409, "submit_in_progress", "This barn's texting billing is already being updated.");
    try {
      const row = (await load(stableId))!;
      if (row.cancelled_at) throw new SmsError(409, "cancelled", "Texting for this barn was cancelled.");
      if (row.billing_status === "processing") {
        await settleMonthly(stableId, row);
        return publicRow((await load(stableId))!);
      }
      if (row.billing_status === "past_due" && (await invoicePaid((row.last_monthly_invoice_id as string | null) ?? null))) {
        await settleMonthly(stableId, row);
        return publicRow((await load(stableId))!);
      }
      if (row.billing_status !== "past_due") return publicRow(row);
      const period = String(row.monthly_period || isoDate(row.next_bill_on) || new Date().toISOString().slice(0, 10));
      await chargeMonthlyPeriod(stableId, row, period, false);
      return publicRow((await load(stableId))!);
    } finally {
      await releaseLock(stableId);
    }
  });
}

export async function registrationAllowsSending(stableId: string) {
  const row = await load(stableId);
  if (!row || row.cancelled_at) return false;
  return row.status === "live" && (row.billing_status === "active" || row.billing_status === "processing");
}

export async function cancelRegistration(stableId: string) {
  return withStableLock(stableId, async () => {
    const locked = await claimLock(stableId);
    if (!locked) {
      const current = await load(stableId);
      if (!current) throw new SmsError(404, "not_found", "This barn has no texting registration.");
      throw new SmsError(409, "submit_in_progress", "This barn's texting registration is already being updated.");
    }
    try {
      const row = locked;
      const { data: number } = await supabase.from("stable_sms_numbers").select("from_e164,telnyx_phone_number_id,status").eq("stable_id", stableId).maybeSingle();
      if (number?.from_e164 && isReservedBarnPhone(String(number.from_e164))) {
        throw new SmsError(409, "platform_number", "That number sends Stayblz account alerts and cannot be released.");
      }
      if (number?.from_e164) {
        await telnyx(`/10dlc/phone_number_campaigns/${encodeURIComponent(String(number.from_e164))}`, { method: "DELETE" }, { ignoreMissing: true });
      }
      if (row.campaign_id) {
        await telnyx(`/10dlc/campaign/${encodeURIComponent(String(row.campaign_id))}`, { method: "DELETE" }, { ignoreMissing: true });
      }
      await releaseBarnNumber(stableId, number?.from_e164 ? String(number.from_e164) : null, number?.telnyx_phone_number_id ? String(number.telnyx_phone_number_id) : null);
      await supabase.from("paid_feature_consents").update({ revoked_at: new Date().toISOString() }).eq("stable_id", stableId).eq("feature_key", "sms").is("revoked_at", null);
      await patch(stableId, {
        status: "cancelled",
        billing_status: "cancelled",
        cancelled_at: new Date().toISOString(),
        next_bill_on: null,
        monthly_started_at: null,
        campaign_id: null,
        campaign_reference_id: null,
        last_cancelled_at: new Date().toISOString(),
        setup_paid_at: null,
        setup_invoice_id: null,
      });
      return publicRow((await load(stableId))!);
    } finally {
      await releaseLock(stableId);
    }
  });
}

function provisionRetryDue(row: { provision_attempts?: unknown; provision_last_attempt_at?: unknown }) {
  const attempts = Number(row.provision_attempts ?? 0);
  if (attempts >= PROVISION_RETRY_CAP) return false;
  if (!row.provision_last_attempt_at) return true;
  const wait = PROVISION_BACKOFF_MS[Math.min(attempts, PROVISION_BACKOFF_MS.length) - 1] ?? PROVISION_BACKOFF_MS[0];
  return Date.now() - new Date(String(row.provision_last_attempt_at)).getTime() >= wait;
}

export async function refreshPendingRegistrations() {
  const { data, error } = await supabase
    .from("barn_sms_registrations")
    .select("stable_id,status,provision_attempts,provision_last_attempt_at")
    .is("cancelled_at", null)
    .in("status", ["setup_processing", "brand_pending", "otp_required", "campaign_pending", "approved", "number_pending", "campaign_failed", "number_failed"]);
  if (error) return;
  for (const row of data ?? []) {
    if ((row.status === "campaign_failed" || row.status === "number_failed") && !provisionRetryDue(row)) continue;
    await refreshRegistration(String(row.stable_id)).catch((error) => {
      console.error("[sms] registration refresh failed", row.stable_id, error instanceof Error ? error.message : error);
    });
  }
}

export async function runBarnSmsBilling() {
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from("barn_sms_registrations")
    .select("stable_id,account_id,next_bill_on,billing_status,status,last_monthly_invoice_id,monthly_period,monthly_attempts,monthly_last_attempt_at,monthly_started_at")
    .is("cancelled_at", null)
    .in("billing_status", ["active", "past_due", "processing"]);
  if (error) return;
  for (const row of data ?? []) {
    const stableId = String(row.stable_id);
    await withStableLock(stableId, async () => {
      const locked = await claimLock(stableId);
      if (!locked) return;
      try {
        const current = (await load(stableId))!;
        if (current.billing_status === "processing" || current.billing_status === "past_due") {
          if (await settleMonthly(stableId, current)) return;
        }
        if (current.billing_status === "processing") return;
        const due = isoDate(current.next_bill_on);
        if (!due || due > today) return;
        if (current.billing_status === "past_due" && Number(current.monthly_attempts ?? 0) >= MONTHLY_RETRY_CAP) return;
        if (current.monthly_last_attempt_at && isoDate(current.monthly_last_attempt_at) === today && current.billing_status === "past_due") return;
        const period = String(current.monthly_period || due || today);
        await chargeMonthlyPeriod(stableId, current, period, false);
      } catch (error) {
        console.error("[sms] monthly billing failed", stableId, error instanceof Error ? error.message : error);
      } finally {
        await releaseLock(stableId);
      }
    });
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
export function startBarnSmsSchedule() {
  if (timer || process.env.NODE_ENV === "test") return false;
  const tick = () => {
    void refreshPendingRegistrations().catch(() => undefined);
    void runBarnSmsBilling().catch(() => undefined);
  };
  timer = setInterval(tick, 15 * 60_000);
  setTimeout(tick, 20_000).unref();
  timer.unref();
  return true;
}

export function maskEin(value: string) {
  const digits = value.replace(/\D/g, "");
  return digits ? `••-•••${digits.slice(-4)}` : "";
}

export { normalizePhoneE164 };
