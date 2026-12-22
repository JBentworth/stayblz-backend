const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { MIGRATIONS, run, statementsOf } = require("../scripts/apply-claim-game-pedigree-sql.cjs");

const root = path.join(__dirname, "..");
const migrationPath = (name) => path.join(root, "migrations", name);

test("the pedigree runner applies the black-type table and then the cache table", async () => {
  const seen = [];
  const lines = [];
  const files = MIGRATIONS.map(migrationPath);
  await run(files, {
    async query(sql) {
      seen.push(sql);
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  assert.equal(lines[0], "Applied 202612280014_claim_game_horse_black_type.sql");
  assert.equal(lines[1], "Applied 202612290004_claim_game_pedigree_cache.sql");
  assert.equal(lines[2], "Applied 202612290005_claim_game_dam_lookup.sql");
  assert.ok(seen.some((statement) => /create table if not exists public\.claim_game_pedigree_cache/i.test(statement)));
  assert.ok(seen.some((statement) => /own_stakes_winner/i.test(statement)));
});

test("the cache migration applies twice on a scratch database", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec("create role anon; create role authenticated; create role service_role bypassrls;");
  const sql = fs.readFileSync(migrationPath("202612290004_claim_game_pedigree_cache.sql"), "utf8");
  for (const statement of statementsOf(sql)) await db.query(statement);
  for (const statement of statementsOf(sql)) await db.query(statement);
  const check = await db.query("select count(*)::int as n from claim_game_pedigree_cache");
  assert.equal(check.rows[0].n, 0);
  const lookup = fs.readFileSync(migrationPath("202612290005_claim_game_dam_lookup.sql"), "utf8");
  for (const statement of statementsOf(lookup)) await db.query(statement);
  for (const statement of statementsOf(lookup)) await db.query(statement);
  const columns = await db.query("select column_name from information_schema.columns where table_name = 'claim_game_pedigree_cache' and column_name in ('own_stakes_winner','checked_at','source_urls','lookup_meta')");
  assert.equal(columns.rows.length, 4);
  await db.close();
});
