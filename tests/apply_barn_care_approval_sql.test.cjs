const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, careReady, APPLY } = require("../scripts/apply-barn-care-approval-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the barn care approval migration", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.equal(APPLY[0], "202701080008_barn_care_approval.sql");
  assert.throws(() => filesFor("rollback"), /apply/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
});

test("schema checks require the care approval tables", () => {
  assertChecks([{ detail: "barn_care_approval_settings" }, { detail: "barn_care_approvals" }]);
  assert.throws(() => assertChecks([{ detail: "barn_care_approvals" }]), /barn_care_approval_settings/);
  assert.equal(careReady([{ detail: "barn_care_approval_settings" }, { detail: "barn_care_approvals" }]), true);
});

test("the care approval migration workflow runs on the migration paths and stays manual too", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-barn-care-approval-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /push:/);
  assert.match(text, /migrations\/202701080008_barn_care_approval\.sql/);
  assert.match(text, /migrations\/202701080008_barn_care_approval\.apply/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.equal(text.includes('echo "$DATABASE_URL"'), false);
  assert.equal(fs.existsSync(path.join(dir, "202701080008_barn_care_approval.down.sql")), true);
});
