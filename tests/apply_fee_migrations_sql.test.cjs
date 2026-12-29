// The fee-migration runner accepts only the two apply files, or the two down files in reverse order.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, CHECK_SQL } = require("../scripts/apply-fee-migrations-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs 019 then 020, and rollback runs the down files in reverse", () => {
  assert.deepEqual(filesFor("apply"), ["202612290019_refund_platform_fee.sql", "202612290020_card_surcharge.sql"]);
  assert.deepEqual(filesFor("rollback"), ["202612290020_card_surcharge.down.sql", "202612290019_refund_platform_fee.down.sql"]);
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", filesFor("rollback").map((name) => path.join(dir, name))), /019/);
});

test("schema checks require the surcharge columns after apply and none after rollback", () => {
  const functions = ["billing_pay_finish", "billing_pay_start", "billing_payment_json", "billing_refund_finish"].map((detail) => ({ item: "function", detail }));
  const columns = ["billing_merchants.pass_card_fees", "billing_payments.platform_fee_cents", "billing_payments.surcharge_cents"].map((detail) => ({ item: "column", detail }));
  assertChecks("apply", [...functions, ...columns]);
  assertChecks("rollback", functions);
  assert.throws(() => assertChecks("apply", functions), /surcharge columns/);
  assert.throws(() => assertChecks("rollback", [...functions, ...columns]), /gone/);
});

test("post-apply checks accept an overloaded billing_pay_start and CHECK_SQL deduplicates function names", () => {
  assert.match(CHECK_SQL, /SELECT DISTINCT 'function', p\.proname/);
  const functions = ["billing_pay_finish", "billing_pay_start", "billing_pay_start", "billing_payment_json", "billing_refund_finish"].map((detail) => ({ item: "function", detail }));
  const columns = ["billing_merchants.pass_card_fees", "billing_payments.platform_fee_cents", "billing_payments.surcharge_cents"].map((detail) => ({ item: "column", detail }));
  assertChecks("apply", [...functions, ...columns]);
  assertChecks("rollback", functions);
});
