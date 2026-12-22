const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { statementsOf } = require("../scripts/apply-claim-game-sql.cjs");
const {
  MIGRATIONS,
  REQUIRED_COLUMNS,
  REQUIRED_INDEXES,
  REQUIRED_TABLES,
  assertChecks,
  assertMigrations,
  run,
} = require("../scripts/apply-horse-career-starts-sql.cjs");

const files = MIGRATIONS.map((name) => path.join(__dirname, "..", "migrations", name));

test("the career history runner applies both migrations and checks tables, indexes, and counts", async () => {
  for (const file of files) {
    const statements = statementsOf(fs.readFileSync(file, "utf8"));
    assert.match(statements[0], /\bbegin$/);
    assert.equal(statements[statements.length - 1], "commit");
  }
  assert.throws(() => assertMigrations(["migrations/other.sql"]), /only applies/);
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (String(sql).includes("information_schema.tables") || String(sql).includes("pg_indexes")) {
        return {
          rows: [
            ...REQUIRED_TABLES.map((detail) => ({ item: "table", detail })),
            ...REQUIRED_INDEXES.map((detail) => ({ item: "index", detail })),
            ...REQUIRED_COLUMNS.map((detail) => ({ item: "column", detail })),
            { item: "count", detail: "horse_career_starts=0" },
            { item: "count", detail: "horse_career_sync_state=0" },
            { item: "count", detail: "horse_career_gemini_state=0" },
            { item: "count", detail: "horse_career_gemini_lookups=0" },
          ],
        };
      }
      return { rows: [] };
    },
  };
  await run(files, client, () => {});
  assert.ok(queries.some((sql) => String(sql).includes("horse_career_starts")));
  assert.ok(queries.some((sql) => String(sql).includes("horse_career_gemini_state")));
  assertChecks([
    ...REQUIRED_TABLES.map((detail) => ({ item: "table", detail })),
    ...REQUIRED_INDEXES.map((detail) => ({ item: "index", detail })),
    ...REQUIRED_COLUMNS.map((detail) => ({ item: "column", detail })),
    { item: "count", detail: "horse_career_starts=0" },
    { item: "count", detail: "horse_career_sync_state=0" },
    { item: "count", detail: "horse_career_gemini_state=0" },
    { item: "count", detail: "horse_career_gemini_lookups=0" },
  ]);
  const refused = spawnSync(process.execPath, [path.join(__dirname, "..", "scripts", "apply-horse-career-starts-sql.cjs"), ...files], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "" },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /DATABASE_URL is not set/);
});
