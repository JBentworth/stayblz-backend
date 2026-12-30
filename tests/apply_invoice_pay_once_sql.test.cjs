// The pay-once migration runner accepts only the listed apply file, or the down file.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, FUNCTIONS, KEPT } = require("../scripts/apply-invoice-pay-once-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");
const rows = (names, payOnce = false) => names.map((name) => ({ detail: name, pay_once: name === "billing_pay_start" ? payOnce : false }));

test("apply runs the pay-once migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701070001_invoice_pay_once.sql");
  assert.equal(ROLLBACK[0], "202701070001_invoice_pay_once.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("schema checks require the pay-once start function after apply, and the previous start after rollback", () => {
  assert.equal(FUNCTIONS.length, 2);
  assertChecks("apply", rows([...FUNCTIONS, ...KEPT], true));
  assertChecks("rollback", rows([...FUNCTIONS, ...KEPT], false));
  assert.throws(() => assertChecks("apply", rows([...FUNCTIONS, ...KEPT], false)), /already-paid/);
  assert.throws(() => assertChecks("rollback", rows([...FUNCTIONS, ...KEPT], true)), /previous/);
});

test("the pay-once apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-invoice-pay-once-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701070001_invoice_pay_once\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
});
