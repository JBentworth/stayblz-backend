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
const { runBarnSmsBilling } = require("../dist/lib/barnSmsRegistration");

const owner = "84444444-4444-4444-8444-444444444444";
const tokens = {};
let database, server, origin, stableId;
const calls = [];
let campaignStatus = "MNO_PENDING";
let rejectCampaign = false;
let brandCreates = 0;
let campaignCreates = 0;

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
      return { ok: true, json: async () => ({ brandId: "brand-1", referenceId: "OTP1" }) };
    }
    if (href.includes("/10dlc/brand/") && (init?.method ?? "GET") === "PUT") return { ok: true, json: async () => ({ brandId: "brand-1", identityStatus: "VERIFIED", status: "OK" }) };
    if (href.includes("/10dlc/brand/")) return { ok: true, json: async () => ({ brandId: "brand-1", identityStatus: "VERIFIED", status: "OK" }) };
    if (href.includes("/usecase/")) return { ok: true, json: async () => ({ usecase: "LOW_VOLUME", minSubUsecases: 1, maxSubUsecases: 5 }) };
    if (href.includes("/10dlc/campaignBuilder")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const required = ["brandId", "description", "usecase", "messageFlow", "sample1", "sample2", "helpKeywords", "helpMessage", "optinKeywords", "optinMessage", "optoutKeywords", "optoutMessage", "privacyPolicyLink", "termsAndConditionsLink", "embeddedLinkSample"];
      const missing = required.filter((key) => !body[key]);
      if (missing.length || !Array.isArray(body.subUsecases) || body.subUsecases.length < 1) {
        return { ok: false, status: 422, json: async () => ({ errors: [{ detail: `missing ${missing.join(",") || "subUsecases"}` }] }) };
      }
      campaignCreates += 1;
      return { ok: true, json: async () => ({ campaignId: `camp-barn-${campaignCreates}` }) };
    }
    if (href.includes("/10dlc/campaign/") && (init?.method ?? "GET") === "DELETE") return { ok: true, json: async () => ({ message: "deactivated" }) };
    if (href.includes("/phone_numbers/") && (init?.method ?? "GET") === "DELETE") return { ok: true, json: async () => ({ data: { id: "pn_r" } }) };
    if (href.includes("/10dlc/campaign/")) {
      const notes = [{ description: "Your SMS opt-in could not be verified because the point of opt-in is behind an account login." }];
      if (rejectCampaign) return { ok: true, json: async () => ({ campaignStatus: "TCR_FAILED", status: "ACTIVE", failureReasons: [{ description: "Sample messages need STOP wording." }] }) };
      return { ok: true, json: async () => ({ campaignStatus, status: "ACTIVE", failureReasons: notes }) };
    }
    if (href.includes("/phone_numbers") && !href.includes("available")) {
      return { ok: true, json: async () => ({ data: [{ id: "pn_alert", phone_number: "+16072289032", messaging_profile_id: "profile-test" }] }) };
    }
    if (href.includes("/available_phone_numbers")) return { ok: true, json: async () => ({ data: [{ phone_number: "+15055550666" }] }) };
    if (href.includes("/number_orders")) return { ok: true, json: async () => ({ data: { id: "ord_r", phone_numbers: [{ id: "pn_r", phone_number: "+15055550666" }] } }) };
    if (href.includes("/10dlc/phone_number_campaigns")) return { ok: true, json: async () => ({ assignmentStatus: "ASSIGNED", tmobileNumberMappingStatus: "ADDED", attNumberMappingStatus: "ADDED" }) };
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

const details = {
  entityType: "PRIVATE_PROFIT",
  legalName: "Register Barn LLC",
  displayName: "Register Barn",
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
  website: "https://example.test",
};

test("registration charges setup once, hides the EIN, waits for approval, then goes live", async () => {
  const oldConsent = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(oldConsent.status, 409);

  const saved = await call("/api/workspace/billing/sms/registration", { method: "PUT", json: details });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.registration.einLast4, "6789");
  assert.equal(JSON.stringify(saved.data).includes("123456789"), false);

  const submitted = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  assert.equal(submitted.data.registration.setupPaid, true);
  assert.equal(submitted.data.registration.status, "campaign_pending");
  assert.equal(submitted.data.registration.reviewNotes.includes("login"), true);
  assert.equal(submitted.data.registration.rejectionReason, null);
  assert.equal(brandCreates, 1);
  assert.equal(campaignCreates, 1);
  assert.equal(calls.some((row) => row.body.includes("123456789")), true);
  const stored = await database.db.query("select ein, ein_last4 from barn_sms_registrations where stable_id = $1", [stableId]);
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

  campaignStatus = "MNO_PROVISIONED";
  const live = await call("/api/workspace/billing/sms/registration/refresh", { method: "POST", json: {} });
  assert.equal(live.status, 200, JSON.stringify(live.data));
  assert.equal(live.data.registration.status, "live");
  const number = await call("/api/workspace/billing/sms/number");
  assert.equal(number.data.from, "+15055550666");
  assert.notEqual(number.data.from, "+16072289032");
  const monthly = await database.db.query("select count(*)::int as n from billing_invoices where account_id = $1 and memo = 'Stayblz Texting monthly' and status = 'paid'", [owner]);
  assert.equal(monthly.rows[0].n, 1);

  const cancelled = await call("/api/workspace/billing/sms/registration/cancel", { method: "POST", json: {} });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  assert.equal(cancelled.data.registration.status, "cancelled");
  const released = await database.db.query("select status from stable_sms_numbers where stable_id = $1", [stableId]);
  assert.equal(released.rows[0].status, "released");
  assert.equal(calls.some((row) => row.method === "DELETE" && row.href.includes("/phone_numbers/")), true);

  const restarted = await call("/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, ein: "123456789" } });
  assert.equal(restarted.status, 200, JSON.stringify(restarted.data));
  assert.equal(restarted.data.registration.status, "draft");
});

test("a rejected campaign shows the reason and can be submitted again without a second setup charge", async () => {
  rejectCampaign = true;
  campaignStatus = "MNO_PENDING";
  await database.db.query("update barn_sms_registrations set cancelled_at = null, campaign_id = null, brand_id = null, status = 'draft', setup_paid_at = setup_paid_at where stable_id = $1", [stableId]);
  const saved = await call("/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, ein: "123456789" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const submitted = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  assert.equal(submitted.data.registration.status, "campaign_rejected");
  assert.match(submitted.data.registration.rejectionReason, /STOP/);
  rejectCampaign = false;
  const fixed = await call("/api/workspace/billing/sms/registration", { method: "PUT", json: { ...details, ein: "123456789", displayName: "Register Barn Fixed" } });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.data));
  const resubmitted = await call("/api/workspace/billing/sms/registration/submit", { method: "POST", json: {} });
  assert.equal(resubmitted.status, 200, JSON.stringify(resubmitted.data));
  assert.equal(resubmitted.data.registration.status, "campaign_pending");
  assert.equal(campaignCreates, 3);
  const setupCharges = await database.db.query("select count(*)::int as n from billing_invoices where account_id = $1 and memo = 'Stayblz Texting setup'", [owner]);
  assert.equal(setupCharges.rows[0].n, 1);
});

test("a failed monthly payment pauses texting", async () => {
  await database.db.query("update billing_methods set provider_ref = 'tok_fail_later' where account_id = $1", [owner]);
  await database.db.query(
    "update barn_sms_registrations set status = 'live', billing_status = 'active', cancelled_at = null, next_bill_on = '2020-01-01' where stable_id = $1",
    [stableId],
  );
  await runBarnSmsBilling();
  const row = await database.db.query("select status, billing_status from barn_sms_registrations where stable_id = $1", [stableId]);
  assert.equal(row.rows[0].billing_status, "past_due");
  assert.equal(row.rows[0].status, "past_due");
});
