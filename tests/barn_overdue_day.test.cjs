// Barn Office overdue uses America/Denver, matching the frontend badge.
// Fixed evening clock: 5:26 PM Mountain on Dec 29, 2026 is already Dec 30 in UTC.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_BARN_ASSISTANT = "on";
process.env.FEATURE_AI_COLLECTIONS = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const overdue = require("../dist/lib/billing/overdue");
const collections = require("../dist/lib/collectionsMath");
const assistant = require("../dist/lib/barnAssistant");

const EVENING = new Date("2026-12-30T00:26:00.000Z"); // 5:26 PM MST, Dec 29
const NEXT_MORNING = new Date("2026-12-30T07:01:00.000Z"); // 12:01 AM MST, Dec 30

function pinClock(instant) {
  overdue.setBarnOverdueClockForTests(instant);
}

function unpinClock() {
  overdue.setBarnOverdueClockForTests(null);
}

const owner = "b2222222-2222-4222-8222-222222222222";
const clientId = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, token, stable;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [owner, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name='Ben', last_name='Bishop' where id=$1", [owner, "ben@example.test"]);
  stable = (await db.query("insert into member_stables(name, owner_id) values ('Bishop Racing', $1) returning id", [owner])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Ben Bishop','owner')", [stable, owner]);
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'barn_assistant', 'Anna, Stayblz Barn Assistant — $49.00 per month per barn', 4900, 'monthly', '2026-12-17'),
            ($1, $2, 'ai_collections', 'Stayblz Automated Collections — $19.00 per month per barn', 1900, 'monthly', '2026-12-17')`,
    [stable, owner],
  );
  await db.query("insert into billing_clients(id, stable_id, name, email, created_by) values ($1, $2, 'Ada Lovelace', 'ada@example.test', $3)", [clientId, stable, owner]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'BR-DUE', $2, 5000, 0, '2026-12-29', '{"name":"Ada Lovelace"}'),
            ('stable', $1, 'stable', 'open', 'BR-LATE', $2, 7000, 0, '2026-12-28', '{"name":"Ada Lovelace"}')`,
    [stable, clientId],
  );
  token = auth.createSession({ id: owner, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  unpinClock();
  delete process.env.FEATURE_BARN_ASSISTANT;
  delete process.env.FEATURE_AI_COLLECTIONS;
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "X-Stayblz-Stable": stable,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("5:26 PM Mountain on Dec 29 is still Dec 29 in Denver and already Dec 30 in UTC", () => {
  assert.equal(EVENING.toISOString().slice(0, 10), "2026-12-30");
  assert.equal(collections.denverToday(EVENING), "2026-12-29");
  pinClock(EVENING);
  assert.equal(overdue.barnOverdueToday(), "2026-12-29");
  assert.equal(overdue.invoiceIsOverdue("2026-12-29"), false);
  assert.equal(overdue.invoiceIsOverdue("2026-12-28"), true);
});

test("at 5:26 PM Mountain, a Dec 29 invoice is Due on clients, overview, and the overdue list", async () => {
  pinClock(EVENING);

  const clients = await call("/api/workspace/billing/clients");
  assert.equal(clients.status, 200, JSON.stringify(clients.data));
  const ada = clients.data.clients.find((row) => row.id === clientId);
  assert.equal(ada.owed, 12000);
  assert.equal(ada.overdue, 7000, "only the Dec 28 invoice is overdue");

  const page = await call(`/api/workspace/billing/clients/${clientId}`);
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.totals.owed, 12000);
  assert.equal(page.data.totals.overdue, 7000);

  const overview = await call("/api/workspace/billing/overview");
  assert.equal(overview.status, 200, JSON.stringify(overview.data));
  assert.equal(overview.data.invoices.overdue, 1);
  assert.equal(overview.data.invoices.overdueTotal, 7000);

  const listed = await call("/api/workspace/billing/invoices?status=overdue");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.deepEqual(
    listed.data.invoices.map((row) => row.number).sort(),
    ["BR-LATE"],
  );
});

test("after Denver midnight, the Dec 29 invoice is overdue", async () => {
  pinClock(NEXT_MORNING);

  const clients = await call("/api/workspace/billing/clients");
  const ada = clients.data.clients.find((row) => row.id === clientId);
  assert.equal(ada.overdue, 12000);

  const page = await call(`/api/workspace/billing/clients/${clientId}`);
  assert.equal(page.data.totals.overdue, 12000);

  const overview = await call("/api/workspace/billing/overview");
  assert.equal(overview.data.invoices.overdue, 2);
  assert.equal(overview.data.invoices.overdueTotal, 12000);

  const listed = await call("/api/workspace/billing/invoices?status=overdue");
  assert.deepEqual(
    listed.data.invoices.map((row) => row.number).sort(),
    ["BR-DUE", "BR-LATE"],
  );
});

test("collections and Anna do not treat a Dec 29 invoice as late at 5:26 PM Mountain", async () => {
  pinClock(EVENING);
  const today = collections.denverToday();
  assert.equal(collections.daysOverdue("2026-12-29", today), 0);
  assert.equal(collections.daysOverdue("2026-12-28", today), 1);

  const board = await call("/api/workspace/billing/collections");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const chase = board.data.chase.find((row) => row.clientId === clientId);
  assert.ok(chase, JSON.stringify(board.data));
  assert.equal(chase.days, 1, "the chase is one day late from the Dec 28 invoice, not two");

  const summary = await assistant.loadBarnBillingSummary(stable);
  const overdueAda = summary.overdueClients.find((row) => row.name === "Ada Lovelace");
  assert.ok(overdueAda, JSON.stringify(summary.overdueClients));
  assert.equal(overdueAda.daysLate, 1);
  assert.deepEqual(overdueAda.invoices, ["BR-LATE"]);

  const asked = await call("/api/workspace/billing/assistant/chat", { method: "POST", body: { message: "Who owes me money?" } });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /BR-DUE/);
  assert.match(asked.data.reply, /not yet due/);
  assert.doesNotMatch(asked.data.reply, /BR-DUE[^\n]*days late/);
});
