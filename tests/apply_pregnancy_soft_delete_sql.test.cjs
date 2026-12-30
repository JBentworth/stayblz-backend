const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
const { installDatabase } = require("./support/pgrest.cjs");
const { supabase } = require("../dist/lib/supabase");

test("pregnancy soft-delete migration is additive and reversible", async () => {
  const database = await installDatabase(supabase);
  const db = database.db;
  const cols = await db.query(
    "select column_name from information_schema.columns where table_name='repro_pregnancies' and column_name in ('deleted_at','deleted_by') order by column_name",
  );
  assert.deepEqual(
    cols.rows.map((row) => row.column_name),
    ["deleted_at", "deleted_by"],
  );
  const down = fs.readFileSync(path.join(__dirname, "..", "migrations", "202701080002_pregnancy_soft_delete.down.sql"), "utf8");
  const up = fs.readFileSync(path.join(__dirname, "..", "migrations", "202701080002_pregnancy_soft_delete.sql"), "utf8");
  await db.exec(down);
  await db.exec(down);
  const gone = await db.query(
    "select column_name from information_schema.columns where table_name='repro_pregnancies' and column_name in ('deleted_at','deleted_by')",
  );
  assert.equal(gone.rows.length, 0);
  await db.exec(up);
  await db.exec(up);
  const again = await db.query(
    "select column_name from information_schema.columns where table_name='repro_pregnancies' and column_name in ('deleted_at','deleted_by') order by column_name",
  );
  assert.equal(again.rows.length, 2);
  await database.close();
});
