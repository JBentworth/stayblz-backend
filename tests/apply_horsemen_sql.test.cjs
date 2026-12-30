const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, APPLY, ROLLBACK } = require("../scripts/apply-horsemen-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the Horsemen hub migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701080004_horsemen_hub.sql");
  assert.equal(APPLY[1], "202701080005_horsemen_associations.sql");
  assert.equal(ROLLBACK[0], "202701080005_horsemen_associations.down.sql");
  assert.equal(ROLLBACK[1], "202701080004_horsemen_hub.down.sql");
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("the Horsemen hub apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-horsemen-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701080004_horsemen_hub/);
  assert.match(text, /202701080005_horsemen_associations/);
  assert.equal(text.includes("202701070007_horsemen_hub"), false);
  assert.equal(text.includes("202701080002_horsemen_associations"), false);
});
