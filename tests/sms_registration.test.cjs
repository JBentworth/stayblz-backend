const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_SMS = "on";
process.env.TELNYX_API_KEY = "test-key";
process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
process.env.TELNYX_FROM_NUMBER = "+16072289032";
process.env.TELNYX_PUBLIC_KEY = "test";
process.env.SMS_PRICE_CENTS_PER_SEGMENT = "5";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const sms = require("../dist/lib/sms");
const { paidFeature } = require("../dist/lib/paidFeatures");
const { runBarnSmsBilling, refreshPendingRegistrations, registrationAllowsSending } = require("../dist/lib/barnSmsRegistration");
const { runBillingSweep } = require("../dist/lib/billing/schedule");
const { barnSmsConsentText } = require("../dist/lib/barnSmsConsent");
const { addUtcMonth } = require("../dist/lib/barnSmsBilling");

const owner = "84444444-4444-4444-8444-444444444444";
const tokens = {};
let database, server, origin, stableId;
const calls = [];
let campaignStatus = "MNO_PENDING";
let rejectCampaign = false;
let brandCreates = 0;
let campaignCreates = 0;
let brandIdentity = "VERIFIED";
let brandStatus = "OK";
let failCampaignCreate = false;
let failAttach = false;
let recoverCampaign = false;
let otpSends = 0;
let lastCampaignBody = null;
let revetFails = false;
let brandReads = 0;

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [owner, "owner@register.test"]);
  tokens[owner] = auth.createSession({ id: owner, username: "owner@register.test", displayName: "Owner", role: "member", email: "owner@register.test" });
  sms.useSmsFetch(async (url, init) => {
    const href = String(url);
    const method = init?.method ?? "GET";
    const path = href.replace("https://api.telnyx.com/v2", "");
    calls.push({ href, method, body: init?.body ? String(init.body) : "" });
    const allowed =
      (method === "POST" && path === "/10dlc/brand") ||
      (method === "GET" && /^\/10dlc\/brand\/[^/?]+$/.test(path)) ||
      (method === "PUT" && /^\/10dlc\/brand\/[^/?]+$/.test(path)) ||
      (method === "PUT" && /^\/10dlc\/brand\/[^/?]+\/revet$/.test(path)) ||
      ((method === "POST" || method === "PUT") && /^\/10dlc\/brand\/[^/?]+\/smsOtp$/.test(path)) ||
      (method === "GET" && /^\/10dlc\/campaignBuilder\/brand\/[^/?]+\/usecase\/[^/?]+$/.test(path)) ||
      (method === "POST" && path === "/10dlc/campaignBuilder") ||
      (method === "GET" && path.startsWith("/10dlc/campaign?brandId=")) ||
      ((method === "GET" || method === "DELETE") && /^\/10dlc\/campaign\/[^/?]+$/.test(path)) ||
      (method === "POST" && path === "/10dlc/phone_number_campaigns") ||
      ((method === "GET" || method === "DELETE") && /^\/10dlc\/phone_number_campaigns\/[^/?]+$/.test(path)) ||
      (method === "GET" && path.startsWith("/phone_numbers")) ||
      (method === "DELETE" && /^\/phone_numbers\/[^/?]+$/.test(path)) ||
      (method === "GET" && path.startsWith("/available_phone_numbers")) ||
      (method === "POST" && path === "/number_orders") ||
      (method === "POST" && path === "/messages");
    if (!allowed) return { ok: false, status: 404, json: async () => ({ errors: [{ detail: `unsupported ${method} ${path}` }] }) };
    if (path === "/10dlc/brand" && method === "POST") {
      brandCreates += 1;
      return { ok: true, json: async () => ({ brandId: `brand-${brandCreates}`, identityStatus: "VERIFIED", status: "OK" }) };
    }
    if (path.includes("/smsOtp") && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (!String(body.pinSms ?? "").includes("@OTP_PIN@") || !body.successSms) return { ok: false, status: 422, json: async () => ({ errors: [{ detail: "pinSms and successSms are required" }] }) };
      otpSends += 1;
      return { ok: true, json: async () => ({ brandId: "brand-1", referenceId: "OTP1" }) };
    }
    if (path.endsWith("/revet") && method === "PUT") {
      if (revetFails) return { ok: false, status: 422, json: async () => ({ errors: [{ detail: "revet limit reached" }] }) };
      return { ok: true, json: async () => ({ brandId: "brand-1" }) };
    }
    if (path.startsWith("/10dlc/brand/") && method === "PUT") return { ok: true, json: async () => ({ brandId: "brand-1", identityStatus: brandIdentity, status: brandStatus }) };
    if (path.startsWith("/10dlc/brand/") && method === "GET") {
      brandReads += 1;
      return { ok: true, json: async () => ({ brandId: "brand-1", identityStatus: brandIdentity, status: brandStatus }) };
    }
    if (path.includes("/usecase/")) return { ok: true, json: async () => ({ usecase: "LOW_VOLUME", minSubUsecases: 1, maxSubUsecases: 5 }) };
    if (path.startsWith("/10dlc/campaign?brandId=") && method === "GET") {
      return { ok: true, json: async () => ({ records: recoverCampaign ? [{ campaignId: "camp-recovered", referenceId: lastCampaignBody?.referenceId || "" }] : [] }) };
    }
    if (path === "/10dlc/campaignBuilder" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      lastCampaignBody = body;
      if (failCampaignCreate) return { ok: false, status: 504, json: async () => ({ errors: [{ detail: "timeout" }] }) };
      const required = ["brandId", "description", "usecase", "messageFlow", "sample1", "sample2", "helpKeywords", "helpMessage", "optinKeywords", "optinMessage", "optoutKeywords", "optoutMessage", "privacyPolicyLink", "termsAndConditionsLink", "embeddedLinkSample", "referenceId"];
      const missing = required.filter((key) => !body[key]);
      if (missing.length || !Array.isArray(body.subUsecases) || body.subUsecases.length < 1) {
        return { ok: false, status: 422, json: async () => ({ errors: [{ detail: `missing ${missing.join(",") || "subUsecases"}` }] }) };
      }
      campaignCreates += 1;
      return { ok: true, json: async () => ({ campaignId: `camp-barn-${campaignCreates}` }) };
    }
    if (path.startsWith("/10dlc/campaign/") && method === "DELETE") return { ok: true, status: 200, json: async () => ({ message: "deactivated" }) };
    if (path.startsWith("/phone_numbers/") && method === "DELETE") return { ok: true, json: async () => ({ data: { id: "pn_real" } }) };
    if (path.startsWith("/10dlc/campaign/") && method === "GET") {
      const notes = [{ description: "Your SMS opt-in could not be verified because the point of opt-in is behind an account login." }];
      if (rejectCampaign) return { ok: true, json: async () => ({ campaignStatus: "TCR_FAILED", status: "ACTIVE", failureReasons: [{ description: "Sample messages need STOP wording." }] }) };
      return { ok: true, json: async () => ({ campaignStatus, status: "ACTIVE", failureReasons: notes }) };
    }
    if (path.startsWith("/phone_numbers") && method === "GET") {
      if (path.includes("filter")) return { ok: true, json: async () => ({ data: [{ id: "pn_real", phone_number: "+15055550666" }] }) };
      return { ok: true, json: async () => ({ data: [{ id: "pn_alert", phone_number: "+16072289032", messaging_profile_id: "profile-test" }] }) };
    }
    if (path.startsWith("/available_phone_numbers")) return { ok: true, json: async () => ({ data: [{ phone_number: "+15055550666" }] }) };
    if (path === "/number_orders") return { ok: true, json: async () => ({ data: { id: "ord_r", phone_numbers: [{ id: "order_phone", phone_number: "+15055550666" }] } }) };
    if (path === "/10dlc/phone_number_campaigns" && method === "POST") {
      if (failAttach) return { ok: false, status: 502, json: async () => ({ errors: [{ detail: "attach failed" }] }) };
      return { ok: true, json: async () => ({ assignmentStatus: "ASSIGNED" }) };
    }
    if (path.startsWith("/10dlc/phone_number_campaigns/") && method === "DELETE") return { ok: true, status: 404, json: async () => ({}) };
    if (path.startsWith("/10dlc/phone_number_campaigns/")) return { ok: true, json: async () => ({ assignmentStatus: failAttach ? "FAILED" : "ASSIGNED", tmobileNumberMappingStatus: "ADDED", attNumberMappingStatus: "ADDED" }) };
    return { ok: true, json: async () => ({ data: { id: "msg_r" } }) };
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  stableId = (await call("/api/workspaces", { json: { name: "Register Barn" } })).data.stable.id;
  await db.query("insert into billing_methods (account_id,type,provider,provider_ref,last4,exp_month,exp_year,status) values ($1,'card','test','tok_visa','4242',12,2030,'active')", [owner]);
  const texting = paidFeature("sms");
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'sms', $3, $4, $5, $6)`,
    [stableId, owner, texting.priceSummary, texting.priceCents, texting.billingUnit, texting.termsVersion],
  );
});

after(async () => {
  sms.useSmsFetch(null);
  auth.destroySession(tokens[owner]);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method, json } = {}) {
  const headers = { Authorization: "Bearer " + tokens[owner], "X-Stayblz-Stable": stableId };
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, { method: method ?? (json !== undefined ? "POST" : "GET"), headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function publicCall(path, { method, json } = {}) {
  const headers = {};
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, { method: method ?? (json !== undefined ? "POST" : "GET"), headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
}

const details = {
  entityType: "PRIVATE_PROFIT",
  legalName: "Register Barn LLC",
  displayName: "Register Barn With A Very Long Display Name For Carrier Limits",
  ein: "123456789",
  firstName: "Jason",
  lastName: "Berry",
  email: "office@register.test",
  phone: "5055550199",
  mobilePhone: "5055550199",
  street: "1 Barn Rd",
  city: "Raton",
  state: "NM",
  postalCode: "87740",
  website: "example.test",
};

test("month-end billing dates stay in the next month", () => {
  assert.equal(addUtcMonth("2027-01-31"), "2027-02-28");
  assert.equal(addUtcMonth("2028-01-31"), "2028-02-29");
});

test("registration charges setup once, hides the EIN, waits for approval, then goes live", async () => {
  const oldConsent = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(oldConsent.status, 409);

  const badState = await call("/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, state: "ZZ" } });
  assert.equal(badState.status, 400);

  const saved = await call("/api/workspace/billing/sms/registration", { method: "PUT", json: details });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.registration.einLast4, "6789");
  assert.equal(saved.data.registration.website, "https://example.test");
  assert.equal(JSON.stringify(saved.data).includes("123456789"), false);

  const [first, second] = await Promise.all([
    call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} }),
    call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} }),
  ]);
  const submitted = first.status === 200 ? first : second;
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  assert.equal(submitted.data.registration.setupPaid, true);
  assert.equal(submitted.data.registration.status, "campaign_pending");
  assert.equal(submitted.data.registration.reviewNotes, null);
  assert.equal(brandCreates, 1);
  assert.equal(campaignCreates, 1);
  assert.equal(lastCampaignBody.vertical, undefined);
  assert.match(lastCampaignBody.messageFlow, new RegExp(barnSmsConsentText(details.displayName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(String(lastCampaignBody.referenceId), /^stayblz-/);
  assert.match(lastCampaignBody.helpMessage, /office@register\.test/);
  assert.match(lastCampaignBody.sample1, /2027-01-15/);
  assert.match(lastCampaignBody.sample1, /\/pay\/inv-1001/);
  assert.ok(lastCampaignBody.sample1.length <= 255);
  assert.equal(calls.some((row) => row.body.includes("123456789")), true);
  assert.equal(calls.some((row) => row.body.includes("AGRICULTURE")), true);
  const stored = await database.db.query("select ein, ein_last4, website from barn_sms_registrations where stable_id = $1", [stableId]);
  assert.equal(stored.rows[0].ein, null);
  assert.equal(stored.rows[0].ein_last4, "6789");

  const again = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(brandCreates, 1);
  const setupCharges = await database.db.query("select count(*)::int as n from billing_invoices where account_id = $1 and memo = 'Stayblz Texting setup' and status = 'paid'", [owner]);
  assert.equal(setupCharges.rows[0].n, 1);

  const early = await call("/api/workspace/billing/sms/number/provision", { method: "POST", json: {} });
  assert.equal(early.status, 409);
  assert.equal(early.data.code, "campaign_pending");

  campaignStatus = "MNO_ACCEPTED";
  const stillPending = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(stillPending.data.registration.status, "campaign_pending");

  campaignStatus = "MNO_PROVISIONED";
  const live = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(live.status, 200, JSON.stringify(live.data));
  assert.equal(live.data.registration.status, "live");
  const number = await call("/api/workspace/billing/sms/number");
  assert.equal(number.data.from, "+15055550666");
  const monthly = await database.db.query("select count(*)::int as n from billing_invoices where account_id = $1 and memo = 'Stayblz Texting monthly' and status = 'paid'", [owner]);
  assert.equal(monthly.rows[0].n, 1);

  const optIn = await publicCall(`/api/public/barn-texting/barn/${stableId}`);
  assert.equal(optIn.status, 200, JSON.stringify(optIn.data));
  assert.equal(optIn.data.consentText, barnSmsConsentText(details.displayName));
  const agreed = await publicCall(`/api/public/barn-texting/barn/${stableId}`, { method: "POST", json: { phone: "5055550100", consentAccepted: true } });
  assert.equal(agreed.status, 201, JSON.stringify(agreed.data));
  const storedConsent = await database.db.query("select consent_text from barn_sms_consents where stable_id = $1 and phone_e164 = '+15055550100'", [stableId]);
  assert.equal(storedConsent.rows[0].consent_text, barnSmsConsentText(details.displayName));

  const cancelled = await call("/api/workspace/billing/sms/registration/cancel", { method: "POST", json: {} });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  assert.equal(cancelled.data.registration.status, "cancelled");
  const released = await database.db.query("select status from stable_sms_numbers where stable_id = $1", [stableId]);
  assert.equal(released.rows[0].status, "released");
  assert.equal(calls.some((row) => row.method === "DELETE" && row.href.includes("/phone_numbers/pn_real")), true);
  const unassignAt = calls.findIndex((row) => row.method === "DELETE" && row.href.includes("/10dlc/phone_number_campaigns/"));
  const campaignDeleteAt = calls.findIndex((row) => row.method === "DELETE" && row.href.includes("/10dlc/campaign/"));
  assert.ok(unassignAt >= 0 && campaignDeleteAt > unassignAt);

  const blocked = await call("/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, ein: "123456789" } });
  assert.equal(blocked.status, 200, JSON.stringify(blocked.data));
  const revoked = await database.db.query("select count(*)::int as n from paid_feature_consents where stable_id = $1 and feature_key = 'sms' and revoked_at is null", [stableId]);
  assert.equal(revoked.rows[0].n, 0);
  const noConsent = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(noConsent.status, 402);
});

test("restarting after cancel reuses the brand and charges setup again", async () => {
  const texting = paidFeature("sms");
  await database.db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version, accepted_at)
     values ($1, $2, 'sms', $3, $4, $5, $6, now() + interval '1 second')`,
    [stableId, owner, texting.priceSummary, texting.priceCents, texting.billingUnit, texting.termsVersion],
  );
  campaignStatus = "MNO_PENDING";
  const submitted = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  assert.equal(brandCreates, 1);
  const setupCharges = await database.db.query("select count(*)::int as n from billing_invoices where account_id = $1 and memo = 'Stayblz Texting setup'", [owner]);
  assert.equal(setupCharges.rows[0].n, 2);
  const row = await database.db.query("select monthly_started_at, billing_status, brand_id from barn_sms_registrations where stable_id = $1", [stableId]);
  assert.equal(row.rows[0].monthly_started_at, null);
  assert.equal(row.rows[0].billing_status, "none");
  assert.equal(row.rows[0].brand_id, "brand-1");
});

test("a rejected campaign shows the reason and can be submitted again without a second setup charge", async () => {
  rejectCampaign = true;
  campaignStatus = "MNO_PENDING";
  await database.db.query("update barn_sms_registrations set campaign_id = null, status = 'brand_pending', resubmit_count = 0 where stable_id = $1", [stableId]);
  const refreshed = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  assert.equal(refreshed.data.registration.status, "campaign_rejected");
  assert.match(refreshed.data.registration.rejectionReason, /STOP/);
  rejectCampaign = false;
  const brandsBefore = brandCreates;
  const resubmitted = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(resubmitted.status, 200, JSON.stringify(resubmitted.data));
  assert.equal(resubmitted.data.registration.status, "campaign_pending");
  assert.equal(brandCreates, brandsBefore);
  const setupCharges = await database.db.query("select count(*)::int as n from billing_invoices where account_id = $1 and memo = 'Stayblz Texting setup'", [owner]);
  assert.equal(setupCharges.rows[0].n, 2);
  rejectCampaign = true;
  const rejectedAgain = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(rejectedAgain.data.registration.status, "campaign_rejected");
  const limited = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(limited.status, 409);
  assert.equal(limited.data.code, "resubmit_limit");
  rejectCampaign = false;
});

test("an unverified brand is a correctable rejection, and OTP can be resent", async () => {
  brandStatus = "OK";
  brandIdentity = "UNVERIFIED";
  await database.db.query("update barn_sms_registrations set status = 'brand_pending', campaign_id = null, resubmit_count = 0 where stable_id = $1", [stableId]);
  const refreshed = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(refreshed.data.registration.status, "brand_rejected");
  brandIdentity = "VERIFIED";
  await database.db.query("update barn_sms_registrations set ein = '123456789', entity_type = 'SOLE_PROPRIETOR', status = 'otp_required' where stable_id = $1", [stableId]);
  const before = otpSends;
  const blockedResend = await call("/api/workspace/billing/sms/registration/otp/resend", { method: "POST", json: {} });
  assert.equal(blockedResend.status, 200, JSON.stringify(blockedResend.data));
  const resent = await call("/api/workspace/billing/sms/registration/otp/resend", { method: "POST", json: {} });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(otpSends, before + 2);
  await database.db.query("update barn_sms_registrations set entity_type = 'PRIVATE_PROFIT', status = 'campaign_pending' where stable_id = $1", [stableId]);
  const wrongState = await call("/api/workspace/billing/sms/registration/otp/resend", { method: "POST", json: {} });
  assert.equal(wrongState.status, 409);
});

test("a campaign create timeout recovers the same reference instead of opening another campaign", async () => {
  failCampaignCreate = true;
  recoverCampaign = false;
  await database.db.query("update barn_sms_registrations set campaign_id = null, status = 'brand_pending', campaign_reference_id = null where stable_id = $1", [stableId]);
  const failed = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(failed.status, 502);
  failCampaignCreate = false;
  recoverCampaign = true;
  const recovered = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
  const row = await database.db.query("select campaign_id from barn_sms_registrations where stable_id = $1", [stableId]);
  assert.equal(row.rows[0].campaign_id, "camp-recovered");
  recoverCampaign = false;
});

test("a failed campaign attach is retried on the next refresh", async () => {
  failAttach = true;
  campaignStatus = "MNO_PROVISIONED";
  await database.db.query("update barn_sms_registrations set campaign_id = 'camp-recovered', status = 'approved' where stable_id = $1", [stableId]);
  await database.db.query("update stable_sms_numbers set status = 'released' where stable_id = $1", [stableId]);
  const pending = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(pending.status, 200, JSON.stringify(pending.data));
  assert.equal(pending.data.registration.status, "number_pending");
  failAttach = false;
  const live = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(live.status, 200, JSON.stringify(live.data));
  assert.equal(live.data.registration.status, "live");
});

test("a failed monthly payment pauses texting, keeps one invoice, and does not flip live on refresh", async () => {
  await database.db.query("update billing_methods set provider_ref = 'tok_fail_later' where account_id = $1", [owner]);
  await database.db.query(
    "update barn_sms_registrations set status = 'live', billing_status = 'active', cancelled_at = null, next_bill_on = '2020-01-01', monthly_attempts = 0, monthly_last_attempt_at = null, last_monthly_invoice_id = null, monthly_period = null where stable_id = $1",
    [stableId],
  );
  await runBarnSmsBilling();
  await runBarnSmsBilling();
  const invoices = await database.db.query("select count(*)::int as n from billing_invoices where account_id = $1 and memo = 'Stayblz Texting monthly' and target ->> 'purpose' = 'sms_month_2020-01-01'", [owner]);
  assert.equal(invoices.rows[0].n, 1);
  const row = await database.db.query("select status, billing_status, next_bill_on from barn_sms_registrations where stable_id = $1", [stableId]);
  assert.equal(row.rows[0].billing_status, "past_due");
  assert.equal(row.rows[0].status, "past_due");
  assert.equal(new Date(row.rows[0].next_bill_on).toISOString().slice(0, 10), "2020-01-01");
  campaignStatus = "MNO_PROVISIONED";
  const refreshed = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(refreshed.data.registration.status, "past_due");
});

test("a bank setup payment stays processing until it settles, then registration continues", async () => {
  const barn = (await call("/api/workspaces", { json: { name: "Bank Barn" } })).data.stable.id;
  const headersStable = barn;
  async function barnCall(path, opts = {}) {
    const headers = { Authorization: "Bearer " + tokens[owner], "X-Stayblz-Stable": headersStable };
    if (opts.json !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(origin + path, { method: opts.method ?? (opts.json !== undefined ? "POST" : "GET"), headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined });
    return { status: res.status, data: await res.json().catch(() => null) };
  }
  await database.db.query("update billing_settings set bank_settle_minutes = 0");
  await database.db.query("update billing_methods set status = 'removed' where account_id = $1", [owner]);
  await database.db.query("insert into billing_methods (account_id,type,provider,provider_ref,last4,bank_name,status) values ($1,'bank','test','btok_ok','6789','Stayblz Test Bank','active')", [owner]);
  const texting = paidFeature("sms");
  await database.db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'sms', $3, $4, $5, $6)`,
    [barn, owner, texting.priceSummary, texting.priceCents, texting.billingUnit, texting.termsVersion],
  );
  const saved = await barnCall("/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, displayName: "Bank Barn" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const brandsBefore = brandCreates;
  const submitted = await barnCall("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  assert.equal(submitted.data.registration.status, "setup_processing");
  assert.equal(submitted.data.registration.setupPaid, false);
  assert.equal(brandCreates, brandsBefore);
  const invoices = await database.db.query("select count(*)::int as n, max(status) as status from billing_invoices where target ->> 'stableId' = $1 and memo = 'Stayblz Texting setup'", [barn]);
  assert.equal(invoices.rows[0].n, 1);
  assert.equal(invoices.rows[0].status, "open");
  const sweep = await runBillingSweep();
  const paid = await database.db.query("select status from billing_invoices where target ->> 'stableId' = $1 and memo = 'Stayblz Texting setup'", [barn]);
  assert.equal(paid.rows[0].status, "paid", JSON.stringify(sweep));
  await refreshPendingRegistrations();
  const after = await barnCall("/api/workspace/billing/sms/registration");
  assert.equal(after.data.registration.setupPaid, true, JSON.stringify(after.data));
  assert.notEqual(after.data.registration.status, "setup_processing");
  assert.equal(brandCreates, brandsBefore + 1);
});

async function useCard() {
  await database.db.query("update billing_methods set status = 'removed' where account_id = $1 and type = 'bank'", [owner]);
  await database.db.query("update billing_methods set status = 'active', provider_ref = 'tok_visa' where account_id = $1 and type = 'card'", [owner]);
}

async function freshBarn(name) {
  const created = await call("/api/workspaces", { json: { name } });
  assert.ok(created.data?.stable?.id, JSON.stringify(created.data));
  const id = created.data.stable.id;
  const texting = paidFeature("sms");
  await database.db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'sms', $3, $4, $5, $6)`,
    [id, owner, texting.priceSummary, texting.priceCents, texting.billingUnit, texting.termsVersion],
  );
  return id;
}

async function barnCall(stable, path, opts = {}) {
  const headers = { Authorization: "Bearer " + tokens[owner], "X-Stayblz-Stable": stable };
  if (opts.json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, { method: opts.method ?? (opts.json !== undefined ? "POST" : "GET"), headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
}

test("three consecutive monthly periods create three charges", async () => {
  await useCard();
  const barn = await freshBarn("Month Barn");
  await database.db.query(
    `insert into barn_sms_registrations (stable_id, account_id, status, campaign_id, billing_status, legal_name, display_name, setup_paid_at, monthly_started_at, next_bill_on, last_monthly_invoice_id, monthly_period)
     values ($1, $2, 'live', 'camp-month', 'active', 'Month Barn', 'Month Barn', now(), now(), '2026-10-01', null, null)`,
    [barn, owner],
  );
  const first = await database.db.query(
    `insert into billing_invoices (number, issuer, kind, account_id, bill_to, target, status, subtotal_cents, total_cents, due_on, issued_at, memo)
     values ('SBZ-SMS-prev', 'stayblz', 'purchase', $1, '{}', $2, 'paid', 900, 900, '2026-09-01', now(), 'Stayblz Texting monthly') returning id`,
    [owner, JSON.stringify({ stableId: barn, purpose: "sms_month_2026-09-01" })],
  );
  await database.db.query("update barn_sms_registrations set last_monthly_invoice_id = $2 where stable_id = $1", [barn, first.rows[0].id]);
  for (const day of ["2026-10-01", "2026-11-01", "2026-12-01"]) {
    await database.db.query("update barn_sms_registrations set next_bill_on = $2, billing_status = 'active', status = 'live', monthly_attempts = 0, monthly_period = null where stable_id = $1", [barn, day]);
    await runBarnSmsBilling();
  }
  const charges = await database.db.query("select count(*)::int as n from billing_invoices where target ->> 'stableId' = $1 and memo = 'Stayblz Texting monthly' and status = 'paid' and target ->> 'purpose' <> 'sms_month_2026-09-01'", [barn]);
  assert.equal(charges.rows[0].n, 3);
});

test("a failed ACH monthly payment becomes past_due and a refresh does not rewrite billing", async () => {
  await database.db.query("update billing_settings set bank_settle_minutes = 0");
  await database.db.query("update billing_methods set status = 'removed' where account_id = $1", [owner]);
  await database.db.query("insert into billing_methods (account_id,type,provider,provider_ref,last4,bank_name,status) values ($1,'bank','test','btok_insufficient','2227','Stayblz Test Bank','active')", [owner]);
  const barn = await freshBarn("Ach Barn");
  await database.db.query(
    `insert into barn_sms_registrations (stable_id, account_id, status, campaign_id, billing_status, legal_name, display_name, setup_paid_at, monthly_started_at, next_bill_on)
     values ($1, $2, 'live', 'camp-ach', 'active', 'Ach Barn', 'Ach Barn', now(), now(), '2020-01-01')`,
    [barn, owner],
  );
  await runBarnSmsBilling();
  const processing = await database.db.query("select billing_status, monthly_attempts, next_bill_on from barn_sms_registrations where stable_id = $1", [barn]);
  assert.equal(processing.rows[0].billing_status, "processing");
  const attempts = processing.rows[0].monthly_attempts;
  await barnCall(barn, "/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  const afterRefresh = await database.db.query("select monthly_attempts, next_bill_on from barn_sms_registrations where stable_id = $1", [barn]);
  assert.equal(afterRefresh.rows[0].monthly_attempts, attempts);
  await runBillingSweep();
  await runBarnSmsBilling();
  const failed = await database.db.query("select status, billing_status from barn_sms_registrations where stable_id = $1", [barn]);
  assert.equal(failed.rows[0].billing_status, "past_due");
  assert.equal(failed.rows[0].status, "past_due");
});

test("a failed ACH setup payment returns to a retryable state", async () => {
  await database.db.query("update billing_settings set bank_settle_minutes = 0");
  const barn = await freshBarn("Setup Fail Barn");
  const saved = await barnCall(barn, "/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, displayName: "Setup Fail Barn" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const submitted = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(submitted.data.registration.status, "setup_processing");
  await runBillingSweep();
  await refreshPendingRegistrations();
  const after = await barnCall(barn, "/api/workspace/billing/sms/registration");
  assert.equal(after.data.registration.setupPaid, false);
  assert.notEqual(after.data.registration.status, "setup_processing");
});

test("a paid past-due invoice restores texting after the retry cap", async () => {
  await useCard();
  const barn = await freshBarn("Cap Barn");
  const invoice = await database.db.query(
    `insert into billing_invoices (number, issuer, kind, account_id, bill_to, target, status, subtotal_cents, total_cents, due_on, issued_at, memo)
     values ('SBZ-SMS-cap', 'stayblz', 'purchase', $1, '{}', $2, 'paid', 900, 900, '2020-01-01', now(), 'Stayblz Texting monthly') returning id`,
    [owner, JSON.stringify({ stableId: barn, purpose: "sms_month_2020-01-01" })],
  );
  await database.db.query(
    `insert into barn_sms_registrations (stable_id, account_id, status, campaign_id, billing_status, legal_name, display_name, setup_paid_at, monthly_started_at, next_bill_on, last_monthly_invoice_id, monthly_period, monthly_attempts)
     values ($1, $2, 'past_due', 'camp-cap', 'past_due', 'Cap Barn', 'Cap Barn', now(), now(), '2020-01-01', $3, '2020-01-01', 4)`,
    [barn, owner, invoice.rows[0].id],
  );
  await runBarnSmsBilling();
  const row = await database.db.query("select status, billing_status from barn_sms_registrations where stable_id = $1", [barn]);
  assert.equal(row.rows[0].billing_status, "active");
  assert.equal(row.rows[0].status, "live");
  const retry = await barnCall(barn, "/api/workspace/billing/sms/registration/billing/retry", { method: "POST", json: {} });
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
});

test("refresh after cancel and re-save does not create a campaign before setup is paid", async () => {
  const barn = await freshBarn("Free Refresh Barn");
  await barnCall(barn, "/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, displayName: "Free Refresh Barn" } });
  await database.db.query(
    "update barn_sms_registrations set brand_id = 'brand-1', cancelled_at = null, setup_paid_at = null, status = 'draft' where stable_id = $1",
    [barn],
  );
  const before = campaignCreates;
  const refreshed = await barnCall(barn, "/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  assert.equal(campaignCreates, before);
});

test("a rejected campaign gets a new unique reference on resubmit", async () => {
  rejectCampaign = true;
  campaignStatus = "MNO_PENDING";
  const barn = await freshBarn("Reference Barn");
  await barnCall(barn, "/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, displayName: "Reference Barn" } });
  const submitted = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(submitted.data.registration.status, "campaign_rejected");
  const first = lastCampaignBody.referenceId;
  rejectCampaign = false;
  const again = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.notEqual(lastCampaignBody.referenceId, first);
});

test("campaign recovery uses the campaign list and revet uses PUT", async () => {
  failCampaignCreate = true;
  recoverCampaign = false;
  const barn = await freshBarn("Recover Barn");
  await barnCall(barn, "/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, displayName: "Recover Barn" } });
  const failed = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(failed.status, 502);
  failCampaignCreate = false;
  recoverCampaign = true;
  const recovered = await barnCall(barn, "/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
  assert.equal(calls.some((row) => row.method === "GET" && row.href.includes("/10dlc/campaign?brandId=")), true);
  assert.equal(calls.some((row) => row.href.includes("/10dlc/campaignBuilder/brand/") && !row.href.includes("/usecase/")), false);
  recoverCampaign = false;
  brandStatus = "OK";
  brandIdentity = "UNVERIFIED";
  await database.db.query("update barn_sms_registrations set status = 'brand_rejected', campaign_id = null, ein = '123456789', resubmit_count = 0 where stable_id = $1", [barn]);
  const resubmitted = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(resubmitted.status, 200, JSON.stringify(resubmitted.data));
  assert.equal(calls.some((row) => row.method === "PUT" && row.href.includes("/revet")), true);
  assert.equal(calls.some((row) => row.method === "POST" && row.href.includes("/revet")), false);
  brandIdentity = "VERIFIED";
});

test("a sole proprietor stays in otp_required while unverified", async () => {
  brandStatus = "OK";
  brandIdentity = "UNVERIFIED";
  const barn = await freshBarn("Sole Barn");
  await barnCall(barn, "/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, entityType: "SOLE_PROPRIETOR", displayName: "Sole Barn", ein: "" } });
  await database.db.query("update barn_sms_registrations set brand_id = 'brand-1', setup_paid_at = now(), status = 'otp_required', entity_type = 'SOLE_PROPRIETOR' where stable_id = $1", [barn]);
  const refreshed = await barnCall(barn, "/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(refreshed.data.registration.status, "otp_required");
  brandIdentity = "VERIFIED";
});

test("restart consent is revoked on cancel, and a changed EIN creates a new brand", async () => {
  await useCard();
  const barn = stableId;
  await barnCall(barn, "/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, displayName: "Restart Barn" } });
  campaignStatus = "MNO_PENDING";
  const submitted = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  const cancelled = await barnCall(barn, "/api/workspace/billing/sms/registration/cancel", { method: "POST", json: {} });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  const open = await database.db.query("select count(*)::int as n from paid_feature_consents where stable_id = $1 and feature_key = 'sms' and revoked_at is null", [barn]);
  assert.equal(open.rows[0].n, 0);
  const texting = paidFeature("sms");
  await database.db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'sms', $3, $4, $5, $6)`,
    [barn, owner, texting.priceSummary, texting.priceCents, texting.billingUnit, texting.termsVersion],
  );
  const brandsBefore = brandCreates;
  await barnCall(barn, "/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, displayName: "Restart Barn", ein: "987654321" } });
  const restarted = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(restarted.status, 200, JSON.stringify(restarted.data));
  assert.equal(brandCreates, brandsBefore + 1);
});

test("failed provision retries back off instead of running every refresh", async () => {
  const barn = stableId;
  await database.db.query(
    "update barn_sms_registrations set status = 'number_failed', campaign_id = 'camp-back', setup_paid_at = now(), brand_id = 'brand-1', cancelled_at = null, provision_attempts = 1, provision_last_attempt_at = now() where stable_id = $1",
    [barn],
  );
  const before = await database.db.query("select provision_attempts from barn_sms_registrations where stable_id = $1", [barn]);
  await refreshPendingRegistrations();
  const after = await database.db.query("select provision_attempts, status from barn_sms_registrations where stable_id = $1", [barn]);
  assert.equal(after.rows[0].provision_attempts, before.rows[0].provision_attempts);
  assert.equal(after.rows[0].status, "number_failed");
});

test("public opt-in refuses STOP, draft barns, and stores the barn name", async () => {
  const barn = stableId;
  await database.db.query("update barn_sms_registrations set status = 'draft', setup_paid_at = null, brand_id = null, campaign_id = null, cancelled_at = null, display_name = 'Opt Barn' where stable_id = $1", [barn]);
  const draft = await publicCall(`/api/public/barn-texting/barn/${barn}`);
  assert.equal(draft.status, 404);
  await database.db.query("update barn_sms_registrations set setup_paid_at = now(), brand_id = 'brand-1', status = 'campaign_pending' where stable_id = $1", [barn]);
  const page = await publicCall(`/api/public/barn-texting/barn/${barn}`);
  assert.equal(page.data.consentText, barnSmsConsentText("Opt Barn"));
  await database.db.query("insert into sms_opt_outs (stable_id, phone_e164, opted_out) values ($1, '+15055550111', true)", [barn]);
  const stopped = await publicCall(`/api/public/barn-texting/barn/${barn}`, { method: "POST", json: { phone: "5055550111", consentAccepted: true } });
  assert.equal(stopped.status, 409);
  const still = await database.db.query("select opted_out from sms_opt_outs where stable_id = $1 and phone_e164 = '+15055550111'", [barn]);
  assert.equal(still.rows[0].opted_out, true);
});

async function releaseNumbers() {
  await database.db.query("update stable_sms_numbers set status = 'released' where status <> 'released'");
}

async function goLive(barn, name) {
  await releaseNumbers();
  campaignStatus = "MNO_PROVISIONED";
  rejectCampaign = false;
  brandStatus = "OK";
  brandIdentity = "VERIFIED";
  const saved = await barnCall(barn, "/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, displayName: name, legalName: name + " LLC" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const submitted = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  if (submitted.data.registration.status === "setup_processing") {
    await runBillingSweep();
    const refreshed = await barnCall(barn, "/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
    return refreshed.data.registration;
  }
  return submitted.data.registration;
}

test("an ACH monthly payment that is still processing stays live after refresh", async () => {
  await database.db.query("update billing_settings set bank_settle_minutes = 0");
  await database.db.query("update billing_methods set status = 'removed' where account_id = $1", [owner]);
  await database.db.query("insert into billing_methods (account_id,type,provider,provider_ref,last4,bank_name,status) values ($1,'bank','test','btok_ok','6789','Stayblz Test Bank','active')", [owner]);
  const barn = (await database.db.query("select id from member_stables where name = 'Ach Barn'")).rows[0].id;
  await database.db.query("delete from barn_sms_registrations where stable_id = $1", [barn]);
  await database.db.query("update billing_settings set bank_settle_minutes = 0");
  await releaseNumbers();
  campaignStatus = "MNO_PROVISIONED";
  const saved = await barnCall(barn, "/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, displayName: "Bank Live Barn", legalName: "Bank Live Barn LLC" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const submitted = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(submitted.data.registration.status, "setup_processing");
  await runBillingSweep();
  await database.db.query("update billing_settings set bank_settle_minutes = 180");
  const started = await barnCall(barn, "/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(started.data.registration.status, "live");
  const processing = await database.db.query("select status, billing_status from barn_sms_registrations where stable_id = $1", [barn]);
  assert.equal(processing.rows[0].billing_status, "processing");
  assert.equal(processing.rows[0].status, "live");
  const refreshed = await barnCall(barn, "/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  assert.equal(refreshed.data.registration.status, "live");
  assert.equal(await registrationAllowsSending(barn), true);
});

test("a failed monthly payment is retried the next day on the same invoice", async () => {
  await useCard();
  const barn = "Month Barn";
  const found = await database.db.query("select id from member_stables where name = 'Month Barn'");
  const id = found.rows[0].id;
  await database.db.query("update barn_sms_registrations set next_bill_on = '2099-01-01' where stable_id <> $1 and billing_status in ('active','past_due','processing')", [id]);
  const live = await goLive(id, "Month Barn");
  assert.equal(live.status, "live", JSON.stringify(live));
  await database.db.query("update billing_settings set bank_settle_minutes = 0");
  await database.db.query("update billing_methods set status = 'removed' where account_id = $1", [owner]);
  await database.db.query("insert into billing_methods (account_id,type,provider,provider_ref,last4,bank_name,status) values ($1,'bank','test','btok_insufficient','2227','Stayblz Test Bank','active')", [owner]);
  await database.db.query("update barn_sms_registrations set next_bill_on = '2026-12-30', monthly_period = '2026-12-30', last_monthly_invoice_id = null where stable_id = $1", [id]);
  await runBarnSmsBilling();
  await runBillingSweep();
  await runBarnSmsBilling();
  const failed = await database.db.query("select status, billing_status, last_monthly_invoice_id from barn_sms_registrations where stable_id = $1", [id]);
  assert.equal(failed.rows[0].billing_status, "past_due");
  await database.db.query("update barn_sms_registrations set monthly_last_attempt_at = now() - interval '1 day' where stable_id = $1", [id]);
  await runBarnSmsBilling();
  const keys = await database.db.query("select idempotency_key from billing_payments where invoice_id = $1 order by created_at", [failed.rows[0].last_monthly_invoice_id]);
  assert.equal(keys.rows.length, 2);
  assert.notEqual(keys.rows[0].idempotency_key, keys.rows[1].idempotency_key);
  const invoices = await database.db.query("select count(*)::int as n from billing_invoices where id = $1 or (target ->> 'stableId' = $2 and memo = 'Stayblz Texting monthly' and status = 'open')", [failed.rows[0].last_monthly_invoice_id, id]);
  assert.equal(invoices.rows[0].n, 1);
  void barn;
});

test("a manual billing retry uses a new payment key", async () => {
  await useCard();
  const found = await database.db.query("select id from member_stables where name = 'Cap Barn'");
  const id = found.rows[0].id;
  await database.db.query("delete from barn_sms_registrations where stable_id = $1", [id]);
  const live = await goLive(id, "Cap Barn");
  assert.equal(live.status, "live", JSON.stringify(live));
  await database.db.query("update billing_settings set bank_settle_minutes = 0");
  await database.db.query("update billing_methods set status = 'removed' where account_id = $1", [owner]);
  await database.db.query("insert into billing_methods (account_id,type,provider,provider_ref,last4,bank_name,status) values ($1,'bank','test','btok_insufficient','2227','Stayblz Test Bank','active')", [owner]);
  await database.db.query("update barn_sms_registrations set next_bill_on = '2026-12-30', monthly_period = '2026-12-30', last_monthly_invoice_id = null where stable_id = $1", [id]);
  await runBarnSmsBilling();
  await runBillingSweep();
  await runBarnSmsBilling();
  const before = await database.db.query("select last_monthly_invoice_id, monthly_key_attempt from barn_sms_registrations where stable_id = $1", [id]);
  const retried = await barnCall(id, "/api/workspace/billing/sms/registration/billing/retry", { method: "POST", json: {} });
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  const keys = await database.db.query("select idempotency_key from billing_payments where invoice_id = $1 order by created_at", [before.rows[0].last_monthly_invoice_id]);
  assert.ok(keys.rows.length >= 2);
  assert.notEqual(keys.rows[0].idempotency_key, keys.rows[keys.rows.length - 1].idempotency_key);
});

test("a barn with no payment method does not stop billing for the next barn", async () => {
  await useCard();
  const first = (await database.db.query("select id from member_stables where name = 'Reference Barn'")).rows[0].id;
  const second = (await database.db.query("select id from member_stables where name = 'Sole Barn'")).rows[0].id;
  assert.equal((await goLive(first, "Reference Barn")).status, "live");
  assert.equal((await goLive(second, "Sole Barn")).status, "live");
  await database.db.query("update billing_methods set status = 'removed' where account_id = $1", [owner]);
  const due = await database.db.query("update barn_sms_registrations set next_bill_on = '2026-12-30', monthly_period = '2026-12-30', last_monthly_invoice_id = null, billing_status = 'active', status = 'live' where stable_id = $1 or stable_id = $2 returning stable_id, next_bill_on", [first, second]);
  assert.equal(due.rows.length, 2, JSON.stringify(due.rows));
  await runBarnSmsBilling();
  const rows = await database.db.query("select stable_id, billing_status, last_monthly_invoice_id from barn_sms_registrations where stable_id = $1 or stable_id = $2", [first, second]);
  assert.equal(rows.rows.length, 2);
  for (const row of rows.rows) {
    assert.equal(row.billing_status, "past_due");
    assert.ok(row.last_monthly_invoice_id);
  }
  await database.db.query("update barn_sms_registrations set monthly_last_attempt_at = now() - interval '1 day' where stable_id = $1 or stable_id = $2", [first, second]);
  await runBarnSmsBilling();
  for (const row of rows.rows) {
    const invoices = await database.db.query("select count(*)::int as n from billing_invoices where target ->> 'stableId' = $1 and memo = 'Stayblz Texting monthly' and status = 'open'", [row.stable_id]);
    assert.equal(invoices.rows[0].n, 1);
  }
});

test("revet runs only while the brand is still unverified", async () => {
  await useCard();
  await releaseNumbers();
  const barn = (await database.db.query("select id from member_stables where name = 'Recover Barn'")).rows[0].id;
  brandStatus = "OK";
  brandIdentity = "UNVERIFIED";
  revetFails = false;
  await database.db.query("update barn_sms_registrations set status = 'brand_rejected', campaign_id = null, ein = '123456789', resubmit_count = 0, setup_paid_at = coalesce(setup_paid_at, now()) where stable_id = $1", [barn]);
  const before = calls.length;
  brandIdentity = "VERIFIED";
  const verified = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  assert.equal(calls.slice(before).some((row) => row.href.includes("/revet")), false);

  brandIdentity = "UNVERIFIED";
  brandStatus = "REGISTRATION_FAILED";
  revetFails = true;
  await database.db.query("update barn_sms_registrations set status = 'brand_rejected', campaign_id = null, ein = '123456789', resubmit_count = 0 where stable_id = $1", [barn]);
  const brandsBefore = brandCreates;
  const replaced = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.data));
  assert.equal(brandCreates, brandsBefore + 1);

  brandIdentity = "UNVERIFIED";
  brandStatus = "OK";
  revetFails = true;
  await database.db.query("update barn_sms_registrations set status = 'brand_rejected', campaign_id = null, ein = '123456789', resubmit_count = 0 where stable_id = $1", [barn]);
  const refused = await barnCall(barn, "/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(refused.status, 502);
  assert.match(String(refused.data.error || refused.data.message || ""), /refused another brand review/);
  revetFails = false;
  brandStatus = "OK";
  brandIdentity = "VERIFIED";
});


