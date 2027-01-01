const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BARN_ASSISTANT;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ada = "a1111111-1111-4111-8111-111111111111";
const bea = "b2222222-2222-4222-8222-222222222222";
const clientA = "c3333333-3333-4333-8333-333333333333";
const clientB = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, adaToken, beaToken, stableA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ada, "ada@example.test", bea, "bea@example.test"]);
  await db.query("update accounts set email='ada@example.test' where id=$1", [ada]);
  await db.query("update accounts set email='bea@example.test' where id=$1", [bea]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ada])).rows[0].id;
  await db.query("insert into billing_clients(id, stable_id, name, email, linked_user_id) values ($1, $2, 'Ada', 'ada@example.test', $3), ($4, $2, 'Bea', 'bea@example.test', $5)", [clientA, stableA, ada, clientB, bea]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to, pay_token)
     values ('stable', $1, 'stable', 'open', 'A-1', $2, 50000, 0, '2026-12-01', '{"name":"Ada"}', $3),
            ('stable', $1, 'stable', 'open', 'B-9', $4, 90000, 0, '2026-12-01', '{"name":"Bea"}', $5)`,
    [stableA, clientA, "a".repeat(64), clientB, "b".repeat(64)],
  );
  adaToken = auth.createSession({ id: ada, username: "ada@example.test", displayName: "Ada", role: "member", email: "ada@example.test" });
  beaToken = auth.createSession({ id: bea, username: "bea@example.test", displayName: "Bea", role: "member", email: "bea@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(adaToken);
  auth.destroySession(beaToken);
  delete process.env.FEATURE_BARN_ASSISTANT;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(token, path, body) {
  const response = await fetch(origin + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("owner Anna stays hidden, then shows only that owner's bill and pay link", async () => {
  assert.equal((await call(adaToken, "/api/billing/anna")).status, 404);
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const bills = await call(adaToken, "/api/billing/anna/chat", { message: "What do I owe?" });
  assert.equal(bills.status, 200, JSON.stringify(bills.data));
  assert.match(bills.data.reply, /A-1/);
  assert.doesNotMatch(bills.data.reply, /B-9/);
  const pay = await call(adaToken, "/api/billing/anna/chat", { message: "Pay my bill" });
  assert.equal(pay.data.payPath, "/pay/" + "a".repeat(64));
  const other = await call(beaToken, "/api/billing/anna/chat", { message: "What do I owe?" });
  assert.match(other.data.reply, /B-9/);
  assert.doesNotMatch(other.data.reply, /A-1/);
});

test("an unlinked client or a wildcard email cannot reveal another owner's bill or pay token", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const wildcardUser = "e5555555-5555-4555-8555-555555555555";
  const unlinked = "f6666666-6666-4666-8666-666666666666";
  const wildcardClient = "a7777777-7777-4777-8777-777777777777";
  const stableB = (await db.query("insert into member_stables(name, owner_id) values ('Barn B', $1) returning id", [bea])).rows[0].id;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [wildcardUser, "ada_@example.test"]);
  await db.query("update accounts set email='ada_@example.test' where id=$1", [wildcardUser]);
  await db.query(
    "insert into billing_clients(id, stable_id, name, email, linked_user_id) values ($1, $2, 'Unlinked Ada', 'ada@example.test', null), ($3, $4, 'Wildcard', 'adaX@example.test', null)",
    [unlinked, stableB, wildcardClient, stableA],
  );
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to, pay_token)
     values ('stable', $1, 'stable', 'open', 'UNLINKED-1', $2, 12000, 0, '2026-12-01', '{"name":"Unlinked Ada"}', $3),
            ('stable', $4, 'stable', 'open', 'WILD-1', $5, 13000, 0, '2026-12-01', '{"name":"Wildcard"}', $6)`,
    [stableB, unlinked, "c".repeat(64), stableA, wildcardClient, "d".repeat(64)],
  );
  const adaBills = await call(adaToken, "/api/billing/anna/chat", { message: "What do I owe?" });
  assert.equal(adaBills.status, 200, JSON.stringify(adaBills.data));
  assert.doesNotMatch(adaBills.data.reply, /UNLINKED-1/);
  const adaPay = await call(adaToken, "/api/billing/anna/chat", { message: "Pay my bill" });
  assert.equal(String(adaPay.data.payPath || "").includes("c".repeat(64)), false);

  const token = auth.createSession({ id: wildcardUser, username: "ada_@example.test", displayName: "Wildcard", role: "member", email: "ada_@example.test" });
  const wild = await call(token, "/api/billing/anna/chat", { message: "What do I owe?" });
  assert.equal(wild.status, 404);
  assert.equal(JSON.stringify(wild.data).includes("d".repeat(64)), false);
  auth.destroySession(token);
});

test("pay from chat issues a pay link when the invoice has none, and billing can open that linked bill", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const invoiceId = (await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-2', $2, 2500, 0, '2026-12-15', '{"name":"Ada"}') returning id`,
    [stableA, clientA],
  )).rows[0].id;
  const before = await call(adaToken, `/api/billing/invoices/${invoiceId}`);
  assert.equal(before.status, 404);
  const status = await call(adaToken, "/api/billing/anna");
  assert.equal(status.status, 200, JSON.stringify(status.data));
  const opened = await call(adaToken, `/api/billing/invoices/${invoiceId}`);
  assert.equal(opened.status, 200, JSON.stringify(opened.data));
  const pay = await call(adaToken, "/api/billing/anna/chat", { message: "Pay my bill" });
  assert.equal(pay.status, 200, JSON.stringify(pay.data));
  assert.match(String(pay.data.payPath || ""), /^\/pay\/[A-Za-z0-9_-]+$/);
  assert.equal(String(pay.data.payPath || "").includes("/billing/invoices/"), false);
  const other = await call(beaToken, `/api/billing/invoices/${invoiceId}`);
  assert.equal(other.status, 404);
});
