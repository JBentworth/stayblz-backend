const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
require("./support/challengeAccess.cjs").allowChallengeTestUsers();

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS } = require("../dist/lib/challenge/seed");

let database, db, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("drop table if exists challenge_activity_events");
  await db.query("alter table challenge_stallion_slots drop constraint if exists challenge_stallion_slots_wave_tier_check");
  await db.query("alter table challenge_stallion_slots drop column if exists wave_tier");
  await db.query("alter table challenge_stallion_slots drop column if exists is_founding_slot");
  await db.query("alter table challenge_stallion_slots drop column if exists locked_renewal_fee");
  await db.query("alter table challenge_stallion_slots drop column if exists mares_bred_per_year");
  await db.query("alter table challenge_stallion_slots drop column if exists swaps_used_this_season");
  await db.query("alter table challenge_stallion_slots drop column if exists swap_season_year");
  await db.query("alter table challenge_stallion_slots drop column if exists transferable");
  await db.query("alter table challenge_config drop column if exists founding_wave_fee");
  await db.query("alter table challenge_config drop column if exists founding_1_fee");
  await db.query("alter table challenge_config drop column if exists founding_2_fee");
  await db.query("alter table challenge_config drop column if exists founding_3_fee");
  await db.query("alter table challenge_config drop column if exists growth_wave_fee");
  await db.query("alter table challenge_config drop column if exists open_wave_fee");
  await db.query("alter table challenge_config drop column if exists small_book_multiplier");
  await db.query("alter table challenge_config drop column if exists mid_book_multiplier");
  await db.query("alter table challenge_config drop column if exists commercial_book_multiplier");
  await db.query("alter table challenge_config drop column if exists founding_1_end");
  await db.query("alter table challenge_config drop column if exists founding_2_end");
  await db.query("alter table challenge_config drop column if exists founding_wave_slots");
  await db.query("alter table challenge_config drop column if exists growth_wave_end");
  token = auth.createSession({
    id: CHALLENGE_DEMO_OWNERS[0].id,
    username: CHALLENGE_DEMO_OWNERS[0].email,
    displayName: "Riley Hart",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[0].email,
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
});

async function get(path) {
  const res = await fetch(origin + path, { headers: { authorization: "Bearer " + token } });
  return { status: res.status, body: await res.json() };
}

test("Challenge fee reads still answer when the wave migration is not applied yet", async () => {
  const config = await get("/api/challenge/config");
  assert.equal(config.status, 200);
  assert.equal(config.body.founding1Fee, 500);
  assert.equal(config.body.waveLadder.length, 5);
  assert.equal(config.body.uncappedStallions, true);

  const quote = await get("/api/challenge/pricing-quote?role=stallion&maresBred=30");
  assert.equal(quote.status, 200);
  assert.equal(quote.body.waveTier, "founding_1");
  assert.equal(quote.body.annualFee, 500);

  const slots = await get("/api/challenge/slots");
  assert.equal(slots.status, 200);
  assert.equal(slots.body.uncapped, true);

  const activity = await get("/api/challenge/activity");
  assert.equal(activity.status, 200);
  assert.deepEqual(activity.body.events, []);
  assert.equal(activity.body.migrationPending, true);
});
