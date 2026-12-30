const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, sign } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_SMS = "on";
process.env.FEATURE_SMS_SELF_SERVE_NUMBERS = "on";
process.env.TELNYX_API_KEY = "test-key";
process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
process.env.SMS_PRICE_CENTS_PER_SEGMENT = "5";
process.env.SMS_NUMBER_MONTHLY_CENTS = "500";
process.env.SMS_POOL_NUMBERS = "+15055551001,+15055551002";
process.env.SMS_POOL_AUTO_PROVISION = "off";
const pair = generateKeyPairSync("ed25519");
const der = pair.publicKey.export({ format: "der", type: "spki" });
process.env.TELNYX_PUBLIC_KEY = Buffer.from(der).subarray(Buffer.from(der).length - 32).toString("base64");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const sms = require("../dist/lib/sms");
const { paidFeature } = require("../dist/lib/paidFeatures");
const features = require("../dist/lib/features");

const ownerA = "81111111-1111-4111-8111-111111111111";
const ownerB = "82222222-2222-4222-8222-222222222222";
const manager = "83333333-3333-4333-8333-333333333333";
const admin = "84444444-4444-4444-8444-444444444444";
const tokens = {};
let database, server, origin, stableA, stableB, clientA, clientB;
const sends = [];

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  for (const [id, name, role] of [
    [ownerA, "Olive", "member"],
    [ownerB, "Bea", "member"],
    [manager, "Morgan", "member"],
    [admin, "Ada", "admin"],
  ]) {
    const email = name.toLowerCase() + "@pool.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role, email });
  }
  sms.useSmsFetch(async (url, init) => {
    const href = String(url);
    if (href.includes("/v2/messages")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      sends.push(body);
      return { ok: true, json: async () => ({ data: { id: "msg_" + sends.length } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  stableA = (await call("/api/workspaces", { as: ownerA, json: { name: "Supreme Q Racing" } })).data.stable.id;
  stableB = (await call("/api/workspaces", { as: ownerB, json: { name: "Barn B" } })).data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Morgan Manager','manager')", [stableA, manager]);
  await db.query(
    "insert into billing_methods (account_id,type,provider,provider_ref,last4,exp_month,exp_year,status) values ($1,'card','test','pm_a','4242',12,2030,'active'), ($2,'card','test','pm_b','4242',12,2030,'active')",
    [ownerA, ownerB],
  );
  clientA = (await db.query("insert into billing_clients (stable_id,name,phone) values ($1,'Ada','5055550100') returning id", [stableA])).rows[0].id;
  clientB = (await db.query("insert into billing_clients (stable_id,name,phone) values ($1,'Ada','5055550100') returning id", [stableB])).rows[0].id;
});

after(async () => {
  sms.useSmsFetch(null);
  delete process.env.FEATURE_SMS;
  delete process.env.FEATURE_SMS_SELF_SERVE_NUMBERS;
  delete process.env.SMS_POOL_NUMBERS;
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

async function turnOn(as, stable) {
  return call("/api/workspace/billing/sms/number", {
    as,
    stable,
    method: "POST",
    json: { accepted: true, termsVersion: paidFeature("sms").termsVersion },
  });
}

test("the add-on flag is exact, and a manager cannot turn texting on", async () => {
  assert.equal(features.smsSelfServeNumbersOn(), true);
  process.env.FEATURE_SMS_SELF_SERVE_NUMBERS = "ON";
  assert.equal(features.smsSelfServeNumbersOn(), false);
  process.env.FEATURE_SMS_SELF_SERVE_NUMBERS = "on";
  const status = await call("/api/workspace/billing/sms/number/status", { as: ownerA, stable: stableA });
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.mode, "pool");
  assert.equal(status.data.hasNumber, false);
  assert.equal(status.data.from, null);
  assert.equal(status.data.monthlyFeeCents, 500);
  assert.deepEqual(status.data.missing, ["consent"]);
  const managerOn = await turnOn(manager, stableA);
  assert.equal(managerOn.status, 403);
  assert.equal(managerOn.data.code, "owner_only");
});

test("two barns texting the same client get different pool numbers, and replies stay on that barn", async () => {
  const onA = await turnOn(ownerA, stableA);
  assert.equal(onA.status, 201, JSON.stringify(onA.data));
  assert.equal(onA.data.mode, "pool");
  assert.equal(onA.data.from, null);
  const again = await turnOn(ownerA, stableA);
  assert.equal(again.status, 200);
  assert.equal(again.data.alreadyAssigned, true);
  const onB = await turnOn(ownerB, stableB);
  assert.equal(onB.status, 201, JSON.stringify(onB.data));
  const sentA = await call(`/api/workspace/billing/clients/${clientA}/sms`, { as: ownerA, stable: stableA, method: "POST", json: { body: "Board is due." } });
  assert.equal(sentA.status, 201, JSON.stringify(sentA.data));
  const sentB = await call(`/api/workspace/billing/clients/${clientB}/sms`, { as: ownerB, stable: stableB, method: "POST", json: { body: "Training is due." } });
  assert.equal(sentB.status, 201, JSON.stringify(sentB.data));
  assert.notEqual(sentA.data.from, sentB.data.from);
  assert.ok(["+15055551001", "+15055551002"].includes(sentA.data.from));
  assert.ok(["+15055551001", "+15055551002"].includes(sentB.data.from));
  const lastA = sends.filter((row) => row.from === sentA.data.from).at(-1);
  assert.match(lastA.text, /^Supreme Q Racing:/);
  const inbound = signed({
    data: { event_type: "message.received", payload: { id: "in_pool_a", from: { phone_number: "+15055550100" }, to: [{ phone_number: sentA.data.from }], text: "Thanks" } },
  });
  assert.equal((await call("/api/sms/webhook", { method: "POST", raw: inbound.raw, headers: inbound.headers })).status, 200);
  const threadA = await call(`/api/workspace/billing/clients/${clientA}/sms`, { as: ownerA, stable: stableA });
  const threadB = await call(`/api/workspace/billing/clients/${clientB}/sms`, { as: ownerB, stable: stableB });
  assert.equal(threadA.data.messages.some((row) => row.body === "Thanks" && row.direction === "inbound"), true);
  assert.equal(threadB.data.messages.some((row) => row.body === "Thanks"), false);
  const stop = signed({
    data: { event_type: "message.received", payload: { id: "in_stop", from: { phone_number: "+15055550100" }, to: [{ phone_number: sentA.data.from }], text: "STOP" } },
  });
  assert.equal((await call("/api/sms/webhook", { method: "POST", raw: stop.raw, headers: stop.headers })).status, 200);
  const blocked = await call(`/api/workspace/billing/clients/${clientA}/sms`, { as: ownerA, stable: stableA, method: "POST", json: { body: "Again" } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, "opted_out");
  const stillB = await call(`/api/workspace/billing/clients/${clientB}/sms`, { as: ownerB, stable: stableB, method: "POST", json: { body: "Still here" } });
  assert.equal(stillB.status, 201, JSON.stringify(stillB.data));
});

test("an inbound reply still finds the client when the barn has more than 50 clients", async () => {
  const db = database.db;
  for (let i = 0; i < 55; i++) {
    await db.query("insert into billing_clients (stable_id,name,phone) values ($1,$2,$3)", [stableA, `Filler ${i}`, `505555${String(2000 + i).padStart(4, "0")}`]);
  }
  const late = (await db.query("insert into billing_clients (stable_id,name,phone) values ($1,'Late Client','5055550199') returning id", [stableA])).rows[0].id;
  const sent = await call(`/api/workspace/billing/clients/${late}/sms`, { as: ownerA, stable: stableA, method: "POST", json: { body: "Late note." } });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  const inbound = signed({
    data: { event_type: "message.received", payload: { id: "in_late", from: { phone_number: "+15055550199" }, to: [{ phone_number: sent.data.from }], text: "Got it" } },
  });
  assert.equal((await call("/api/sms/webhook", { method: "POST", raw: inbound.raw, headers: inbound.headers })).status, 200);
  const thread = await call(`/api/workspace/billing/clients/${late}/sms`, { as: ownerA, stable: stableA });
  assert.equal(thread.data.messages.some((row) => row.body === "Got it" && row.direction === "inbound"), true);
  const stored = await db.query("select client_id from sms_messages where provider_message_id='in_late'");
  assert.equal(stored.rows[0].client_id, late);
});

test("a full pool fails closed, unknown replies get the Stayblz auto-reply, and admins can add a number", async () => {
  const db = database.db;
  await db.query("update sms_pool_numbers set status='inactive' where from_e164=$1", ["+15055551002"]);
  const ownerC = "85555555-5555-4555-8555-555555555555";
  await db.query("insert into auth.users(id,email) values($1,$2)", [ownerC, "cara@pool.test"]);
  tokens[ownerC] = auth.createSession({ id: ownerC, username: "cara@pool.test", displayName: "Cara Test", role: "member", email: "cara@pool.test" });
  const stableC = (await call("/api/workspaces", { as: ownerC, json: { name: "Barn C" } })).data.stable.id;
  await db.query(
    "insert into billing_methods (account_id,type,provider,provider_ref,last4,exp_month,exp_year,status) values ($1,'card','test','pm_c','4242',12,2030,'active')",
    [ownerC],
  );
  const clientC = (await db.query("insert into billing_clients (stable_id,name,phone) values ($1,'Ada','5055550100') returning id", [stableC])).rows[0].id;
  assert.equal((await turnOn(ownerC, stableC)).status, 201);
  const exhausted = await call(`/api/workspace/billing/clients/${clientC}/sms`, { as: ownerC, stable: stableC, method: "POST", json: { body: "Hello" } });
  assert.equal(exhausted.status, 409, JSON.stringify(exhausted.data));
  assert.equal(exhausted.data.code, "SMS_POOL_EXHAUSTED");
  const before = sends.length;
  const unknown = signed({
    data: { event_type: "message.received", payload: { id: "in_unknown", from: { phone_number: "+15055550999" }, to: [{ phone_number: "+15055551001" }], text: "Who is this?" } },
  });
  assert.equal((await call("/api/sms/webhook", { method: "POST", raw: unknown.raw, headers: unknown.headers })).status, 200);
  assert.equal(sends.slice(before).some((row) => row.text === sms.POOL_UNKNOWN_REPLY), true);
  const added = await call("/api/admin/sms/pool", { as: admin, method: "POST", json: { from: "+15055551003" } });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const listed = await call("/api/admin/sms/pool", { as: admin });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.numbers.some((row) => row.from === "+15055551003" && row.status === "active"), true);
  const sentC = await call(`/api/workspace/billing/clients/${clientC}/sms`, { as: ownerC, stable: stableC, method: "POST", json: { body: "Hello" } });
  assert.equal(sentC.status, 201, JSON.stringify(sentC.data));
  assert.equal(sentC.data.from, "+15055551003");
  const off = await call("/api/workspace/billing/sms/number", { as: ownerA, stable: stableA, method: "DELETE" });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.equal(off.data.released, true);
  const status = await call("/api/workspace/billing/sms/number/status", { as: ownerA, stable: stableA });
  assert.equal(status.data.hasNumber, false);
  assert.equal(status.data.from, null);
});
