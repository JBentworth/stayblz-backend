const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { statementsOf } = require("../scripts/apply-claim-game-sql.cjs");
const {
  CHECK_SQL,
  EXPECTED_COLUMNS,
  EXPECTED_INDEXES,
  MIGRATIONS,
  assertChecks,
  assertMigrations,
  run,
} = require("../scripts/apply-search-upcoming-entries-sql.cjs");

const root = path.join(__dirname, "..");
const files = MIGRATIONS.map((name) => path.join(root, "migrations", name));

test("the search migration runner applies both files and checks the horse table", async () => {
  for (const file of files) {
    const statements = statementsOf(fs.readFileSync(file, "utf8"));
    assert.match(statements[0], /\bbegin$/);
    assert.equal(statements[statements.length - 1], "commit");
  }
  assert.throws(() => assertMigrations(["migrations/other.sql"]), /only applies/);
  const seen = [];
  const rows = [
    { item: "count", detail: "stayblz_horses=0" },
    { item: "rls", detail: "on" },
    { item: "table", detail: "stayblz_horses" },
    ...EXPECTED_COLUMNS.map((detail) => ({ item: "column", detail })),
    ...EXPECTED_INDEXES.map((detail) => ({ item: "index", detail })),
  ];
  const lines = [];
  await run(files, {
    async query(sql) {
      seen.push(sql);
      if (sql === CHECK_SQL) return { rows };
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  assert.equal(lines.includes("Applied 202612290015_search_upcoming_entries.sql"), true);
  assert.equal(lines.includes("Applied 202612290016_stayblz_horses.sql"), true);
  assert.equal(lines.includes("Search schema after:"), true);
  assertChecks(rows);
  const refused = spawnSync(process.execPath, [path.join(root, "scripts", "apply-search-upcoming-entries-sql.cjs"), ...files], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "" },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /DATABASE_URL is not set/);
});

test("the search migration workflow runs on push and does not reload the API", () => {
  const text = fs.readFileSync(path.join(root, ".github/archived-workflows/apply-search-upcoming-entries-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.match(text, /\n\s+push:/);
  assert.doesNotMatch(text, /\bpsql\b/);
  assert.doesNotMatch(text, /git reset/);
  assert.doesNotMatch(text, /\bpm2\b/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.match(text, /202612290015_search_upcoming_entries\.sql/);
  assert.match(text, /202612290016_stayblz_horses\.sql/);
});
