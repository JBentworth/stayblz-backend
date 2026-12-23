const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { statementsOf } = require("../scripts/apply-claim-game-sql.cjs");
const {
  CHECK_SQL,
  EXPECTED_INDEXES,
  MIGRATION,
  assertChecks,
  assertMigration,
  run,
} = require("../scripts/apply-search-name-trgm-sql.cjs");

const root = path.join(__dirname, "..");
const file = path.join(root, "migrations", MIGRATION);

test("the trigram migration runner applies only that file and checks the indexes", async () => {
  const statements = statementsOf(fs.readFileSync(file, "utf8"));
  assert.match(statements[0], /\bbegin$/);
  assert.equal(statements[statements.length - 1], "commit");
  assert.throws(() => assertMigration("migrations/other.sql"), /only applies/);
  const rows = [
    { item: "extension", detail: "pg_trgm" },
    ...EXPECTED_INDEXES.map((detail) => ({ item: "index", detail })),
  ];
  const lines = [];
  await run(file, {
    async query(sql) {
      if (sql === CHECK_SQL) return { rows };
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  assert.equal(lines.includes("Applied " + MIGRATION), true);
  assert.equal(lines.includes("Search trigram schema after:"), true);
  assert.equal(lines.some((line) => line.includes("stayblz_horses_horse_name_trgm")), true);
  assertChecks(rows);
  const refused = spawnSync(process.execPath, [path.join(root, "scripts", "apply-search-name-trgm-sql.cjs"), file], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "" },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /DATABASE_URL is not set/);
});

test("the trigram migration workflow is manual and does not reload the API", () => {
  const text = fs.readFileSync(path.join(root, ".github/workflows/apply-search-name-trgm-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /\n\s+push:/);
  assert.doesNotMatch(text, /\bpsql\b/);
  assert.doesNotMatch(text, /git reset/);
  assert.doesNotMatch(text, /git fetch/);
  assert.doesNotMatch(text, /\bpm2\b/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.match(text, /pg@8\.23\.1/);
  assert.match(text, /202612290017_search_name_trgm\.sql/);
  assert.match(text, /apply-search-name-trgm-sql/);
  assert.match(text, /does not print those values/);
});
