const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_QUICKBOOKS_IMPORT;

const parse = require("../dist/lib/quickbooksParse");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  delete process.env.FEATURE_QUICKBOOKS_IMPORT;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Stayblz-Stable": stableA },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("Desktop CSV maps customers, horse sub-customers, and open invoices", () => {
  const preview = parse.parseQuickbooksCsv("Customer,Parent,Email\nAda,,ada@example.test\nGolden Gate,Ada,\n");
  assert.equal(preview.clients[0].name, "Ada");
  assert.equal(preview.horses[0].name, "Golden Gate");
  const invoices = parse.parseQuickbooksCsv("Customer,Num,Amount,Due Date\nAda,QB-9,500.00,2026-11-01\n");
  assert.equal(invoices.invoices[0].number, "QB-9");
  assert.equal(invoices.invoices[0].balanceCents, 50000);
  assert.match(parse.previewSummary(invoices), /1 clients|0 clients/);
  const items = parse.parseQuickbooksCsv("Item,Price\nMonthly board,800.00\n");
  assert.equal(items.items[0].name, "Monthly board");
  assert.equal(items.items[0].rateCents, 80000);
  const pays = parse.parseQuickbooksCsv("Customer,Payment,Amount,Date,Num\nAda,yes,100.00,11/02/2026,QB-9\n");
  assert.equal(pays.payments[0].amountCents, 10000);
  assert.equal(pays.payments[0].paidOn, "2026-11-02");
});

test("QuickBooks import stays hidden until the flag is on, then imports and undoes a Desktop file", async () => {
  assert.equal((await call("/api/workspace/billing/quickbooks/preview", { method: "POST", body: { source: "desktop", filename: "customers.csv", body: "Customer,Email\nAda,ada@example.test\n" } })).status, 404);
  process.env.FEATURE_QUICKBOOKS_IMPORT = "on";
  const preview = await call("/api/workspace/billing/quickbooks/preview", {
    method: "POST",
    body: {
      source: "desktop",
      filename: "export.csv",
      body: "Customer,Num,Amount,Due Date\nAda,QB-9,500.00,2026-11-01\n",
    },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.match(preview.data.summary, /outstanding/);
  const blocked = await call("/api/workspace/billing/quickbooks/import", { method: "POST", body: { batchId: preview.data.batchId } });
  assert.equal(blocked.status, 400);
  const imported = await call("/api/workspace/billing/quickbooks/import", { method: "POST", body: { batchId: preview.data.batchId, confirm: true } });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  const again = await call("/api/workspace/billing/quickbooks/import", { method: "POST", body: { batchId: preview.data.batchId, confirm: true } });
  assert.equal(again.data.alreadyImported, true);
  const invoices = await db.query("select number, status, memo from billing_invoices where stable_id=$1", [stableA]);
  assert.equal(invoices.rows[0].number, "QB-9");
  assert.equal(invoices.rows[0].status, "open");
  assert.match(invoices.rows[0].memo, /Not sent/);
  const undone = await call("/api/workspace/billing/quickbooks/undo", { method: "POST", body: { batchId: preview.data.batchId } });
  assert.equal(undone.status, 200);
  const left = await db.query("select count(*)::int as n from billing_invoices where stable_id=$1", [stableA]);
  assert.equal(left.rows[0].n, 0);
});
