/**
 * Load Supreme Q Racing Challenge mock data.
 *
 *   npm run challenge:seed
 *     Uses SUPABASE_URL + SUPABASE_SECRET_KEY. Creates demo owners when the
 *     service key can call Auth admin.
 *
 *   npm run challenge:seed -- --pglite
 *     Applies every test migration to an in-memory Postgres, seeds, and prints
 *     pool-summary plus one leaderboard. No remote database is contacted.
 */
import { createClient } from "@supabase/supabase-js";
import { CHALLENGE_DEMO_OWNERS, seedChallenge } from "../src/lib/challenge/seed";

async function seedPglite() {
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
  process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "seed-only";
  process.env.NODE_ENV = process.env.NODE_ENV || "development";
  const { installDatabase } = require("../tests/support/pgrest.cjs");
  const { supabase } = require("../src/lib/supabase");
  const database = await installDatabase(supabase);
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await database.db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await database.db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [
      owner.id,
      owner.first,
      owner.last,
    ]);
  }
  const result = await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
  const { loadPoolSummary, loadLeaderboard } = require("../src/lib/challenge/ranking");
  const summary = await loadPoolSummary();
  const board = await loadLeaderboard(summary.quarter, "2YO_CG");
  console.log(JSON.stringify({ result, summary, top: board.horses.slice(0, 3) }, null, 2));
}

async function seedSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) {
    throw new Error("Set SUPABASE_URL and SUPABASE_SECRET_KEY, or pass --pglite.");
  }
  const admin = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const ownerIds: string[] = [];
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    const created = await admin.auth.admin.createUser({
      email: owner.email,
      password: `Challenge-${owner.id.slice(0, 8)}-seed`,
      email_confirm: true,
      user_metadata: { first_name: owner.first, last_name: owner.last },
    });
    if (created.data.user?.id) {
      ownerIds.push(created.data.user.id);
      continue;
    }
    const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
    const existing = listed.data.users.find((user) => user.email === owner.email);
    if (!existing) throw created.error ?? new Error(`Could not create ${owner.email}`);
    ownerIds.push(existing.id);
  }
  const result = await seedChallenge({ ownerIds });
  console.log(JSON.stringify(result, null, 2));
}

const pglite = process.argv.includes("--pglite");
(pglite ? seedPglite() : seedSupabase()).catch((error) => {
  console.error(error);
  process.exit(1);
});
