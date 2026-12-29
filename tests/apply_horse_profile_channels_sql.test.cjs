// The horse profile replay channels migration runner accepts only the listed apply files, or the down files,
// and checks the schema after apply and rollback.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, EXPECTED_APPLY, EXPECTED_GONE } = require("../scripts/apply-horse-profile-channels-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");
const rows = (details) => details.map((detail) => ({ detail }));

test("apply runs the horse profile replay channels migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("schema checks require the horse profile replay channels objects after apply, and none of the rolled-back objects after rollback", () => {
  assertChecks("apply", rows(EXPECTED_APPLY));
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", []), /schema/);
  assert.throws(() => assertChecks("rollback", rows(EXPECTED_GONE)), /gone/);
});

test("the horse profile replay channels apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-horse-profile-channels-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  for (const name of APPLY.concat(ROLLBACK)) assert.match(text, new RegExp(name.replace(/\./g, "\\.")));
  assert.match(text, /sxeienenawvnysnrtgyd/);
});
