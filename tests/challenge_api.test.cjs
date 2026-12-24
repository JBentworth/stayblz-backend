const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");
const { pendingSustainingNudges } = require("../dist/lib/challenge/notify");

let database, db, server, origin, token, admin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  const adminId = "c0a1ad00-1111-4111-8111-111111111111";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [adminId, "challenge.admin@example.test"]);
  await db.query("update accounts set platform_role='admin', first_name='Ada', last_name='Admin' where id=$1", [adminId]);
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
  token = auth.createSession({
    id: CHALLENGE_DEMO_OWNERS[0].id,
    username: CHALLENGE_DEMO_OWNERS[0].email,
    displayName: "Riley Hart",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[0].email,
  });
  admin = auth.createSession({
    id: adminId,
    username: "challenge.admin@example.test",
    displayName: "Ada Admin",
    role: "admin",
    email: "challenge.admin@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
});

async function get(path) {
  const res = await fetch(origin + path);
  return { status: res.status, body: await res.json() };
}

test("seed loads 60 stallions, 48 horses, and race logs including unpaid cases", async () => {
  const slots = await db.query("select count(*)::int as n from challenge_stallion_slots");
  const horses = await db.query("select count(*)::int as n from challenge_nominations");
  const races = await db.query("select count(*)::int as n from challenge_race_results");
  const zero = await db.query("select count(*)::int as n from challenge_race_results where points_awarded = 0");
  const tracks = await db.query("select distinct track_name from challenge_race_results order by track_name");
  assert.equal(slots.rows[0].n, 60);
  assert.equal(horses.rows[0].n, 48);
  assert.ok(races.rows[0].n >= 40);
  assert.ok(zero.rows[0].n > 0);
  assert.ok(tracks.rows.some((row) => row.track_name === "Los Alamitos"));
  assert.ok(tracks.rows.some((row) => row.track_name === "Remington Park"));
  assert.ok(pendingSustainingNudges().length > 0);
});

test("GET /api/challenge/pool-summary returns inflows, 70/30 split, slots, and days remaining", async () => {
  const { status, body } = await get("/api/challenge/pool-summary");
  assert.equal(status, 200);
  assert.equal(body.quarter, "2027-Q1");
  assert.ok(body.grossInflows > 0);
  assert.equal(body.bonusPool, Math.round(body.grossInflows * 0.7 * 100) / 100);
  assert.equal(body.adminReserve, Math.round((body.grossInflows - body.bonusPool) * 100) / 100);
  assert.equal(body.maxStallionSlots, 60);
  assert.ok(body.activeStallionSlots >= 58);
  assert.equal(typeof body.daysRemaining, "number");
  assert.equal(body.quarterEndsOn, "2027-03-31");
});

test("GET /api/challenge/leaderboard returns ranked divisions with spec fields", async () => {
  for (const division of ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"]) {
    const { status, body } = await get(`/api/challenge/leaderboard?quarter=2027-Q1&division=${division}`);
    assert.equal(status, 200);
    assert.equal(body.division, division);
    assert.ok(body.horses.length >= 10);
    const top = body.horses[0];
    for (const field of ["rank", "rankDelta", "totalPoints", "starts", "wins", "lastRace", "badges", "projectedPayout", "pointsToNextTier"]) {
      assert.ok(field in top, `${division} missing ${field}`);
    }
    assert.equal(top.rank, 1);
    assert.match(String(top.lastRace.date), /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(top.projectedPayout > 0);
    assert.ok(body.horses.every((row, index) => row.rank === index + 1));
    assert.ok(body.horses[0].totalPoints >= body.horses[1].totalPoints);
  }
});

test("POST /api/challenge/nominate is a payment and e-sign stub", async () => {
  const horse = (
    await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'Stub Colt', 'Quarter Horse', 'colt', 2025, 'First Down Dash', 'Dashin Follies') returning id",
      [CHALLENGE_DEMO_OWNERS[0].id],
    )
  ).rows[0];
  const slot = (await db.query("select id from challenge_stallion_slots limit 1")).rows[0];
  const denied = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "offspring" }),
  });
  assert.equal(denied.status, 401);

  const res = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      kind: "offspring",
      horseId: horse.id,
      sireSlotId: slot.id,
      damName: "Dashin Follies",
      foalYear: 2025,
      ageCategory: "2yo",
    }),
  });
  const body = await res.json();
  assert.equal(res.status, 201);
  assert.equal(body.stub, true);
  assert.match(body.paymentIntentId, /^pi_stub_/);
  assert.match(body.eSignUrl, /^https:\/\/stayblz-app.com\/challenge\/esign\/stub\//);
});

test("Stage 4 Equibase sync and lock-and-disburse run for an admin", async () => {
  const sync = await fetch(origin + "/api/challenge/cron/equibase-sync", {
    method: "POST",
    headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: JSON.stringify({ raceDate: "2027-03-27" }),
  });
  const lock = await fetch(origin + "/api/challenge/quarter/lock-and-disburse", {
    method: "POST",
    headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: JSON.stringify({ quarter: "2027-Q1" }),
  });
  assert.equal(sync.status, 200);
  assert.equal(lock.status, 200);
  const syncBody = await sync.json();
  const lockBody = await lock.json();
  assert.equal(syncBody.raceDate, "2027-03-27");
  assert.ok(syncBody.matched >= 1);
  assert.equal(lockBody.phase, "provisional");
});
