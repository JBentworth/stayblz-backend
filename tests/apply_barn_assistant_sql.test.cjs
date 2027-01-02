// The Anna-migration runner accepts only the listed apply files, or the down files in reverse.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-barn-assistant-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the Anna migrations in order, and rollback runs the down files in reverse", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202612290021_barn_assistant.sql");
  assert.equal(APPLY[APPLY.length - 1], "202612290028_billing_authorizations.sql");
  assert.equal(ROLLBACK[0], "202612290028_billing_authorizations.down.sql");
  assert.equal(ROLLBACK[ROLLBACK.length - 1], "202612290021_barn_assistant.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", filesFor("rollback").map((name) => path.join(dir, name))), /021/);
});

test("schema checks require the Anna tables after apply and none after rollback", () => {
  const tables = [
    "barn_assistant_actions",
    "barn_assistant_audit",
    "barn_assistant_messages",
    "barn_assistant_setup",
    "barn_assistant_threads",
    "barn_assistant_usage",
    "barn_billing_schedules",
    "barn_day_rates",
    "barn_horse_status_events",
    "barn_late_fee_applied",
    "barn_late_fee_rules",
    "billing_charge_receipts",
    "quickbooks_connections",
    "quickbooks_import_batches",
    "quickbooks_import_rows",
    "quickbooks_oauth_states",
    "user_billing_consents",
  ].map((table_name) => ({ table_name }));
  assertChecks("apply", tables);
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", []), /Anna assistant tables/);
  assert.throws(() => assertChecks("rollback", tables), /gone/);
});

test("the Anna apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-barn-assistant-migrations.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202612290021_barn_assistant\.sql/);
  assert.match(text, /202612290022_barn_assistant_schedules\.sql/);
  assert.match(text, /202612290023_barn_assistant_setup\.sql/);
  assert.match(text, /202612290024_quickbooks_import\.sql/);
  assert.match(text, /202612290025_barn_day_rates\.sql/);
  assert.match(text, /202612290026_barn_passthrough\.sql/);
  assert.match(text, /202612290027_barn_late_fees\.sql/);
  assert.match(text, /202612290028_billing_authorizations\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
});
