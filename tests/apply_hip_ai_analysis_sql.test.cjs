const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { statementsOf } = require("../scripts/apply-claim-game-sql.cjs");
const { MIGRATION, REQUIRED_COLUMNS, assertChecks, assertMigration, run } = require("../scripts/apply-hip-ai-analysis-sql.cjs");

const file = path.join(__dirname, "..", "migrations", MIGRATION);

test("the hip analysis runner applies only the cache migration and checks the columns", async () => {
  const statements = statementsOf(fs.readFileSync(file, "utf8"));
  assert.match(statements[0], /\bbegin$/);
  assert.equal(statements[statements.length - 1], "commit");
  assert.ok(statements.some((statement) => statement.includes("hip_ai_analysis")));
  assert.throws(() => assertMigration("migrations/other.sql"), /only applies/);
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (String(sql).includes("information_schema.columns")) {
        return { rows: REQUIRED_COLUMNS.map((column_name) => ({ column_name })) };
      }
      return { rows: [] };
    },
  };
  await run(file, client, () => {});
  assert.equal(queries[0], statements[0]);
  assertChecks(REQUIRED_COLUMNS.map((column_name) => ({ column_name })));
  const refused = spawnSync(process.execPath, [path.join(__dirname, "..", "scripts", "apply-hip-ai-analysis-sql.cjs"), file], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "" },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /DATABASE_URL is not set/);
});
