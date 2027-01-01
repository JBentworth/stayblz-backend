const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_SMS = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const member = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [member, "ann@example.test"]);
  await db.query("update accounts set email=$2, first_name='Ann', last_name='Archer', status='active' where id=$1", [member, "ann@example.test"]);
  token = auth.createSession({ id: member, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  delete process.env.FEATURE_SMS;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method, body } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "PUT" : "GET"),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("GET /api/sms/alerts returns the member text-alert settings", async () => {
  const signedOut = await fetch(origin + "/api/sms/alerts");
  assert.equal(signedOut.status, 401);
  const got = await call("/api/sms/alerts");
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assert.equal(got.data.sms, true);
  assert.equal(got.data.alertsOptedIn, false);
  assert.equal(typeof got.data.consentText, "string");
});

test("PUT /api/sms/alerts saves a phone and can opt out", async () => {
  const saved = await call("/api/sms/alerts", { body: { phone: "5055550199", alertsOptedIn: false } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.phone, "+15055550199");
  const opted = await call("/api/sms/alerts/opt-out", { method: "POST", body: {} });
  assert.equal(opted.status, 200, JSON.stringify(opted.data));
  assert.equal(opted.data.alertsOptedIn, false);
});
