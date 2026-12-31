const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BARN_ASSISTANT;

const fees = require("../dist/lib/barnLateFees");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const clientA = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, token, stableA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  await db.query("insert into billing_clients(id, stable_id, name, email, created_by) values ($1, $2, 'Ada', 'ada@example.test', $3)", [clientA, stableA, ann]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-1', $2, 50000, 0, '2026-11-01', '{"name":"Ada"}')`,
    [stableA, clientA],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  delete process.env.FEATURE_BARN_ASSISTANT;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Stayblz-Stable": stableA },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("late fee math is flat or percent", () => {
  assert.equal(fees.feeCents(50000, { kind: "flat", amount_cents: 2500 }), 2500);
  assert.equal(fees.feeCents(50000, { kind: "percent", percent_bps: 500 }), 2500);
});

test("late fees stay hidden, then wait for approval and create a separate line", async () => {
  assert.equal((await call("/api/workspace/billing/late-fees")).status, 404);
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const saved = await call("/api/workspace/billing/late-fees", { method: "POST", body: { confirm: true, kind: "flat", amountCents: 2500, graceDays: 5, standingRule: false } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const blocked = await call("/api/workspace/billing/late-fees/apply", { method: "POST", body: {} });
  assert.equal(blocked.status, 400);
  const applied = await call("/api/workspace/billing/late-fees/apply", { method: "POST", body: { confirm: true } });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  assert.equal(applied.data.created.length, 1);
  const lines = await db.query("select category, description from billing_invoice_lines where invoice_id=$1", [applied.data.created[0].feeInvoiceId]);
  assert.equal(lines.rows[0].category, "late_fee");
  assert.match(lines.rows[0].description, /Late fee/);
  const again = await call("/api/workspace/billing/late-fees/apply", { method: "POST", body: { confirm: true } });
  assert.equal(again.data.created.length, 0);
});

test("a late fee can go on the client's next draft invoice", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const draft = await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, client_id, total_cents, amount_paid_cents, bill_to)
     values ('stable', $1, 'stable', 'draft', $2, 1000, 0, '{"name":"Ada"}') returning id`,
    [stableA, clientA],
  );
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
     values ($1, 0, 'board', 'December board', 1, 1000, 1000)`,
    [draft.rows[0].id],
  );
  await db.query("delete from barn_late_fee_applied where stable_id=$1", [stableA]);
  const applied = await call("/api/workspace/billing/late-fees/apply", { method: "POST", body: { confirm: true, placement: "next_invoice" } });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  assert.equal(applied.data.created.length, 1);
  assert.equal(applied.data.created[0].feeInvoiceId, draft.rows[0].id);
  const lines = await db.query("select category, description from billing_invoice_lines where invoice_id=$1 order by position", [draft.rows[0].id]);
  assert.equal(lines.rows.length, 2);
  assert.equal(lines.rows[1].category, "late_fee");
});

test("a standing late-fee rule still refuses an unconfirmed apply", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const saved = await call("/api/workspace/billing/late-fees", {
    method: "POST",
    body: { confirm: true, kind: "flat", amountCents: 2500, graceDays: 5, standingRule: true },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const blocked = await call("/api/workspace/billing/late-fees/apply", { method: "POST", body: {} });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.data.code, "confirm_required");
});
