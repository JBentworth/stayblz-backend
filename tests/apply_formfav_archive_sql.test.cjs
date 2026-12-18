const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  CHECK_SQL,
  MIGRATIONS,
  run,
  statementsOf,
} = require("../scripts/apply-formfav-archive-sql.cjs");

const root = path.join(__dirname, "..");
const migrationPath = (name) => path.join(root, "migrations", name);

test("the FormFav archive runner applies only the two archive files and checks ten tables", async () => {
  const seen = [];
  const rows = [
    ["formfav_archive", "0"],
    ["formfav_cards", "0"],
    ["formfav_entries", "0"],
    ["formfav_horse_profiles", "0"],
    ["formfav_meetings", "0"],
    ["formfav_person_profiles", "0"],
    ["formfav_predictions", "0"],
    ["formfav_snapshots", "0"],
    ["formfav_track_bias", "0"],
    ["formfav_workouts", "0"],
  ].map(([table_name, row_count]) => ({ table_name, row_count }));
  const lines = [];
  const files = MIGRATIONS.map(migrationPath);
  await run(files, {
    async query(sql) {
      seen.push(sql);
      if (sql === CHECK_SQL) return { rows };
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  const first = statementsOf(fs.readFileSync(files[0], "utf8"));
  const second = statementsOf(fs.readFileSync(files[1], "utf8"));
  assert.deepEqual(seen, first.concat(second, [CHECK_SQL]));
  const fn = second.filter((statement) => statement.includes("formfav_catalog_upsert"));
  assert.ok(fn.length >= 1);
  assert.match(fn[0], /\$\$/);
  assert.deepEqual(lines.slice(0, 2), MIGRATIONS.map((name) => "Applied " + name));
  assert.equal(lines[2], "FormFav archive tables:");
  assert.equal(lines.length, 13);
  assert.equal(lines[3], "formfav_archive 0");
});

test("a wrong file is refused before any statement runs", async () => {
  const seen = [];
  await assert.rejects(
    () => run([migrationPath("202612280002_claim_game.sql")], {
      async query(sql) {
        seen.push(sql);
        return { rows: [] };
      },
    }),
    (error) => {
      assert.match(error.message, /202612120001_formfav_archive.sql/);
      return true;
    },
  );
  assert.equal(seen.length, 0);
});

test("the first database error stops the second migration", async () => {
  const seen = [];
  await assert.rejects(
    () => run(MIGRATIONS.map(migrationPath), {
      async query(sql) {
        seen.push(sql);
        const error = new Error("relation already failing");
        error.detail = "stop here";
        throw error;
      },
    }),
    (error) => {
      assert.equal(error.message, "Migration failed: " + MIGRATIONS[0]);
      assert.equal(error.sqlError.detail, "stop here");
      return true;
    },
  );
  assert.equal(seen.length, 1);
});
