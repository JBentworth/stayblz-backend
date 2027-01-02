const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-account-deletion-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the account deletion migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701050001_account_deletion.sql");
  assert.equal(ROLLBACK[0], "202701050001_account_deletion.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("schema checks require close_own_account after apply, and none after rollback", () => {
  assertChecks("apply", [{ detail: "function close_own_account" }]);
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", []), /close_own_account/);
  assert.throws(() => assertChecks("rollback", [{ detail: "function close_own_account" }]), /gone/);
});

test("the account deletion apply and flag workflows are manual and do not run on push", () => {
  const archived = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows", "apply-account-deletion-migration.yml"), "utf8");
  assert.match(archived, /workflow_dispatch/);
  assert.equal(archived.includes("push:"), false, "apply-account-deletion-migration.yml");
  for (const file of [
    "account-deletion-flag-on.yml",
    "account-deletion-flag-off.yml",
  ]) {
    const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows", file), "utf8");
    assert.match(text, /workflow_dispatch/);
    assert.equal(text.includes("push:"), false, file);
  }
});
