const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { CHECK_SQL, MIGRATION, run, statementsOf } = require("../scripts/apply-entries-ahead-sql.cjs");

const root = path.join(__dirname, "..");
const migration = path.join(root, "migrations", MIGRATION);

test("the entries ahead runner applies only the entries ahead migration and checks two tables", async () => {
  const seen = [];
  const lines = [];
  await run(migration, {
    async query(sql) {
      seen.push(sql);
      if (sql === CHECK_SQL) {
        return { rows: [{ table_name: "entries_ahead_cards", row_count: "0" }, { table_name: "entries_ahead_scans", row_count: "0" }] };
      }
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  assert.deepEqual(seen, statementsOf(fs.readFileSync(migration, "utf8")).concat([CHECK_SQL]));
  assert.deepEqual(lines, ["Applied " + MIGRATION, "Entries ahead tables:", "entries_ahead_cards 0", "entries_ahead_scans 0"]);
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
      assert.match(error.message, /202612280011_entries_ahead\.sql/);
      return true;
    },
  );
  assert.equal(seen.length, 0);
});

test("the first database error stops the migration", async () => {
  const seen = [];
  await assert.rejects(
    () => run(migration, {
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
