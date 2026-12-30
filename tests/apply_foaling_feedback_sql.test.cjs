const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, APPLY, ROLLBACK } = require("../scripts/apply-foaling-feedback-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the foaling feedback migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701080007_foaling_feedback.sql");
  assert.equal(ROLLBACK[0], "202701080007_foaling_feedback.down.sql");
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("the foaling feedback apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-foaling-feedback-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701080007_foaling_feedback/);
});
