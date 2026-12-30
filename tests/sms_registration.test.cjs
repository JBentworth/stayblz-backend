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
const { runBarnSmsBilling, refreshPendingRegistrations } = require("../dist/lib/barnSmsRegistration");
const { runBillingSweep } = require("../dist/lib/billing/schedule");
const { BARN_SMS_CONSENT_TEXT } = require("../dist/lib/barnSmsConsent");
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

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [owner, "owner@register.test"]);
  tokens[owner] = auth.createSession({ id: owner, username: "owner@register.test", displayName: "Owner", role: "member", email: "owner@register.test" });
  sms.useSmsFetch(async (url, init) => {
    const href = String(url);
    calls.push({ href, method: init?.method ?? "GET", body: init?.body ? String(init.body) : "" });
    if (href.endsWith("/10dlc/brand") && (init?.method ?? "GET") === "POST") {
      brandCreates += 1;
      return { ok: true, json: async () => ({ brandId: "brand-1", identityStatus: "VERIFIED", status: "OK" }) };
    }
    if (href.includes("/smsOtp") && (init?.method ?? "GET") === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (!String(body.pinSms ?? "").includes("@OTP_PIN@") || !body.successSms) return { ok: false, status: 422, json: async () => ({ errors: [{ detail: "pinSms and successSms are required" }] }) };
      otpSends += 1;
      return { ok: true, json: async () => ({ brandId: "brand-1", referenceId: "OTP1" }) };
    }
    if (href.includes("/revet")) return { ok: true, json: async () => ({ brandId: "brand-1" }) };
    if (href.includes("/10dlc/brand/") && (init?.method ?? "GET") === "PUT") return { ok: true, json: async () => ({ brandId: "brand-1", identityStatus: "VERIFIED", status: "OK" }) };
    if (href.includes("/10dlc/brand/")) return { ok: true, json: async () => ({ brandId: "brand-1", identityStatus: brandIdentity, status: brandStatus }) };
    if (href.includes("/usecase/")) return { ok: true, json: async () => ({ usecase: "LOW_VOLUME", minSubUsecases: 1, maxSubUsecases: 5 }) };
    if (href.includes("/10dlc/campaignBuilder/brand/") && (init?.method ?? "GET") === "GET") {
      return { ok: true, json: async () => ({ records: recoverCampaign ? [{ campaignId: "camp-recovered", referenceId: `stayblz-${stableId}` }] : [] }) };
    }
    if (href.includes("/10dlc/campaignBuilder")) {
      if (failCampaignCreate) return { ok: false, status: 504, json: async () => ({ errors: [{ detail: "timeout" }] }) };
      const body = JSON.parse(String(init?.body ?? "{}"));
      lastCampaignBody = body;
      const required = ["brandId", "description", "usecase", "messageFlow", "sample1", "sample2", "helpKeywords", "helpMessage", "optinKeywords", "optinMessage", "optoutKeywords", "optoutMessage", "privacyPolicyLink", "termsAndConditionsLink", "embeddedLinkSample"];
      const missing = required.filter((key) => !body[key]);
      if (missing.length || !Array.isArray(body.subUsecases) || body.subUsecases.length < 1) {
        return { ok: false, status: 422, json: async () => ({ errors: [{ detail: `missing ${missing.join(",") || "subUsecases"}` }] }) };
      }
      campaignCreates += 1;
      return { ok: true, json: async () => ({ campaignId: `camp-barn-${campaignCreates}` }) };
    }
    if (href.includes("/10dlc/campaign/") && (init?.method ?? "GET") === "DELETE") return { ok: true, status: 200, json: async () => ({ message: "deactivated" }) };
    if (href.includes("/phone_numbers/") && (init?.method ?? "GET") === "DELETE") return { ok: true, json: async () => ({ data: { id: "pn_real" } }) };
    if (href.includes("/10dlc/campaign/")) {
      const notes = [{ description: "Your SMS opt-in could not be verified because the point of opt-in is behind an account login." }];
      if (rejectCampaign) return { ok: true, json: async () => ({ campaignStatus: "TCR_FAILED", status: "ACTIVE", failureReasons: [{ description: "Sample messages need STOP wording." }] }) };
      return { ok: true, json: async () => ({ campaignStatus, status: "ACTIVE", failureReasons: notes }) };
    }
    if (href.includes("/phone_numbers") && !href.includes("available")) {
      if (href.includes("filter")) return { ok: true, json: async () => ({ data: [{ id: "pn_real", phone_number: "+15055550666" }] }) };
      return { ok: true, json: async () => ({ data: [{ id: "pn_alert", phone_number: "+16072289032", messaging_profile_id: "profile-test" }] }) };
    }
    if (href.includes("/available_phone_numbers")) return { ok: true, json: async () => ({ data: [{ phone_number: "+15055550666" }] }) };
    if (href.includes("/number_orders")) return { ok: true, json: async () => ({ data: { id: "ord_r", phone_numbers: [{ id: "order_phone", phone_number: "+15055550666" }] } }) };
    if (href.includes("/10dlc/phone_number_campaigns") && (init?.method ?? "GET") === "POST") {
      if (failAttach) return { ok: false, status: 502, json: async () => ({ errors: [{ detail: "attach failed" }] }) };
      return { ok: true, json: async () => ({ assignmentStatus: "ASSIGNED" }) };
    }
    if (href.includes("/10dlc/phone_number_campaigns") && (init?.method ?? "GET") === "DELETE") return { ok: true, status: 404, json: async () => ({}) };
    if (href.includes("/10dlc/phone_number_campaigns")) return { ok: true, json: async () => ({ assignmentStatus: failAttach ? "FAILED" : "ASSIGNED", tmobileNumberMappingStatus: "ADDED", attNumberMappingStatus: "ADDED" }) };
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
  assert.match(lastCampaignBody.messageFlow, new RegExp(BARN_SMS_CONSENT_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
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
  assert.equal(optIn.data.consentText, BARN_SMS_CONSENT_TEXT);
  const agreed = await publicCall(`/api/public/barn-texting/barn/${stableId}`, { method: "POST", json: { phone: "5055550100", consentAccepted: true } });
  assert.equal(agreed.status, 201, JSON.stringify(agreed.data));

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
  const noConsent = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(noConsent.status, 409);
  assert.equal(noConsent.data.code, "consent_required");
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
  const resent = await call("/api/workspace/billing/sms/registration/otp/resend", { method: "POST", json: {} });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(otpSends, before + 1);
  await database.db.query("update barn_sms_registrations set entity_type = 'PRIVATE_PROFIT', status = 'campaign_pending' where stable_id = $1", [stableId]);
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
