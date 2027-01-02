const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { statementsOf } = require("../scripts/apply-claim-game-sql.cjs");
const {
  CHECK_SQL,
  EXPECTED_COLUMNS,
  MIGRATION,
  assertChecks,
  assertMigration,
  run,
} = require("../scripts/apply-marketplace-catalog-sql.cjs");

const root = path.join(__dirname, "..");
const file = path.join(root, "migrations", MIGRATION);

test("the Marketplace catalog runner applies only that migration and checks the new columns", async () => {
  const statements = statementsOf(fs.readFileSync(file, "utf8"));
  assert.match(statements[0], /\bbegin$/);
  assert.equal(statements[statements.length - 1], "commit");
  assert.throws(() => assertMigration("migrations/other.sql"), /only applies/);
  const seen = [];
  const rows = [
    { item: "count", detail: "marketplace_listings=0" },
    { item: "index", detail: "marketplace_listings_horse_idx" },
    ...EXPECTED_COLUMNS.map((detail) => ({ item: "column", detail })),
  ];
  const lines = [];
  await run(file, {
    async query(sql) {
      seen.push(sql);
      if (sql === CHECK_SQL) return { rows };
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  assert.deepEqual(seen, statements.concat([CHECK_SQL]));
  assert.ok(statements.some((statement) => /add column if not exists sire/i.test(statement)));
  assert.equal(lines[0], "Applied " + MIGRATION);
  assert.equal(lines[1], "Marketplace catalog schema:");
  assertChecks(rows);
  const refused = spawnSync(process.execPath, [path.join(root, "scripts", "apply-marketplace-catalog-sql.cjs"), file], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "" },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /DATABASE_URL is not set/);
});

test("a wrong file is refused before any statement runs", async () => {
  const seen = [];
  await assert.rejects(
    () => run(path.join(root, "migrations", "202612280002_claim_game.sql"), {
      async query(sql) {
        seen.push(sql);
        return { rows: [] };
      },
    }),
    (error) => {
      assert.match(error.message, /202612290013_marketplace_catalog\.sql/);
      return true;
    },
  );
  assert.equal(seen.length, 0);
});

test("the first database error stops the migration", async () => {
  const seen = [];
  await assert.rejects(
    () => run(file, {
      async query(sql) {
        seen.push(sql);
        const error = new Error("relation already failing");
        error.detail = "stop here";
        throw error;
      },
    }),
    (error) => {
      assert.equal(error.message, "Migration failed: " + MIGRATION);
      assert.equal(error.sqlError.detail, "stop here");
      return true;
    },
  );
  assert.equal(seen.length, 1);
});

test("the database workflow is manual and does not reload the API", () => {
  const text = fs.readFileSync(path.join(root, ".github/archived-workflows/apply-marketplace-catalog-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /\n\s+push:/);
  assert.doesNotMatch(text, /\bpsql\b/);
  assert.doesNotMatch(text, /git reset/);
  assert.doesNotMatch(text, /git fetch/);
  assert.doesNotMatch(text, /\bpm2\b/);
  assert.match(text, /pg@8\.23\.1/);
  assert.match(text, /202612290013_marketplace_catalog\.sql/);
  assert.match(text, /apply-marketplace-catalog-sql/);
});
