// The barn texting runner accepts only the three apply files, or the three down files in reverse order.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-barn-sms-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs 008 then 009 then 010, and rollback runs the down files in reverse", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701010008_barn_sms_setup.sql");
  assert.equal(APPLY[2], "202701010010_barn_sms_review.sql");
  assert.equal(ROLLBACK[0], "202701010010_barn_sms_review.down.sql");
  assert.equal(ROLLBACK[2], "202701010008_barn_sms_setup.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("schema checks require the barn texting tables and row level security after apply", () => {
  const tables = ["barn_sms_consents", "barn_sms_opt_in_links", "barn_sms_registrations", "sms_number_purchases"];
  assertChecks("apply", [...tables.map((detail) => ({ item: "table", detail })), ...tables.map((detail) => ({ item: "rls", detail }))]);
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", tables.map((detail) => ({ item: "table", detail }))), /row level security/);
});
