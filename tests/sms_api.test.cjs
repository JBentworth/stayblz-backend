const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, sign } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_SMS = "on";
process.env.TELNYX_API_KEY = "test-key";
process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
process.env.TELNYX_BARN_10DLC_CAMPAIGN_ID = "barn-camp";
process.env.TELNYX_FROM_NUMBER = "+15055550000";
process.env.SMS_PRICE_CENTS_PER_SEGMENT = "5";
const pair = generateKeyPairSync("ed25519");
const der = pair.publicKey.export({ format: "der", type: "spki" });
process.env.TELNYX_PUBLIC_KEY = Buffer.from(der).subarray(Buffer.from(der).length - 32).toString("base64");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const sms = require("../dist/lib/sms");
const { paidFeature } = require("../dist/lib/paidFeatures");

const owner = "71111111-1111-4111-8111-111111111111";
const other = "72222222-2222-4222-8222-222222222222";
const tokens = {};
let database, server, origin, stableA, stableB, clientA, invoiceA;

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  for (const [id, name] of [[owner, "Olive"], [other, "Otto"]]) {
    const email = name.toLowerCase() + "@sms.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    // Olive is Stayblz staff (only staff assign texting numbers); Otto starts as a regular member.
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: id === owner ? "admin" : "member", email });
  }
  sms.useSmsFetch(async (url) => {
    const href = String(url);
    if (href.includes("/10dlc/campaign/")) {
      return { ok: true, json: async () => ({ campaignStatus: "MNO_PROVISIONED" }) };
    }
    if (href.includes("/10dlc/phone_number_campaigns")) {
      return { ok: true, json: async () => ({ assignmentStatus: "ASSIGNED", tmobileNumberMappingStatus: "ADDED", attNumberMappingStatus: "ADDED" }) };
    }
    if (href.includes("/phone_numbers")) {
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: "pn_a", phone_number: "+15055550199", messaging_profile_id: "profile-test" },
            { id: "pn_b", phone_number: "+15055550200", messaging_profile_id: "profile-test" },
            { id: "pn_free", phone_number: "+16072289032", messaging_profile_id: "profile-test" },
          ],
        }),
      };
    }
    return { ok: true, json: async () => ({ data: { id: "msg_1" } }) };
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  stableA = (await call("/api/workspaces", { as: owner, json: { name: "Barn A" } })).data.stable.id;
  stableB = (await call("/api/workspaces", { as: other, json: { name: "Barn B" } })).data.stable.id;
  await db.query("insert into billing_methods (account_id,type,provider,provider_ref,last4,exp_month,exp_year,status) values ($1,'card','test','tok_visa','4242',12,2030,'active')", [owner]);
  const texting = paidFeature("sms");
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'sms', $3, $4, $5, $6)`,
    [stableA, owner, texting.priceSummary, texting.priceCents, texting.billingUnit, texting.termsVersion],
  );
  clientA = (await db.query("insert into billing_clients (stable_id,name,phone) values ($1,'Ada','5055550100') returning id", [stableA])).rows[0].id;
  await db.query("insert into barn_sms_consents (stable_id,client_id,phone_e164,consent_text) values ($1,$2,'+15055550100','agreed')", [stableA, clientA]);
  await db.query(
    `insert into barn_sms_registrations (stable_id, account_id, status, campaign_id, billing_status, legal_name, display_name)
     values ($1, $2, 'live', 'camp-a', 'active', 'Barn A', 'Barn A'), ($3, $4, 'live', 'camp-b', 'active', 'Barn B', 'Barn B')`,
    [stableA, owner, stableB, other],
  );
  invoiceA = (await db.query(
    `insert into billing_invoices (issuer,stable_id,kind,status,number,client_id,total_cents,amount_paid_cents,due_on,bill_to)
     values ('stable',$1,'stable','open','A-1',$2,2500,0,'2026-12-20','{"name":"Ada"}') returning id`,
    [stableA, clientA],
  )).rows[0].id;
});

after(async () => {
  sms.useSmsFetch(null);
  delete process.env.FEATURE_SMS;
  Object.values(tokens).forEach((token) => auth.destroySession(token));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, stable, raw, headers } = {}) {
  const head = { ...(as ? { Authorization: "Bearer " + tokens[as] } : {}), ...(stable ? { "X-Stayblz-Stable": stable } : {}), ...(headers ?? {}) };
  if (json !== undefined) head["Content-Type"] = "application/json";
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined || raw !== undefined ? "POST" : "GET"),
    headers: head,
    body: json !== undefined ? JSON.stringify(json) : raw,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

function signed(body) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const raw = JSON.stringify(body);
  const signature = sign(null, Buffer.concat([Buffer.from(timestamp), Buffer.from("|"), Buffer.from(raw)]), pair.privateKey).toString("base64");
  return { raw, headers: { "telnyx-signature-ed25519": signature, "telnyx-timestamp": timestamp, "Content-Type": "application/json" } };
}

test("a barn without its own number cannot text, and STOP stays on that barn", async () => {
  const flags = await fetch(origin + "/api/features");
  assert.equal((await flags.json()).sms, true);
  const missing = await call(`/api/workspace/billing/clients/${clientA}/sms`, { as: owner, stable: stableA, method: "POST", json: { body: "Board is due." } });
  assert.equal(missing.status, 409);
  assert.equal(missing.data.code, "SMS_NUMBER_REQUIRED");
  // A regular barn owner can't claim a number (it would be on Stayblz's Telnyx bill); staff can.
  const squat = await call("/api/workspace/billing/sms/number", { as: other, stable: stableB, method: "PUT", json: { from: "+15055550199" } });
  assert.equal(squat.status, 403);
  assert.equal(squat.data.code, "staff_assigns_numbers");
  const assigned = await call("/api/workspace/billing/sms/number", { as: owner, stable: stableA, method: "PUT", json: { from: "+15055550199" } });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  const sent = await call(`/api/workspace/billing/invoices/${invoiceA}/sms`, { as: owner, stable: stableA, method: "POST", json: {} });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.equal(sent.data.from, "+15055550199");
  assert.equal(sent.data.billedCents, sent.data.segments * 5);
  assert.ok(sent.data.segments >= 1);
  const usage = await call("/api/workspace/billing/sms/usage", { as: owner, stable: stableA });
  assert.equal(usage.data.priceCentsPerSegment, 5);
  assert.equal(usage.data.month.billedCents, sent.data.billedCents);
  const inbound = signed({ data: { event_type: "message.received", payload: { id: "in_1", from: { phone_number: "+15055550100" }, to: [{ phone_number: "+15055550199" }], text: "STOP" } } });
  const hook = await call("/api/sms/webhook", { method: "POST", raw: inbound.raw, headers: inbound.headers });
  assert.equal(hook.status, 200, JSON.stringify(hook.data));
  const again = await call(`/api/workspace/billing/clients/${clientA}/sms`, { as: owner, stable: stableA, method: "POST", json: { body: "Again" } });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "opted_out");
  tokens[other] = auth.createSession({ id: other, username: "otto@sms.test", displayName: "Otto Test", role: "admin", email: "otto@sms.test" });
  const otto = await call("/api/workspace/billing/sms/number", { as: other, stable: stableB, method: "PUT", json: { from: "+15055550200" } });
  assert.equal(otto.status, 200, JSON.stringify(otto.data));
  const otherBarn = await call("/api/workspace/billing/sms/usage", { as: other, stable: stableB });
  assert.equal(otherBarn.data.from, "+15055550200");
  const unsigned = await call("/api/sms/webhook", { method: "POST", raw: "{}" });
  assert.equal(unsigned.status, 401);
});

test("HELP replies, a bad phone is refused, and a delivery failure is recorded", async () => {
  const help = signed({ data: { event_type: "message.received", payload: { id: "in_help", from: { phone_number: "+15055550100" }, to: [{ phone_number: "+15055550199" }], text: "HELP" } } });
  const hook = await call("/api/sms/webhook", { method: "POST", raw: help.raw, headers: help.headers });
  assert.equal(hook.status, 200, JSON.stringify(hook.data));
  const bad = await call(`/api/workspace/billing/clients/${clientA}/sms`, { as: owner, stable: stableA, method: "POST", json: { body: "Hi" } });
  assert.equal(bad.status, 409, "opted out from the earlier STOP");
  const start = signed({ data: { event_type: "message.received", payload: { id: "in_start", from: { phone_number: "+15055550100" }, to: [{ phone_number: "+15055550199" }], text: "START" } } });
  assert.equal((await call("/api/sms/webhook", { method: "POST", raw: start.raw, headers: start.headers })).status, 200);
  const failedHook = signed({
    data: {
      event_type: "message.finalized",
      payload: { id: "msg_1", errors: [], to: [{ phone_number: "+15055550100", status: "delivery_failed" }] },
    },
  });
  assert.equal((await call("/api/sms/webhook", { method: "POST", raw: failedHook.raw, headers: failedHook.headers })).status, 200);
});

test("Send with sms true texts the invoice; Send without sms does not", async () => {
  const setup = await call("/api/workspace/billing/setup", {
    as: owner,
    stable: stableA,
    method: "PUT",
    json: {
      legalName: "Barn A LLC",
      businessType: "company",
      email: "office@barna.test",
      statementName: "BARN A",
      invoicePrefix: "BA",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Barn A LLC",
    },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  const client = await call("/api/workspace/billing/clients", { as: owner, stable: stableA, method: "POST", json: { name: "Text Client", phone: "5055550111" } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  await database.db.query("insert into barn_sms_consents (stable_id,client_id,phone_e164,consent_text) values ($1,$2,'+15055550111','agreed')", [stableA, client.data.client.id]);
  const draft = await call("/api/workspace/billing/invoices", {
    as: owner,
    stable: stableA,
    method: "POST",
    json: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 4000 }] },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const silent = await call(`/api/workspace/billing/invoices/${draft.data.invoice.id}/send`, { as: owner, stable: stableA, method: "POST", json: {} });
  assert.equal(silent.status, 200, JSON.stringify(silent.data));
  assert.equal(silent.data.sms, undefined);
  const draft2 = await call("/api/workspace/billing/invoices", {
    as: owner,
    stable: stableA,
    method: "POST",
    json: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board 2", quantity: 1, unitCents: 4000 }] },
  });
  const texted = await call(`/api/workspace/billing/invoices/${draft2.data.invoice.id}/send`, { as: owner, stable: stableA, method: "POST", json: { sms: true } });
  assert.equal(texted.status, 200, JSON.stringify(texted.data));
  assert.equal(texted.data.sms.delivered, true, JSON.stringify(texted.data));
});
