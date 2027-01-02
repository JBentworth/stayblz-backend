const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, splitReady, APPLY } = require("../scripts/apply-barn-split-rules-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the barn split rules migration", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.equal(APPLY[0], "202701090002_barn_split_rules.sql");
  assert.throws(() => filesFor("rollback"), /apply/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
});

test("schema checks require the split rules tables", () => {
  assertChecks([{ detail: "barn_charge_split_rules" }, { detail: "barn_horse_share_changes" }]);
  assert.throws(() => assertChecks([{ detail: "barn_horse_share_changes" }]), /barn_charge_split_rules/);
  assert.equal(splitReady([{ detail: "barn_charge_split_rules" }, { detail: "barn_horse_share_changes" }]), true);
});

test("the split rules migration workflow runs on the migration paths and stays manual too", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-barn-split-rules-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /push:/);
  assert.match(text, /migrations\/202701090002_barn_split_rules\.sql/);
  assert.match(text, /migrations\/202701090002_barn_split_rules\.apply/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.equal(text.includes('echo "$DATABASE_URL"'), false);
  assert.equal(fs.existsSync(path.join(dir, "202701090002_barn_split_rules.down.sql")), true);
});
