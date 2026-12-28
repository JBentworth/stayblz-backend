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

test("IIF invoices and payments are parsed, and unsupported TRNS rows are reported", () => {
  const preview = parse.parseQuickbooksIif([
    "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM",
    "TRNS\t11\tINVOICE\t11/01/2026\tAccounts Receivable\tAda\t500.00\tQB-9",
    "SPL\t12\tINVOICE\t11/01/2026\tBoard\tAda\t-500.00\tQB-9",
    "ENDTRNS",
    "TRNS\t21\tPAYMENT\t11/02/2026\tUndeposited Funds\tAda\t100.00\tQB-9",
    "ENDTRNS",
    "TRNS\t31\tCHECK\t11/03/2026\tChecking\tVendor\t20.00\t1001",
    "ENDTRNS",
  ].join("\n"));
  assert.equal(preview.invoices[0].number, "QB-9");
  assert.equal(preview.invoices[0].totalCents, 50000);
  assert.equal(preview.payments[0].amountCents, 10000);
  assert.equal(preview.payments[0].invoiceNumber, "QB-9");
  assert.ok(preview.skipped.some((row) => row.includes("CHECK")));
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
  const blockedUndo = await call("/api/workspace/billing/quickbooks/undo", { method: "POST", body: { batchId: preview.data.batchId } });
  assert.equal(blockedUndo.status, 400);
  const undone = await call("/api/workspace/billing/quickbooks/undo", { method: "POST", body: { batchId: preview.data.batchId, confirm: true } });
  assert.equal(undone.status, 200);
  const left = await db.query("select count(*)::int as n from billing_invoices where stable_id=$1", [stableA]);
  assert.equal(left.rows[0].n, 0);
});

test("QuickBooks callback works without X-Stayblz-Stable and rejects a reused state", async () => {
  process.env.FEATURE_QUICKBOOKS_IMPORT = "on";
  await db.query(
    "insert into quickbooks_oauth_states(state, stable_id, user_id, expires_at) values ('callback-state', $1, $2, now() + interval '10 minutes')",
    [stableA, ann],
  );
  const response = await fetch(origin + "/api/workspace/billing/quickbooks/callback?code=abc&state=callback-state&realmId=123", {
    headers: { Authorization: "Bearer " + token },
    redirect: "manual",
  });
  const data = await response.json().catch(() => null);
  assert.notEqual(response.status, 403, JSON.stringify(data));
  assert.notEqual(data?.code, "stable_required");
  assert.equal(response.status, 503);
  const again = await fetch(origin + "/api/workspace/billing/quickbooks/callback?code=abc&state=callback-state&realmId=123", {
    headers: { Authorization: "Bearer " + token },
    redirect: "manual",
  });
  assert.equal(again.status, 400);
});

test("an imported QuickBooks payment uses the barn mode and the billing ledger", async () => {
  process.env.FEATURE_QUICKBOOKS_IMPORT = "on";
  await db.query(
    `insert into billing_merchants(stable_id, status, legal_name, business_type, email, statement_name, invoice_prefix, terms_accepted_at, terms_accepted_by, test, charges_enabled)
     values ($1, 'active', 'Barn A', 'company', 'office@example.test', 'BARN A', 'BA', now(), $2, false, false)`,
    [stableA, ann],
  );
  const invoicePreview = await call("/api/workspace/billing/quickbooks/preview", {
    method: "POST",
    body: { source: "desktop", filename: "invoices.csv", body: "Customer,Num,Amount,Due Date\nAda,QB-PAY,200.00,2026-11-01\n" },
  });
  assert.equal(invoicePreview.status, 200, JSON.stringify(invoicePreview.data));
  const invoiceImport = await call("/api/workspace/billing/quickbooks/import", { method: "POST", body: { batchId: invoicePreview.data.batchId, confirm: true } });
  assert.equal(invoiceImport.status, 200, JSON.stringify(invoiceImport.data));
  const preview = await call("/api/workspace/billing/quickbooks/preview", {
    method: "POST",
    body: { source: "desktop", filename: "payments.csv", body: "Customer,Payment,Amount,Date,Num\nAda,yes,50.00,11/02/2026,QB-PAY\n" },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const imported = await call("/api/workspace/billing/quickbooks/import", { method: "POST", body: { batchId: preview.data.batchId, confirm: true } });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  const invoice = await db.query("select id, amount_paid_cents, status from billing_invoices where stable_id=$1 and number='QB-PAY'", [stableA]);
  assert.equal(Number(invoice.rows[0].amount_paid_cents), 5000);
  const payment = await db.query("select test, status, channel, amount_cents from billing_payments where invoice_id=$1", [invoice.rows[0].id]);
  assert.equal(payment.rows.length, 1);
  assert.equal(payment.rows[0].test, false);
  assert.equal(payment.rows[0].status, "succeeded");
  assert.equal(payment.rows[0].channel, "offline");
  assert.equal(Number(payment.rows[0].amount_cents), 5000);
});
