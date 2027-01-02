const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  COUNT_SQL,
  MIGRATIONS,
  formatCounts,
  printCounts,
  run,
  statementsOf,
} = require("../scripts/apply-claim-game-black-type-sql.cjs");

const root = path.join(__dirname, "..");
const migrationPath = (name) => path.join(root, "migrations", name);

test("the black-type runner applies only that migration", async () => {
  const seen = [];
  const lines = [];
  const files = MIGRATIONS.map(migrationPath);
  await run(files, {
    async query(sql) {
      seen.push(sql);
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  const statements = statementsOf(fs.readFileSync(files[0], "utf8"));
  assert.deepEqual(seen, statements);
  assert.ok(statements.some((statement) => /create table if not exists public\.claim_game_horse_black_type/i.test(statement)));
  assert.deepEqual(lines, ["Applied " + MIGRATIONS[0]]);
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
      assert.match(error.message, /202612280014_claim_game_horse_black_type\.sql/);
      return true;
    },
  );
  assert.equal(seen.length, 0);
});

test("the first database error stops the migration", async () => {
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

test("counts print total and each flag as true, false, and unknown", async () => {
  const row = {
    total: "4",
    own_stakes_winner_true: "1",
    own_stakes_winner_false: "2",
    own_stakes_winner_unknown: "1",
    own_stakes_placed_true: "2",
    own_stakes_placed_false: "1",
    own_stakes_placed_unknown: "1",
    dam_stakes_winner_true: "1",
    dam_stakes_winner_false: "1",
    dam_stakes_winner_unknown: "2",
    dam_stakes_placed_true: "0",
    dam_stakes_placed_false: "3",
    dam_stakes_placed_unknown: "1",
  };
  const lines = [];
  await printCounts({
    async query(sql) {
      assert.equal(sql, COUNT_SQL);
      return { rows: [row] };
    },
  }, (line) => lines.push(line));
  assert.deepEqual(lines, formatCounts(row));
  assert.equal(lines[0], "claim_game_horse_black_type total 4");
  assert.equal(lines.length, 13);
  assert.ok(lines.every((line) => line.startsWith("claim_game_horse_black_type ")));
});

test("the command refuses a missing DATABASE_URL before it asks for pg", () => {
  const result = spawnSync(process.execPath, [
    path.join(root, "scripts/apply-claim-game-black-type-sql.cjs"),
    migrationPath(MIGRATIONS[0]),
  ], { encoding: "utf8", env: { ...process.env, DATABASE_URL: "" } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DATABASE_URL is not set/);
  assert.equal(result.stdout, "");
});

test("a refused run does not print the database password", () => {
  const password = "s".repeat(12);
  const url = "postgres://stayblz:" + password + "@127.0.0.1:1/stayblz?sslmode=disable";
  const result = spawnSync(process.execPath, [
    path.join(root, "scripts/apply-claim-game-black-type-sql.cjs"),
    migrationPath(MIGRATIONS[0]),
  ], { encoding: "utf8", env: { ...process.env, DATABASE_URL: url } });
  assert.notEqual(result.status, 0);
  const output = (result.stdout || "") + (result.stderr || "");
  assert.equal(output.includes(password), false);
  assert.equal(output.includes(url), false);
  assert.match(output, /pg module is not available|Could not connect to the database/);
});

test("the workflow is manual, has no inputs, and does not change the server", () => {
  const text = fs.readFileSync(path.join(root, ".github/archived-workflows/claim-game-black-type-db.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /\n\s+push:/);
  assert.doesNotMatch(text, /\n\s+inputs:/);
  assert.doesNotMatch(text, /\bpsql\b/);
  assert.doesNotMatch(text, /git reset/);
  assert.doesNotMatch(text, /git fetch/);
  assert.doesNotMatch(text, /\bpm2\b/);
  assert.doesNotMatch(text, /GEMINI_API_KEY|generateContent|googleapis\.com/);
  assert.match(text, /pg@8\.23\.1/);
  assert.match(text, /202612280014_claim_game_horse_black_type\.sql/);
  assert.doesNotMatch(text, /202612280002_claim_game\.sql/);
  assert.doesNotMatch(text, /202612280004_claim_game_value\.sql/);
  assert.match(text, /scripts\/backfill-claim-game-black-type\.cjs/);
  assert.match(text, /SUPABASE_URL/);
  assert.match(text, /SUPABASE_SECRET_KEY/);
  assert.match(text, /--counts/);
  assert.doesNotMatch(text, /echo "\$DATABASE_URL"/);
  assert.doesNotMatch(text, /echo "\$SUPABASE_SECRET_KEY"/);
  assert.doesNotMatch(text, /echo "\$url"/);
});

test("the migration applies twice on a scratch database and counts stay readable", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec("create role anon; create role authenticated; create role service_role bypassrls;");
  const client = {
    async query(sql) {
      const text = String(sql).replace(/^\uFEFF/, "").trim();
      if (/^select\b/i.test(text)) return db.query(text);
      await db.exec(sql);
      return { rows: [] };
    },
  };
  const files = MIGRATIONS.map(migrationPath);
  await run(files, client, () => {});
  await run(files, client, () => {});
  await db.query(
    `insert into claim_game_horse_black_type
      (horse_key, horse_name, own_stakes_winner, own_stakes_placed, dam_stakes_winner, dam_stakes_placed)
     values
      ('winner horse', 'Winner Horse', true, true, false, null),
      ('unknown horse', 'Unknown Horse', null, null, null, null)`,
  );
  const lines = [];
  const counts = await printCounts(client, (line) => lines.push(line));
  assert.equal(counts.total, "2");
  assert.equal(counts.own_stakes_winner_true, "1");
  assert.equal(counts.own_stakes_winner_unknown, "1");
  assert.equal(counts.dam_stakes_placed_unknown, "2");
  assert.equal(lines[0], "claim_game_horse_black_type total 2");
  await db.close();
});
