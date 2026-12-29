const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_SMS = "on";
process.env.FEATURE_SMS_SELF_SERVE_NUMBERS = "on";
process.env.TELNYX_API_KEY = "test-key";
process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
process.env.TELNYX_10DLC_CAMPAIGN_ID = "campaign-test";
process.env.SMS_PRICE_CENTS_PER_SEGMENT = "5";
process.env.SMS_NUMBER_MONTHLY_CENTS = "500";
const pair = generateKeyPairSync("ed25519");
const der = pair.publicKey.export({ format: "der", type: "spki" });
process.env.TELNYX_PUBLIC_KEY = Buffer.from(der).subarray(Buffer.from(der).length - 32).toString("base64");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const sms = require("../dist/lib/sms");
const { paidFeature } = require("../dist/lib/paidFeatures");
const features = require("../dist/lib/features");

const owner = "81111111-1111-4111-8111-111111111111";
const manager = "82222222-2222-4222-8222-222222222222";
const tokens = {};
let database, server, origin, stableA;
let orders = 0;
let searches = 0;
let campaigns = 0;
let releases = 0;
let lastSearch = "";

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  for (const [id, name] of [[owner, "Olive"], [manager, "Morgan"]]) {
    const email = name.toLowerCase() + "@selfserve.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  sms.useSmsFetch(async (url, init) => {
    const href = String(url);
    const method = String(init?.method ?? "GET").toUpperCase();
    if (href.includes("/available_phone_numbers")) {
      searches++;
      lastSearch = href;
      const area = new URL(href).searchParams.get("filter[national_destination_code]");
      if (area === "999") return { ok: true, json: async () => ({ data: [] }) };
      return { ok: true, json: async () => ({ data: [{ phone_number: "+15055550177" }] }) };
    }
    if (href.endsWith("/number_orders") && method === "POST") {
      orders++;
      return { ok: true, json: async () => ({ data: { id: "order_1", phone_numbers: [{ phone_number: "+15055550177", id: "num_1" }] } }) };
    }
    if (href.includes("/messaging") && method === "PATCH") {
      return { ok: true, json: async () => ({ data: { messaging_profile_id: "profile-test" } }) };
    }
    if (href.includes("/10dlc/phone_number_campaigns") && method === "POST") {
      campaigns++;
      return { ok: true, json: async () => ({ data: {} }) };
    }
    if (href.includes("/phone_numbers/") && method === "DELETE") {
      releases++;
      return { ok: true, json: async () => ({ data: { status: "deleted" } }) };
    }
    if (href.includes("/v2/messages")) {
      return { ok: true, json: async () => ({ data: { id: "msg_1" } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  stableA = (await call("/api/workspaces", { as: owner, json: { name: "Self Serve Barn" } })).data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Morgan Manager','manager')", [stableA, manager]);
});

after(async () => {
  sms.useSmsFetch(null);
  delete process.env.FEATURE_SMS;
  delete process.env.FEATURE_SMS_SELF_SERVE_NUMBERS;
  delete process.env.TELNYX_10DLC_CAMPAIGN_ID;
  Object.values(tokens).forEach((token) => auth.destroySession(token));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, stable } = {}) {
  const head = { ...(as ? { Authorization: "Bearer " + tokens[as] } : {}), ...(stable ? { "X-Stayblz-Stable": stable } : {}) };
  if (json !== undefined) head["Content-Type"] = "application/json";
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined ? "POST" : "GET"),
    headers: head,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("self-serve stays off unless the flag is exactly on, and features reports the switch", async () => {
  assert.equal(features.smsSelfServeNumbersOn(), true);
  process.env.FEATURE_SMS_SELF_SERVE_NUMBERS = "ON";
  assert.equal(features.smsSelfServeNumbersOn(), false);
  process.env.FEATURE_SMS_SELF_SERVE_NUMBERS = "on";
  assert.equal(features.featureFlags().smsSelfServeNumbers, true);
});

test("status reports what is missing, and a manager cannot order or release", async () => {
  const status = await call("/api/workspace/billing/sms/number/status", { as: owner, stable: stableA });
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.hasNumber, false);
  assert.equal(status.data.monthlyFeeCents, 500);
  assert.equal(status.data.priceCentsPerSegment, 5);
  assert.deepEqual(status.data.missing, ["payment_method", "consent"]);
  const managerStatus = await call("/api/workspace/billing/sms/number/status", { as: manager, stable: stableA });
  assert.equal(managerStatus.status, 200, JSON.stringify(managerStatus.data));
  const managerOrder = await call("/api/workspace/billing/sms/number", {
    as: manager,
    stable: stableA,
    method: "POST",
    json: { accepted: true, termsVersion: paidFeature("sms").termsVersion },
  });
  assert.equal(managerOrder.status, 403);
  assert.equal(managerOrder.data.code, "owner_only");
  const noCard = await call("/api/workspace/billing/sms/number", {
    as: owner,
    stable: stableA,
    method: "POST",
    json: { accepted: true, termsVersion: paidFeature("sms").termsVersion },
  });
  assert.equal(noCard.status, 402);
  assert.equal(noCard.data.code, "PAYMENT_METHOD_REQUIRED");
  assert.match(noCard.data.error, /card or bank account/i);
});

test("the owner orders one number, a second click reuses it, and release stops the fee", async () => {
  const db = database.db;
  await db.query(
    "insert into billing_methods (account_id,type,provider,provider_ref,last4,exp_month,exp_year,status) values ($1,'card','test','pm_self','4242',12,2030,'active')",
    [owner],
  );
  const noConsent = await call("/api/workspace/billing/sms/number", { as: owner, stable: stableA, method: "POST", json: { areaCode: "505" } });
  assert.equal(noConsent.status, 402);
  assert.equal(noConsent.data.code, "FEATURE_CONSENT_REQUIRED");
  const first = await call("/api/workspace/billing/sms/number", {
    as: owner,
    stable: stableA,
    method: "POST",
    json: { areaCode: "505", accepted: true, termsVersion: paidFeature("sms").termsVersion },
  });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.from, "+15055550177");
  assert.equal(first.data.alreadyAssigned, false);
  assert.equal(first.data.monthlyFeeCents, 500);
  assert.equal(orders, 1);
  assert.equal(campaigns, 1);
  assert.match(lastSearch, /national_destination_code/);
  const again = await call("/api/workspace/billing/sms/number", {
    as: owner,
    stable: stableA,
    method: "POST",
    json: { areaCode: "505", accepted: true, termsVersion: paidFeature("sms").termsVersion },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.from, "+15055550177");
  assert.equal(again.data.alreadyAssigned, true);
  assert.equal(orders, 1);
  const raced = await Promise.all([
    call("/api/workspace/billing/sms/number", { as: owner, stable: stableA, method: "POST", json: {} }),
    call("/api/workspace/billing/sms/number", { as: owner, stable: stableA, method: "POST", json: {} }),
  ]);
  assert.equal(raced.every((row) => row.data.from === "+15055550177"), true);
  assert.equal(orders, 1);
  const status = await call("/api/workspace/billing/sms/number/status", { as: manager, stable: stableA });
  assert.equal(status.data.hasNumber, true);
  assert.equal(status.data.from, "+15055550177");
  assert.deepEqual(status.data.missing, []);
  const fees = await db.query("select billed_cents, status from sms_number_monthly_charges where stable_id=$1", [stableA]);
  assert.equal(fees.rows.length, 1);
  assert.equal(fees.rows[0].billed_cents, 500);
  assert.equal(fees.rows[0].status, "recorded");
  const staffStill = await call("/api/workspace/billing/sms/number", { as: owner, stable: stableA, method: "PUT", json: { from: "+15055550188" } });
  assert.equal(staffStill.status, 403);
  assert.equal(staffStill.data.code, "staff_assigns_numbers");
  const released = await call("/api/workspace/billing/sms/number", { as: owner, stable: stableA, method: "DELETE" });
  assert.equal(released.status, 200, JSON.stringify(released.data));
  assert.equal(released.data.released, true);
  assert.equal(releases, 1);
  const after = await call("/api/workspace/billing/sms/number/status", { as: owner, stable: stableA });
  assert.equal(after.data.hasNumber, false);
  const stopped = await db.query("select status from sms_number_monthly_charges where stable_id=$1", [stableA]);
  assert.equal(stopped.rows[0].status, "stopped");
  const usage = await call("/api/workspace/billing/sms/usage", { as: owner, stable: stableA });
  assert.equal(usage.data.from, null);
});

test("an empty area-code search falls back, and a failed order is a plain error", async () => {
  const fallback = await call("/api/workspace/billing/sms/number", {
    as: owner,
    stable: stableA,
    method: "POST",
    json: { areaCode: "999", accepted: true, termsVersion: paidFeature("sms").termsVersion },
  });
  assert.equal(fallback.status, 201, JSON.stringify(fallback.data));
  assert.equal(fallback.data.from, "+15055550177");
  assert.ok(searches >= 2);
  await call("/api/workspace/billing/sms/number", { as: owner, stable: stableA, method: "DELETE" });
  sms.useSmsFetch(async (url, init) => {
    const href = String(url);
    if (href.includes("/available_phone_numbers")) return { ok: true, json: async () => ({ data: [{ phone_number: "+15055550166" }] }) };
    if (href.endsWith("/number_orders") && String(init?.method ?? "GET").toUpperCase() === "POST") {
      return { ok: false, status: 422, json: async () => ({ errors: [{ detail: "nope" }] }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  const failed = await call("/api/workspace/billing/sms/number", {
    as: owner,
    stable: stableA,
    method: "POST",
    json: { accepted: true, termsVersion: paidFeature("sms").termsVersion },
  });
  assert.equal(failed.status, 502);
  assert.equal(failed.data.code, "order_failed");
  assert.match(failed.data.error, /could not be ordered/);
  assert.equal(JSON.stringify(failed.data).includes("test-key"), false);
});
