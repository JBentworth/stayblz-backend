// The legacy pay-token runner accepts only the apply file, or the down file,
// and checks that the alias column exists after apply and is gone after rollback.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-legacy-pay-token-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");
const functions = ["billing_by_token", "billing_invoice_send", "billing_invoice_void", "billing_pay_preview", "billing_pay_token_ok"].map((detail) => ({
  item: "function",
  detail,
}));

test("apply runs the legacy pay-token migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701070001_legacy_pay_token.sql");
  assert.equal(ROLLBACK[0], "202701070001_legacy_pay_token.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", [path.join(dir, "202701070001_legacy_pay_token.down.sql")]), /202701070001/);
});

test("schema checks require the alias column after apply, and keep send, void, and lookup", () => {
  assertChecks("apply", [...functions, { item: "column", detail: "billing_invoices.pay_token_legacy" }]);
  assertChecks("rollback", functions);
  assert.throws(() => assertChecks("apply", functions), /legacy pay token column/);
  assert.throws(() => assertChecks("rollback", [...functions, { item: "column", detail: "billing_invoices.pay_token_legacy" }]), /gone/);
});

test("the alias migration does not rewrite billing_invoice_send, and the apply workflow is manual", () => {
  const up = fs.readFileSync(path.join(dir, "202701070001_legacy_pay_token.sql"), "utf8");
  const down = fs.readFileSync(path.join(dir, "202701070001_legacy_pay_token.down.sql"), "utf8");
  assert.equal(/create or replace function public\.billing_invoice_send/.test(up), false);
  assert.match(up, /pay_token_legacy/);
  assert.match(down, /pay_token = pay_token_legacy/);
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-legacy-pay-token-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701070001_legacy_pay_token\.sql/);
  assert.match(text, /202701070001_legacy_pay_token\.down\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
});
