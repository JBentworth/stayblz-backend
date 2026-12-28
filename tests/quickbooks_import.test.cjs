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

test("pasted Google Sheets TSV, barn headers, title rows, Excel dates, quoted line breaks, duplicates, balances, status, and mapping", () => {
  const tsv = parse.parseQuickbooksCsv("Invoice #\tOwner\tHorse\tOpen Balance\tStatus\nSB-1\tAda Archer\tGolden Gate\t125.00\tOpen\n");
  assert.equal(tsv.delimiter, "\t");
  assert.equal(tsv.invoices[0].number, "SB-1");
  assert.equal(tsv.invoices[0].clientName, "Ada Archer");
  assert.equal(tsv.invoices[0].horseName, "Golden Gate");
  assert.equal(tsv.invoices[0].balanceCents, 12500);

  const sheets = parse.parseQuickbooksCsv("Invoice #,Owner,Horse,Open Balance,Status\nSB-2,Bea Cole,Night Watch,80.50,Open\n");
  assert.equal(sheets.invoices[0].number, "SB-2");
  assert.equal(sheets.invoices[0].clientName, "Bea Cole");
  assert.equal(sheets.invoices[0].horseName, "Night Watch");
  assert.equal(sheets.invoices[0].balanceCents, 8050);

  const titled = parse.parseQuickbooksCsv("Stayblz Barn\nInvoice List\nJanuary 1 - December 31, 2026\n\nCustomer,Num,Amount,Due Date\nAda,QB-9,500.00,2026-11-01\n");
  assert.equal(titled.invoices[0].number, "QB-9");
  assert.equal(titled.invoices[0].balanceCents, 50000);

  assert.equal(parse.isoDay("46356"), "2026-11-30");
  const excel = parse.parseQuickbooksCsv("Invoice #,Owner,Invoice Date,Amount\nSB-3,Ada,46356,40.00\n");
  assert.equal(excel.invoices[0].issuedOn, "2026-11-30");

  const quoted = parse.parseQuickbooksCsv('Invoice #,Owner,Memo,Amount\nSB-4,Ada,"Board for November\nIncludes hay",90.00\nSB-5,Bea,Farrier,30.00\n');
  assert.equal(quoted.invoices.length, 2);
  assert.equal(quoted.invoices[0].memo, "Board for November\nIncludes hay");
  assert.equal(quoted.invoices[1].number, "SB-5");

  const dupes = parse.parseQuickbooksCsv("Invoice #,Owner,Open Balance\nSB-6,Ada,100.00\nSB-6,Ada,100.00\nSB-7,Bea,50.00\n");
  assert.equal(dupes.invoices.length, 2);
  assert.ok(dupes.duplicates.includes("SB-6"));
  assert.equal(dupes.invoices.reduce((sum, row) => sum + row.balanceCents, 0), 15000);

  const partial = parse.parseQuickbooksCsv("Invoice #,Owner,Amount,Open Balance\nSB-8,Ada,500.00,200.00\n");
  assert.equal(partial.invoices[0].totalCents, 50000);
  assert.equal(partial.invoices[0].balanceCents, 20000);

  const paid = parse.parseQuickbooksCsv("Invoice #,Owner,Amount,Open Balance,Status\nSB-9,Ada,500.00,500.00,Paid\n");
  assert.equal(paid.invoices[0].balanceCents, 0);
  assert.equal(paid.invoices[0].status, "paid");
  assert.match(parse.previewSummary(paid), /\$0\.00 outstanding/);

  const mapped = parse.parseQuickbooksCsv("Col A,Col B,Col C\nSB-10,Ada,75.00\n", { "Col A": "invoiceNumber", "Col B": "clientName", 2: "openBalance" });
  assert.equal(mapped.invoices[0].number, "SB-10");
  assert.equal(mapped.invoices[0].clientName, "Ada");
  assert.equal(mapped.invoices[0].balanceCents, 7500);

  const unread = parse.parseQuickbooksCsv("Invoice #,Owner,Amount\n,Ada,10.00\nSB-11,,10.00\nSB-12,Ada,nope\n");
  assert.equal(unread.invoices.length, 0);
  assert.equal(unread.skipped.length, 3);
  assert.match(unread.skipped[0], /Row \d+:/);
});

test("GET /status reports onlineConfigured false when Intuit env vars are missing, and the CSV template downloads", async () => {
  process.env.FEATURE_QUICKBOOKS_IMPORT = "on";
  delete process.env.QUICKBOOKS_CLIENT_ID;
  delete process.env.QUICKBOOKS_CLIENT_SECRET;
  delete process.env.QUICKBOOKS_TOKEN_ENC_KEY;
  const status = await call("/api/workspace/billing/quickbooks/status");
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.onlineConfigured, false);
  const template = await fetch(origin + "/api/workspace/billing/quickbooks/template.csv", {
    headers: { Authorization: "Bearer " + token, "X-Stayblz-Stable": stableA },
  });
  const csv = await template.text();
  assert.equal(template.status, 200);
  assert.match(template.headers.get("content-type") || "", /text\/csv/);
  assert.match(csv, /^Invoice #,Owner,Horse,Invoice Date,Due Date,Service Period Start,Service Period End,Amount,Open Balance,Status,Memo/m);
  assert.match(csv, /SB-1001,Ada Archer,Golden Gate/);
});

test("preview accepts pasted text and mapping, matches existing barn clients and horses, and records invoice number clashes", async () => {
  process.env.FEATURE_QUICKBOOKS_IMPORT = "on";
  const client = (await db.query("insert into billing_clients(stable_id, name, created_by) values ($1, 'Ada Archer', $2) returning id", [stableA, ann])).rows[0];
  const horse = (await db.query("insert into member_horses(stable_id, inventory, tracking, created_by) values ($1, $2, '{}', $3) returning id", [stableA, { horseName: "Golden Gate" }, ann])).rows[0];
  const preview = await call("/api/workspace/billing/quickbooks/preview", {
    method: "POST",
    body: {
      text: "Invoice #\tOwner\tHorse\tAmount\tOpen Balance\tStatus\nSB-MATCH\tAda Archer\tGolden Gate\t500.00\t200.00\tOpen\nSB-PAID\tAda Archer\tGolden Gate\t80.00\t0.00\tPaid\n",
      mapping: { "Invoice #": "invoiceNumber", Owner: "clientName", Horse: "horseName", Amount: "amount", "Open Balance": "openBalance", Status: "status" },
    },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.preview.headers[0], "Invoice #");
  assert.equal(preview.data.preview.mapping.invoiceNumber, "Invoice #");
  const imported = await call("/api/workspace/billing/quickbooks/import", { method: "POST", body: { batchId: preview.data.batchId, confirm: true } });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  const invoices = await db.query("select number, status, client_id, amount_paid_cents, total_cents, memo from billing_invoices where stable_id=$1 and number in ('SB-MATCH','SB-PAID') order by number", [stableA]);
  assert.equal(invoices.rows.length, 2);
  assert.equal(invoices.rows[0].number, "SB-MATCH");
  assert.equal(invoices.rows[0].status, "open");
  assert.equal(invoices.rows[0].client_id, client.id);
  assert.equal(Number(invoices.rows[0].amount_paid_cents), 30000);
  assert.match(invoices.rows[0].memo, /Not sent/);
  assert.equal(invoices.rows[1].status, "paid");
  assert.equal(Number(invoices.rows[1].amount_paid_cents), 8000);
  const clients = await db.query("select count(*)::int as n from billing_clients where stable_id=$1 and lower(name)='ada archer'", [stableA]);
  const horses = await db.query("select count(*)::int as n from member_horses where stable_id=$1 and inventory->>'horseName'='Golden Gate'", [stableA]);
  assert.equal(clients.rows[0].n, 1);
  assert.equal(horses.rows[0].n, 1);
  const line = await db.query("select horse_id from billing_invoice_lines where invoice_id=(select id from billing_invoices where stable_id=$1 and number='SB-MATCH')", [stableA]);
  assert.equal(line.rows[0].horse_id, horse.id);

  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, total_cents, amount_paid_cents, bill_to)
     values ('stable', $1, 'stable', 'open', 'SB-CLASH', 1000, 0, '{"name":"Ada Archer"}')`,
    [stableA],
  );
  const clashPreview = await call("/api/workspace/billing/quickbooks/preview", {
    method: "POST",
    body: { source: "desktop", filename: "clash.csv", body: "Invoice #,Owner,Amount\nSB-CLASH,Ada Archer,10.00\n" },
  });
  const clashImport = await call("/api/workspace/billing/quickbooks/import", { method: "POST", body: { batchId: clashPreview.data.batchId, confirm: true } });
  assert.equal(clashImport.status, 200, JSON.stringify(clashImport.data));
  assert.ok((clashImport.data.conflicts || []).some((row) => /SB-CLASH/.test(row)));
  const clashCount = await db.query("select count(*)::int as n from billing_invoices where stable_id=$1 and number='SB-CLASH'", [stableA]);
  assert.equal(clashCount.rows[0].n, 1);
});

test("QuickBooks preview accepts a body over 32 KB while other routes keep the small JSON cap", async () => {
  process.env.FEATURE_QUICKBOOKS_IMPORT = "on";
  const rows = ["Invoice #,Owner,Amount,Memo"];
  for (let i = 0; i < 1200; i++) rows.push(`BIG-${i},Ada Archer,10.00,Imported barn invoice row ${i} with extra memo text`);
  const body = rows.join("\n");
  assert.ok(Buffer.byteLength(JSON.stringify({ source: "desktop", filename: "big.csv", body })) > 32 * 1024);
  const preview = await call("/api/workspace/billing/quickbooks/preview", {
    method: "POST",
    body: { source: "desktop", filename: "big.csv", body },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.preview.invoices.length, 1200);
  const blocked = await fetch(origin + "/api/workspace/billing/quickbooks/import", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Stayblz-Stable": stableA },
    body: JSON.stringify({ batchId: preview.data.batchId, confirm: true, pad: "x".repeat(40_000) }),
  });
  assert.equal(blocked.status, 413);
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
