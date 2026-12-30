const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, APPLY, ROLLBACK } = require("../scripts/apply-payment-reminders-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the payment reminders migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701080002_ai_payment_reminders.sql");
  assert.equal(APPLY[1], "202701080003_ai_payment_reminder_rules.sql");
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("the payment reminders apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-payment-reminders-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701080002_ai_payment_reminders/);
});
