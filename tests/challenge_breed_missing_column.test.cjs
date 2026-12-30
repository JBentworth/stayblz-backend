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
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");

let database, db, server, origin, token, horseId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
  }
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
  await db.query("alter table challenge_nominations drop constraint if exists challenge_nominations_breed_check");
  await db.query("alter table challenge_nominations drop column if exists breed");
  await db.query("alter table challenge_stallion_slots drop constraint if exists challenge_stallion_slots_breed_check");
  await db.query("alter table challenge_stallion_slots drop column if exists breed");
  token = auth.createSession({
    id: CHALLENGE_DEMO_OWNERS[0].id,
    username: CHALLENGE_DEMO_OWNERS[0].email,
    displayName: "Riley Hart",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[0].email,
  });
  horseId = (
    await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'Legacy QH Colt', 'Quarter Horse', 'colt', 2025, 'First Down Dash', 'Dashin Follies') returning id",
      [CHALLENGE_DEMO_OWNERS[0].id],
    )
  ).rows[0].id;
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

test("Challenge reads still answer when the breed column is not applied yet", async () => {
  const board = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG");
  assert.equal(board.status, 200);
  assert.ok(board.body.horses.length >= 1);
  assert.ok(board.body.horses.every((row) => row.breed === "QH"));

  const tb = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG&breed=TB");
  assert.equal(tb.status, 200);
  assert.equal(tb.body.horses.length, 0);

  const pool = await get("/api/challenge/pool-summary?breed=QH");
  assert.equal(pool.status, 200);
  assert.equal(pool.body.breed, "QH");
  assert.ok(pool.body.breeds.QH.activeHorses >= 1);
  assert.equal(pool.body.breeds.TB.activeHorses, 0);

  const slots = await get("/api/challenge/slots");
  assert.equal(slots.status, 200);
  assert.ok(slots.body.slots.every((slot) => slot.breed === "QH"));

  const horse = (await db.query("select horse_id from challenge_nominations limit 1")).rows[0];
  const profile = await get(`/api/challenge/horses/${horse.horse_id}?quarter=2027-Q1`);
  assert.equal(profile.status, 200);
  assert.equal(profile.body.breed, "QH");
});

test("QH writes still succeed when the breed column is not applied yet", async () => {
  const slot = (await db.query("select id from challenge_stallion_slots where status='active' limit 1")).rows[0];
  const res = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      kind: "offspring",
      horseId,
      sireSlotId: slot.id,
      damName: "Dashin Follies",
      foalYear: 2025,
      ageCategory: "2yo",
    }),
  });
  const body = await res.json();
  assert.equal(res.status, 201);
  assert.equal(body.breed, "QH");
});
