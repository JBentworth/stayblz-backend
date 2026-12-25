const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { installDatabase } = require("./support/pgrest.cjs");
const { supabase } = require("../dist/lib/supabase");

async function bootChallengeDb() {
  const database = await installDatabase(supabase);
  return database.db;
}

async function splitOf(db) {
  const { rows } = await db.query("select purse_pool_split::float as purse, admin_reserve_split::float as admin from challenge_config where id = 1");
  return rows[0];
}

test("202612300006 upgrades an existing 70/30 challenge_config row to 80/20 and stays idempotent", async () => {
  const db = await bootChallengeDb();
  await db.query("update challenge_config set purse_pool_split = 70.00, admin_reserve_split = 30.00 where id = 1");
  assert.deepEqual(await splitOf(db), { purse: 70, admin: 30 });

  const upgrade = fs.readFileSync(path.join(__dirname, "..", "migrations", "202612300006_challenge_waves_swaps_activity.sql"), "utf8");
  await db.exec(upgrade);
  assert.deepEqual(await splitOf(db), { purse: 80, admin: 20 });

  await db.exec(upgrade);
  assert.deepEqual(await splitOf(db), { purse: 80, admin: 20 });
});

test("202612300006 leaves a later admin split that is not the original 70/30 row", async () => {
  const db = await bootChallengeDb();
  await db.query("update challenge_config set purse_pool_split = 75.00, admin_reserve_split = 25.00 where id = 1");
  const upgrade = fs.readFileSync(path.join(__dirname, "..", "migrations", "202612300006_challenge_waves_swaps_activity.sql"), "utf8");
  await db.exec(upgrade);
  assert.deepEqual(await splitOf(db), { purse: 75, admin: 25 });
});
