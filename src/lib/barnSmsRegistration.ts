/**
 * Each barn registers its own 10DLC brand and campaign. Numbers are not shared across brands.
 * The EIN is sent to Telnyx and then kept only as the last four digits. It is never logged.
 */
import { supabase } from "./supabase";
import { normalizePhoneE164, normalizeUsPhoneE164, smsAvailable, telnyxAuthHeaders, telnyxFetch } from "./sms";
import { SmsError } from "./smsDelivery";
import { chargeTextingMonth, chargeTextingSetup, registrationSchemaMissing } from "./barnSmsBilling";
import { provisionBarnNumber } from "./smsNumbers";
import { siteOrigin } from "./site";

const FREE_RESUBMITS = 2;
const REJECTED_CAMPAIGN = new Set(["TCR_FAILED", "TELNYX_FAILED", "MNO_REJECTED", "MNO_PROVISIONING_FAILED"]);

const ENTITY = new Set(["PRIVATE_PROFIT", "PUBLIC_PROFIT", "NON_PROFIT", "GOVERNMENT", "SOLE_PROPRIETOR"]);
const APPROVED = new Set(["MNO_PROVISIONED", "MNO_ACCEPTED", "ACTIVE"]);

type Registration = Record<string, unknown>;

function text(value: unknown, max: number) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function digitsEin(value: unknown) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length === 9 ? digits : "";
}

async function telnyx(path: string, init?: RequestInit) {
  const response = await telnyxFetch(`https://api.telnyx.com/v2${path}`, {
    ...init,
    headers: { ...telnyxAuthHeaders(), ...(init?.headers ?? {}) },
  });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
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
  const given = text(website, 255);
  if (/^https?:\/\//i.test(given)) return given;
  return `${siteOrigin()}/barn-texting/barn/${stableId}`;
}

function campaignCopy(barn: string, stableId: string) {
  const name = barn || "this barn";
  const site = siteOrigin();
  return {
    description: `${name} sends invoice and account texts to its own clients through Stayblz. Messages name the barn and may include an invoice amount, due date, and pay link.`,
    messageFlow: `A client of ${name} opts in on the public page ${site}/barn-texting/barn/${stableId}, on the barn pay page, or on the opt-in link the barn emails. The consent box starts unchecked and states message frequency, message and data rates, STOP, and HELP. Privacy: ${site}/privacy. Terms: ${site}/terms. Stayblz stores the consent wording and time. Reply STOP to opt out, HELP for help, and START to opt back in. Opt-in is not required to pay an invoice.`,
    sample1: `${name}: invoice 1001 for $120.00 is due 2026-12-15. Pay: ${site}/pay/example Reply STOP to opt out. Reply HELP for help.`,
    sample2: `${name}: Your invoice is ready. Reply STOP to opt out. Reply HELP for help.`,
    helpMessage: `${name} texts: reply HELP for help or STOP to opt out. ${site}/support`,
    helpKeywords: "HELP",
    optinKeywords: "START",
    optinMessage: `${name}: You agreed to invoice texts. Message frequency varies. Message and data rates may apply. Reply HELP for help, STOP to cancel.`,
    optoutKeywords: "STOP",
    optoutMessage: `${name}: You are opted out and will not receive more texts. Reply START to opt back in.`,
    privacyPolicyLink: `${site}/privacy`,
    termsAndConditionsLink: `${site}/terms`,
    embeddedLinkSample: `${site}/pay/example`,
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
    reviewNotes: row.review_notes ?? null,
    resubmitCount: Number(row.resubmit_count ?? 0),
    setupPaid: !!row.setup_paid_at,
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
  const entityType = text(body.entityType, 32) || "PRIVATE_PROFIT";
  if (!ENTITY.has(entityType)) throw new SmsError(400, "bad_entity", "Choose the barn's business type.");
  const sole = entityType === "SOLE_PROPRIETOR";
  const ein = sole ? "" : digitsEin(body.ein);
  const current = await load(stableId);
  if (!sole && !ein && !current?.ein && !current?.ein_last4) throw new SmsError(400, "ein_required", "Enter the barn's 9-digit EIN.");
  const phone = normalizeUsPhoneE164(text(body.phone, 32));
  const mobile = normalizeUsPhoneE164(text(body.mobilePhone, 32) || text(body.phone, 32));
  if (!phone || !mobile) throw new SmsError(400, "bad_phone", "Enter a US phone number.");
  const row = {
    stable_id: stableId,
    account_id: accountId,
    status: current?.status === "live" ? "live" : current?.brand_id ? current.status : "draft",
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
    state: text(body.state, 2).toUpperCase(),
    postal_code: text(body.postalCode, 10),
    website: text(body.website, 255),
    updated_at: new Date().toISOString(),
  };
  if (!row.legal_name || !row.first_name || !row.last_name || !row.email.includes("@") || !row.street || !row.city || row.state.length !== 2 || !/^\d{5}(-\d{4})?$/.test(row.postal_code)) {
    throw new SmsError(400, "details_required", "Enter the barn's legal name, contact, and address.");
  }
  if (current?.cancelled_at) {
    Object.assign(row, { cancelled_at: null, status: "draft", billing_status: "none", brand_id: null, campaign_id: null, rejection_reason: null });
  }
  const saved = await supabase.from("barn_sms_registrations").upsert(row, { onConflict: "stable_id" }).select("*").single();
  if (saved.error) {
    if (registrationSchemaMissing(saved.error)) throw new SmsError(503, "schema_pending", "Barn texting registration isn't ready yet.");
    throw new SmsError(503, "sms_unavailable", "The barn details could not be saved.");
  }
  return publicRow(saved.data as Registration);
}

async function patch(stableId: string, values: Record<string, unknown>) {
  const { error } = await supabase.from("barn_sms_registrations").update({ ...values, updated_at: new Date().toISOString() }).eq("stable_id", stableId);
  if (error) throw new SmsError(503, "sms_unavailable", "Barn texting registration could not be updated.");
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
    vertical: "PROFESSIONAL",
  };
}

export async function submitRegistration(stableId: string, accountId: string) {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const row = await load(stableId);
  if (!row) throw new SmsError(409, "details_required", "Save the barn's business details before submitting.");
  if (row.cancelled_at) throw new SmsError(409, "cancelled", "Texting for this barn was cancelled. Save the details again to start over.");
  if (!row.legal_name || !row.email || !row.phone || !row.street || !row.city || !row.state || !row.postal_code) {
    throw new SmsError(400, "details_required", "Save the barn's business details before submitting.");
  }
  if (row.entity_type !== "SOLE_PROPRIETOR" && !row.ein && !row.ein_last4) throw new SmsError(400, "ein_required", "Enter the barn's 9-digit EIN.");
  if ((row.status === "brand_rejected" || row.status === "campaign_rejected") && Number(row.resubmit_count ?? 0) >= FREE_RESUBMITS) {
    throw new SmsError(409, "resubmit_limit", "This barn has used its free registration resubmissions. Contact Stayblz before another carrier review.");
  }
  if (!row.setup_paid_at) {
    const invoiceId = await chargeTextingSetup(accountId, stableId, (row.setup_invoice_id as string | null) ?? null);
    await patch(stableId, { setup_invoice_id: invoiceId, setup_paid_at: new Date().toISOString(), account_id: accountId });
  }
  const paid = await load(stableId);
  if (!paid) throw new SmsError(503, "sms_unavailable", "Barn texting registration could not be read.");
  if (paid.brand_id && (paid.status === "brand_rejected" || paid.status === "campaign_rejected")) {
    if (paid.entity_type !== "SOLE_PROPRIETOR" && !paid.ein) throw new SmsError(400, "ein_required", "Enter the barn's EIN again to resubmit.");
    await telnyx(`/10dlc/brand/${encodeURIComponent(String(paid.brand_id))}`, { method: "PUT", body: JSON.stringify(brandBody(paid)) });
    await patch(stableId, {
      ein: null,
      campaign_id: paid.status === "campaign_rejected" ? null : paid.campaign_id,
      status: paid.entity_type === "SOLE_PROPRIETOR" ? "otp_required" : "brand_pending",
      rejection_reason: null,
      resubmit_count: Number(paid.resubmit_count ?? 0) + 1,
    });
    if (paid.entity_type === "SOLE_PROPRIETOR") await triggerOtp(String(paid.brand_id));
  } else if (!paid.brand_id) {
    if (paid.entity_type !== "SOLE_PROPRIETOR" && !paid.ein) throw new SmsError(400, "ein_required", "Enter the barn's EIN again to resubmit.");
    const created = await telnyx("/10dlc/brand", { method: "POST", body: JSON.stringify(brandBody(paid)) });
    const brandId = String(created.brandId ?? (created.data as { brandId?: string } | undefined)?.brandId ?? "");
    if (!brandId) throw new SmsError(502, "telnyx_failed", "Telnyx did not return a brand.");
    await patch(stableId, {
      brand_id: brandId,
      ein: null,
      status: paid.entity_type === "SOLE_PROPRIETOR" ? "otp_required" : "brand_pending",
      rejection_reason: null,
    });
    if (paid.entity_type === "SOLE_PROPRIETOR") await triggerOtp(brandId);
  }
  return refreshRegistration(stableId);
}

export async function verifyRegistrationOtp(stableId: string, pin: string) {
  const row = await load(stableId);
  if (!row?.brand_id) throw new SmsError(409, "brand_required", "Submit the barn registration before the verification code.");
  const code = pin.replace(/\D/g, "");
  if (code.length < 4) throw new SmsError(400, "bad_otp", "Enter the verification code.");
  await telnyx(`/10dlc/brand/${encodeURIComponent(String(row.brand_id))}/smsOtp`, { method: "PUT", body: JSON.stringify({ otpPin: code }) });
  return refreshRegistration(stableId);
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
  const data = ((body.data as Record<string, unknown> | undefined) ?? body) as { identityStatus?: string; status?: string; failureReasons?: string };
  return data;
}

async function campaignState(campaignId: string) {
  const body = await telnyx(`/10dlc/campaign/${encodeURIComponent(campaignId)}`);
  const data = ((body.data as Record<string, unknown> | undefined) ?? body) as { campaignStatus?: string; status?: string; failureReasons?: string };
  return data;
}

export async function refreshRegistration(stableId: string) {
  const row = await load(stableId);
  if (!row) return null;
  if (row.cancelled_at) return publicRow(row);
  if (!row.brand_id && !row.campaign_id) return publicRow(row);
  const brand = row.brand_id ? await brandState(String(row.brand_id)) : { identityStatus: "VERIFIED", status: "OK" };
  if (brand.status === "REGISTRATION_FAILED") {
    await patch(stableId, { status: "brand_rejected", rejection_reason: reasonText(brand.failureReasons) || "The brand registration was rejected." });
    return publicRow((await load(stableId))!);
  }
  const verified = brand.identityStatus === "VERIFIED" || brand.identityStatus === "VETTED_VERIFIED";
  if (!verified) {
    await patch(stableId, { status: row.entity_type === "SOLE_PROPRIETOR" ? "otp_required" : "brand_pending" });
    return publicRow((await load(stableId))!);
  }
  if (!row.campaign_id) {
    const copy = campaignCopy(String(row.display_name || row.legal_name), stableId);
    const usecase = row.entity_type === "SOLE_PROPRIETOR" ? "SOLE_PROPRIETOR" : "LOW_VOLUME";
    const qualified = await telnyx(`/10dlc/campaignBuilder/brand/${encodeURIComponent(String(row.brand_id))}/usecase/${usecase}`);
    const meta = ((qualified.data as Record<string, unknown> | undefined) ?? qualified) as { minSubUsecases?: number; mnoMetadata?: Record<string, unknown> };
    const minSubs = Number(meta.minSubUsecases ?? (usecase === "LOW_VOLUME" ? 1 : 0));
    const subUsecases = minSubs > 0 ? ["ACCOUNT_NOTIFICATION"] : [];
    const lockUntil = new Date(Date.now() + 60_000).toISOString();
    const claimed = await supabase
      .from("barn_sms_registrations")
      .update({ refresh_lock_until: lockUntil, updated_at: new Date().toISOString() })
      .eq("stable_id", stableId)
      .is("campaign_id", null)
      .select("stable_id")
      .maybeSingle();
    if (claimed.error || !claimed.data) return publicRow((await load(stableId)) ?? row);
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
        referenceId: `stayblz-${stableId}-${Date.now()}`,
      }),
    });
    const campaignId = String(created.campaignId ?? (created.data as { campaignId?: string } | undefined)?.campaignId ?? "");
    if (!campaignId) throw new SmsError(502, "telnyx_failed", "Telnyx did not return a campaign.");
    await patch(stableId, { campaign_id: campaignId, usecase, status: "campaign_pending", rejection_reason: null });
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
  if (!APPROVED.has(status)) {
    await patch(stableId, { status: "campaign_pending", rejection_reason: null, review_notes: notes || null });
    return publicRow((await load(stableId))!);
  }
  await patch(stableId, { status: "approved", rejection_reason: null });
  const provisioned = await provisionBarnNumber({ stableId, accountId: String(current.account_id), campaignId: String(current.campaign_id) });
  if (provisioned.sendingReady) await startLiveBilling(stableId);
  else await patch(stableId, { status: "number_pending" });
  return publicRow((await load(stableId))!);
}

async function startLiveBilling(stableId: string) {
  const row = await load(stableId);
  if (!row || row.monthly_started_at) {
    await patch(stableId, { status: "live" });
    return;
  }
  const period = new Date().toISOString().slice(0, 7);
  const charged = await chargeTextingMonth(String(row.account_id), stableId, period);
  const next = new Date();
  next.setUTCMonth(next.getUTCMonth() + 1);
  await patch(stableId, {
    status: charged.paid ? "live" : "past_due",
    billing_status: charged.paid ? "active" : "past_due",
    monthly_started_at: new Date().toISOString(),
    last_monthly_invoice_id: charged.invoiceId,
    next_bill_on: next.toISOString().slice(0, 10),
  });
}

export async function registrationAllowsSending(stableId: string) {
  const row = await load(stableId);
  if (!row || row.cancelled_at) return false;
  return row.status === "live" && row.billing_status === "active";
}

export async function cancelRegistration(stableId: string) {
  const row = await load(stableId);
  if (!row) throw new SmsError(404, "not_found", "This barn has no texting registration.");
  if (row.campaign_id) {
    await telnyx(`/10dlc/campaign/${encodeURIComponent(String(row.campaign_id))}`, { method: "DELETE" });
  }
  const { data: number } = await supabase.from("stable_sms_numbers").select("from_e164,telnyx_phone_number_id").eq("stable_id", stableId).maybeSingle();
  if (number?.from_e164) {
    await telnyx(`/10dlc/phone_number_campaigns/${encodeURIComponent(String(number.from_e164))}`, { method: "DELETE" });
  }
  if (number?.telnyx_phone_number_id) {
    await telnyx(`/phone_numbers/${encodeURIComponent(String(number.telnyx_phone_number_id))}`, { method: "DELETE" });
  }
  await supabase.from("stable_sms_numbers").update({ status: "released", updated_at: new Date().toISOString() }).eq("stable_id", stableId);
  await patch(stableId, { status: "cancelled", billing_status: "cancelled", cancelled_at: new Date().toISOString(), next_bill_on: null });
  return publicRow((await load(stableId))!);
}

export async function refreshPendingRegistrations() {
  const { data, error } = await supabase
    .from("barn_sms_registrations")
    .select("stable_id")
    .is("cancelled_at", null)
    .in("status", ["brand_pending", "otp_required", "campaign_pending", "approved", "number_pending"]);
  if (error) return;
  for (const row of data ?? []) {
    await refreshRegistration(String(row.stable_id)).catch(() => undefined);
  }
}

export async function runBarnSmsBilling() {
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from("barn_sms_registrations")
    .select("stable_id,account_id,next_bill_on,billing_status")
    .is("cancelled_at", null)
    .in("billing_status", ["active", "past_due"])
    .lte("next_bill_on", today);
  if (error) return;
  for (const row of data ?? []) {
    const period = String(row.next_bill_on).slice(0, 7);
    const charged = await chargeTextingMonth(String(row.account_id), String(row.stable_id), period).catch(() => ({ paid: false as const, invoiceId: null }));
    const next = new Date(`${row.next_bill_on}T00:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 1);
    await patch(String(row.stable_id), {
      billing_status: charged.paid ? "active" : "past_due",
      status: charged.paid ? "live" : "past_due",
      last_monthly_invoice_id: charged.invoiceId,
      next_bill_on: charged.paid ? next.toISOString().slice(0, 10) : row.next_bill_on,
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
