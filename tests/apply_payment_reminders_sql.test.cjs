const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { filesFor, assertFiles, APPLY, ROLLBACK, run } = require("../scripts/apply-payment-reminders-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the payment reminders migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701080008_ai_payment_reminders.sql");
  assert.equal(APPLY[1], "202701080009_ai_payment_reminder_rules.sql");
  assert.equal(ROLLBACK[0], "202701080009_ai_payment_reminder_rules.down.sql");
  assert.equal(ROLLBACK[1], "202701080008_ai_payment_reminders.down.sql");
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("the payment reminders apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-payment-reminders-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701080008_ai_payment_reminders/);
  assert.match(text, /202701080009_ai_payment_reminder_rules/);
  assert.equal(text.includes("202701080002_ai_payment_reminders"), false);
  assert.equal(text.includes("202701080003_ai_payment_reminder_rules"), false);
});

test("payment reminder SQL can be applied and rolled back twice", async () => {
  const db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table public.billing_invoices (id uuid primary key);
  `);
  const client = {
    query: (sql) => db.query(sql),
  };
  const applyFiles = APPLY.map((name) => path.join(dir, name));
  const rollbackFiles = ROLLBACK.map((name) => path.join(dir, name));
  await run("apply", applyFiles, client, () => {});
  await run("apply", applyFiles, client, () => {});
  const columns = await db.query(`
    select column_name from information_schema.columns
    where table_schema = 'public' and table_name = 'billing_reminder_drafts' and column_name = 'invoice_id'
  `);
  assert.equal(columns.rows.length, 1);
  await run("rollback", rollbackFiles, client, () => {});
  await run("rollback", rollbackFiles, client, () => {});
  const tables = await db.query(`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_name like 'billing_reminder_%'
  `);
  assert.equal(tables.rows.length, 0);
  await db.close();
});
