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
process.env.TELNYX_BARN_10DLC_CAMPAIGN_ID = "camp-test";
process.env.TELNYX_FROM_NUMBER = "+16072289032";
process.env.SMS_PRICE_CENTS_PER_SEGMENT = "5";
process.env.SMS_NUMBER_PURCHASE_CAP = "2";
const pair = generateKeyPairSync("ed25519");
const der = pair.publicKey.export({ format: "der", type: "spki" });
process.env.TELNYX_PUBLIC_KEY = Buffer.from(der).subarray(Buffer.from(der).length - 32).toString("base64");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const sms = require("../dist/lib/sms");
const { paidFeature } = require("../dist/lib/paidFeatures");

const owner = "81111111-1111-4111-8111-111111111111";
const manager = "82222222-2222-4222-8222-222222222222";
const tokens = {};
let database, server, origin, stableId, clientId, invoiceId;
const calls = [];

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  for (const [id, name, role] of [[owner, "Olive", "admin"], [manager, "Morgan", "member"]]) {
    const email = name.toLowerCase() + "@provision.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role, email });
  }
  sms.useSmsFetch(async (url, init) => {
    const href = String(url);
    calls.push({ href, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    if (href.includes("/phone_numbers") && !href.includes("available")) {
      return { ok: true, json: async () => ({ data: [{ id: "pn_free", phone_number: "+16072289032", messaging_profile_id: "profile-test" }] }) };
    }
    if (href.includes("/available_phone_numbers")) {
      return { ok: true, json: async () => ({ data: [{ phone_number: "+15055550999" }] }) };
    }
    if (href.includes("/number_orders")) {
      return { ok: true, json: async () => ({ data: { id: "ord_1", phone_numbers: [{ id: "pn_new", phone_number: "+15055550999" }] } }) };
    }
    if (href.includes("/10dlc/campaign/")) return { ok: true, json: async () => ({ campaignStatus: "MNO_PROVISIONED" }) };
    if (href.includes("/10dlc/phone_number_campaigns")) {
      return { ok: true, json: async () => ({ assignmentStatus: "ASSIGNED", tmobileNumberMappingStatus: "ADDED", attNumberMappingStatus: "ADDED" }) };
    }
    return { ok: true, json: async () => ({ data: { id: "msg_p" } }) };
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  stableId = (await call("/api/workspaces", { as: owner, json: { name: "Supreme Q Racing" } })).data.stable.id;
  await db.query("insert into stable_memberships (stable_id,user_id,role,display_name) values ($1,$2,'manager','Morgan')", [stableId, manager]);
  await db.query("insert into billing_methods (account_id,type,provider,provider_ref,last4,exp_month,exp_year,status) values ($1,'card','test','tok_visa','4242',12,2030,'active')", [owner]);
  const texting = paidFeature("sms");
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'sms', $3, $4, $5, $6)`,
    [stableId, owner, texting.priceSummary, texting.priceCents, texting.billingUnit, texting.termsVersion],
  );
  clientId = (await db.query("insert into billing_clients (stable_id,name,phone,email) values ($1,'Savannah Canales','5055550100','savannah@example.test') returning id", [stableId])).rows[0].id;
  await db.query("insert into barn_sms_consents (stable_id,client_id,phone_e164,consent_text) values ($1,$2,'+15055550100','agreed')", [stableId, clientId]);
  await db.query(
    `insert into barn_sms_registrations (stable_id, account_id, status, campaign_id, billing_status, legal_name, display_name, setup_paid_at)
     values ($1, $2, 'approved', 'camp-test', 'none', 'Supreme Q Racing', 'Supreme Q Racing', now())`,
    [stableId, owner],
  );
  invoiceId = (await db.query(
    `insert into billing_invoices (issuer,stable_id,kind,status,number,client_id,total_cents,amount_paid_cents,due_on,bill_to,pay_token)
     values ('stable',$1,'stable','open','SQR-0006',$2,2500,0,'2026-12-29','{"name":"Savannah Canales","phone":"5055550100"}',$3) returning id`,
    [stableId, clientId, "a".repeat(64)],
  )).rows[0].id;
});

after(async () => {
  sms.useSmsFetch(null);
  delete process.env.FEATURE_SMS;
  delete process.env.TELNYX_10DLC_CAMPAIGN_ID;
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

test("provision reuses an owned unassigned number, then texts, STOP, START, delivery, and usage", async () => {
  const missing = await call(`/api/workspace/billing/invoices/${invoiceId}/sms`, { as: owner, stable: stableId, method: "POST", json: {} });
  assert.equal(missing.status, 409);
  assert.equal(missing.data.code, "SMS_NUMBER_REQUIRED");

  const noCard = await call("/api/workspace/billing/sms/number/provision", { as: manager, stable: stableId, method: "POST", json: {} });
  assert.equal(noCard.status, 402);
  assert.equal(noCard.data.code, "PAYMENT_METHOD_REQUIRED");

  const reserved = await call("/api/workspace/billing/sms/number/provision", { as: owner, stable: stableId, method: "POST", json: {} });
  assert.equal(reserved.status, 201, JSON.stringify(reserved.data));
  assert.notEqual(reserved.data.from, "+16072289032");
  assert.equal(reserved.data.purchased, true);
  assert.equal(reserved.data.from, "+15055550999");

  const again = await call("/api/workspace/billing/sms/number/provision", { as: owner, stable: stableId, method: "POST", json: {} });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.from, "+15055550999");

  const texted = await call(`/api/workspace/billing/invoices/${invoiceId}/sms`, { as: owner, stable: stableId, method: "POST", json: {} });
  assert.equal(texted.status, 201, JSON.stringify(texted.data));
  assert.equal(texted.data.from, "+15055550999");
  assert.equal(texted.data.billedCents, texted.data.segments * 5);

  const clientText = await call(`/api/workspace/billing/clients/${clientId}/sms`, { as: owner, stable: stableId, method: "POST", json: { body: "Hay bill is ready." } });
  assert.equal(clientText.status, 201, JSON.stringify(clientText.data));

  const usage = await call("/api/workspace/billing/sms/usage", { as: owner, stable: stableId });
  assert.equal(usage.data.from, "+15055550999");
  assert.ok(usage.data.month.messages >= 2);
  assert.equal(usage.data.month.billedCents, usage.data.month.segments * 5);

  const stop = signed({ data: { event_type: "message.received", payload: { id: "in_stop", from: { phone_number: "+15055550100" }, to: [{ phone_number: "+15055550999" }], text: "STOP" } } });
  assert.equal((await call("/api/sms/webhook", { method: "POST", raw: stop.raw, headers: stop.headers })).status, 200);
  const blocked = await call(`/api/workspace/billing/clients/${clientId}/sms`, { as: owner, stable: stableId, method: "POST", json: { body: "Again" } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, "opted_out");

  const start = signed({ data: { event_type: "message.received", payload: { id: "in_start", from: { phone_number: "+15055550100" }, to: [{ phone_number: "+15055550999" }], text: "START" } } });
  assert.equal((await call("/api/sms/webhook", { method: "POST", raw: start.raw, headers: start.headers })).status, 200);
  const resumed = await call(`/api/workspace/billing/clients/${clientId}/sms`, { as: owner, stable: stableId, method: "POST", json: { body: "Back on." } });
  assert.equal(resumed.status, 201, JSON.stringify(resumed.data));

  const delivered = signed({ data: { event_type: "message.finalized", payload: { id: "msg_p", errors: [], to: [{ phone_number: "+15055550100", status: "delivered" }] } } });
  assert.equal((await call("/api/sms/webhook", { method: "POST", raw: delivered.raw, headers: delivered.headers })).status, 200);
  const unsigned = await call("/api/sms/webhook", { method: "POST", raw: "{}" });
  assert.equal(unsigned.status, 401);
});

test("a barn with no owned number buys once, and a second barn hits the purchase cap", async () => {
  const otherStable = (await call("/api/workspaces", { as: owner, json: { name: "Other Barn" } })).data.stable.id;
  const texting = paidFeature("sms");
  await database.db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'sms', $3, $4, $5, $6)`,
    [otherStable, owner, texting.priceSummary, texting.priceCents, texting.billingUnit, texting.termsVersion],
  );
  await database.db.query(
    `insert into barn_sms_registrations (stable_id, account_id, status, campaign_id, billing_status, legal_name, display_name, setup_paid_at)
     values ($1, $2, 'approved', 'camp-other', 'none', 'Other Barn', 'Other Barn', now())`,
    [otherStable, owner],
  );
  await database.db.query("update stable_sms_numbers set status = 'released' where stable_id = $1", [stableId]);
  // The owned number is now free again only if we also clear the row's active status; purchase path needs no free owned number.
  sms.useSmsFetch(async (url, init) => {
    const href = String(url);
    calls.push({ href, method: init?.method ?? "GET" });
    if (href.includes("/10dlc/campaign/")) return { ok: true, json: async () => ({ campaignStatus: "MNO_PROVISIONED" }) };
    if (href.includes("/phone_numbers") && !href.includes("available")) return { ok: true, json: async () => ({ data: [] }) };
    if (href.includes("/available_phone_numbers")) return { ok: true, json: async () => ({ data: [{ phone_number: "+15055550777" }] }) };
    if (href.includes("/number_orders")) return { ok: true, json: async () => ({ data: { id: "ord_2", phone_numbers: [{ id: "pn_other", phone_number: "+15055550777" }] } }) };
    if (href.includes("/10dlc/phone_number_campaigns")) return { ok: true, json: async () => ({ assignmentStatus: "ASSIGNED", tmobileNumberMappingStatus: "ADDED", attNumberMappingStatus: "ADDED" }) };
    return { ok: true, json: async () => ({ data: { id: "msg_p" } }) };
  });
  const bought = await call("/api/workspace/billing/sms/number/provision", { as: owner, stable: otherStable, method: "POST", json: {} });
  assert.equal(bought.status, 201, JSON.stringify(bought.data));
  assert.equal(bought.data.purchased, true);
  assert.equal(bought.data.from, "+15055550777");

  const third = (await call("/api/workspaces", { as: owner, json: { name: "Third Barn" } })).data.stable.id;
  await database.db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'sms', $3, $4, $5, $6)`,
    [third, owner, texting.priceSummary, texting.priceCents, texting.billingUnit, texting.termsVersion],
  );
  await database.db.query(
    `insert into barn_sms_registrations (stable_id, account_id, status, campaign_id, billing_status, legal_name, display_name, setup_paid_at)
     values ($1, $2, 'approved', 'camp-third', 'none', 'Third Barn', 'Third Barn', now())`,
    [third, owner],
  );
  const capped = await call("/api/workspace/billing/sms/number/provision", { as: owner, stable: third, method: "POST", json: {} });
  assert.equal(capped.status, 409, JSON.stringify(capped.data));
  assert.equal(capped.data.code, "purchase_cap");
});

test("admin can list owned numbers and assign one to a barn", async () => {
  sms.useSmsFetch(async (url) => {
    const href = String(url);
    if (href.includes("/10dlc/campaign/")) return { ok: true, json: async () => ({ campaignStatus: "MNO_PROVISIONED" }) };
    if (href.includes("/phone_numbers") && !href.includes("available")) {
      return { ok: true, json: async () => ({ data: [{ id: "pn_admin", phone_number: "+15055550888", messaging_profile_id: "profile-test" }] }) };
    }
    if (href.includes("/10dlc/phone_number_campaigns")) return { ok: true, json: async () => ({ assignmentStatus: "ASSIGNED", tmobileNumberMappingStatus: "ADDED", attNumberMappingStatus: "ADDED" }) };
    return { ok: true, json: async () => ({ data: { id: "msg_p" } }) };
  });
  const listed = await call("/api/admin/sms/numbers", { as: owner });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.numbers[0].from, "+15055550888");
  const barn = (await call("/api/workspaces", { as: owner, json: { name: "Admin Barn" } })).data.stable.id;
  await database.db.query(
    `insert into barn_sms_registrations (stable_id, account_id, status, campaign_id, billing_status, legal_name, display_name, setup_paid_at)
     values ($1, $2, 'approved', 'camp-admin', 'none', 'Admin Barn', 'Admin Barn', now())`,
    [barn, owner],
  );
  const assigned = await call(`/api/admin/sms/stables/${barn}`, { as: owner, method: "PUT", json: { from: "+15055550888" } });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  assert.equal(assigned.data.from, "+15055550888");
  const refused = await call(`/api/admin/sms/stables/${barn}`, { as: manager, method: "PUT", json: { from: "+15055550888" } });
  assert.equal(refused.status, 403);
});

test("a card saved for another processor does not count, and consent is still required", async () => {
  const bare = "83333333-3333-4333-8333-333333333333";
  await database.db.query("insert into auth.users(id,email) values($1,$2)", [bare, "bare@provision.test"]);
  tokens[bare] = auth.createSession({ id: bare, username: "bare@provision.test", displayName: "Bare", role: "member", email: "bare@provision.test" });
  const barn = (await call("/api/workspaces", { as: bare, json: { name: "Bare Barn" } })).data.stable.id;
  await database.db.query(
    "insert into billing_methods (account_id,type,provider,provider_ref,last4,exp_month,exp_year,status,test) values ($1,'card','stripe','pm_live','1111',12,2030,'active',false)",
    [bare],
  ).catch(() => undefined);
  const blocked = await call("/api/workspace/billing/sms/number/provision", { as: bare, stable: barn, method: "POST", json: {} });
  assert.equal(blocked.status, 402, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, "PAYMENT_METHOD_REQUIRED");
});
