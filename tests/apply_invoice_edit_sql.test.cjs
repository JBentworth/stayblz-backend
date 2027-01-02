// The invoice edit migration runner accepts only the listed apply file, or the down file,
// and checks that the edit functions exist after apply and that save/pay_start stay.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, FUNCTIONS, KEPT } = require("../scripts/apply-invoice-edit-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");
const rows = (names) => names.map((name) => ({ detail: name }));

test("apply runs the invoice edit migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701060001_billing_invoice_edit.sql");
  assert.equal(ROLLBACK[0], "202701060001_billing_invoice_edit.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", [path.join(dir, "202701060001_billing_invoice_edit.down.sql")]), /202701060001/);
});

test("schema checks require the edit functions after apply, and keep save and pay_start", () => {
  assert.equal(FUNCTIONS.length, 2);
  assertChecks("apply", rows([...FUNCTIONS, ...KEPT]));
  assertChecks("rollback", rows(KEPT));
  assert.throws(() => assertChecks("apply", rows(KEPT)), /edit functions/);
  assert.throws(() => assertChecks("rollback", rows([...FUNCTIONS, ...KEPT])), /gone/);
});

test("the invoice edit apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-invoice-edit-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701060001_billing_invoice_edit\.sql/);
  assert.match(text, /202701060001_billing_invoice_edit\.down\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
});
