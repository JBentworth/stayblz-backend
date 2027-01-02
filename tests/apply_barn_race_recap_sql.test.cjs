const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, recapReady, APPLY } = require("../scripts/apply-barn-race-recap-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the barn race recap migration", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.equal(APPLY[0], "202701080007_barn_race_recap.sql");
  assert.throws(() => filesFor("rollback"), /apply/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
});

test("schema checks require the race recap table", () => {
  assertChecks([{ detail: "barn_race_recaps" }]);
  assert.throws(() => assertChecks([]), /barn_race_recaps/);
  assert.equal(recapReady([{ detail: "barn_race_recaps" }]), true);
});

test("the race recap migration workflow runs on the migration paths and stays manual too", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-barn-race-recap-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /push:/);
  assert.match(text, /migrations\/202701080007_barn_race_recap\.sql/);
  assert.match(text, /migrations\/202701080007_barn_race_recap\.apply/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.equal(text.includes('echo "$DATABASE_URL"'), false);
  assert.equal(fs.existsSync(path.join(dir, "202701080007_barn_race_recap.down.sql")), true);
});
