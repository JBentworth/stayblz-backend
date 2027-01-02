// The pre-race alerts migration runner accepts only the listed apply file, or the down file.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-pre-race-alerts-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the pre-race alerts migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202612300008_pre_race_alerts.sql");
  assert.equal(ROLLBACK[0], "202612300008_pre_race_alerts.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", filesFor("rollback").map((name) => path.join(dir, name))), /202612300008/);
});

test("schema checks require the receipts table, kinds, and claim function after apply and none after rollback", () => {
  const rows = [
    { item: "table", detail: "pre_race_broadcast_receipts" },
    { item: "kind", detail: "pre_race_community" },
    { item: "kind", detail: "pre_race_followed" },
    { item: "function", detail: "pre_race_broadcast_claim" },
  ];
  assertChecks("apply", rows);
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", []), /receipts table/);
  assert.throws(() => assertChecks("rollback", rows), /gone/);
});

test("the pre-race alerts apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-pre-race-alerts-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202612300008_pre_race_alerts\.sql/);
  assert.match(text, /202612300008_pre_race_alerts\.down\.sql/);
});

test("the pre-race alerts toggle workflow is manual and prints only on/off flag state", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/toggle-pre-race-alerts.yml"), "utf8");
  assert.match(text, /name: Toggle pre-race alerts/);
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /ALERT_PRE_RACE/);
  assert.match(text, /ALERT_PRE_RACE_BROADCAST/);
  assert.match(text, /fork_mode/);
  assert.match(text, /instances/);
  assert.equal(text.includes("cat .env"), false);
  assert.equal(/echo "\$val"/.test(text), false);
});
