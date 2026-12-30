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
  const res = await fetch(origin + path, { headers: { authorization: "Bearer " + token } });
  return { status: res.status, body: await res.json() };
}

test("seed loads 50 stallions, 48 horses, and race logs including unpaid cases", async () => {
  const slots = await db.query("select count(*)::int as n from challenge_stallion_slots");
  const horses = await db.query("select count(*)::int as n from challenge_nominations");
  const races = await db.query("select count(*)::int as n from challenge_race_results");
  const zero = await db.query("select count(*)::int as n from challenge_race_results where points_awarded = 0");
  const tracks = await db.query("select distinct track_name from challenge_race_results order by track_name");
  assert.equal(slots.rows[0].n, 50);
  assert.equal(horses.rows[0].n, 48);
  assert.ok(races.rows[0].n >= 40);
  assert.ok(zero.rows[0].n > 0);
  assert.ok(tracks.rows.some((row) => row.track_name === "Los Alamitos"));
  assert.ok(tracks.rows.some((row) => row.track_name === "Remington Park"));
  assert.ok(pendingSustainingNudges().length > 0);
});

test("GET /api/challenge/pool-summary returns inflows, 80/20 split, slots, and days remaining", async () => {
  const { status, body } = await get("/api/challenge/pool-summary");
  assert.equal(status, 200);
  assert.equal(body.quarter, "2027-Q1");
  assert.ok(body.grossInflows > 0);
  assert.equal(body.bonusPool, Math.round(body.grossInflows * 0.8 * 100) / 100);
  assert.equal(body.adminReserve, Math.round((body.grossInflows - body.bonusPool) * 100) / 100);
  assert.equal(body.maxStallionSlots, 50);
  assert.ok(body.activeStallionSlots >= 48);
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
    for (const field of ["rank", "rankDelta", "totalPoints", "starts", "wins", "lastRace", "badges", "projectedPayout", "pointsToNextTier", "ownerName", "breederName", "stallionFarmName", "trainerName", "jockeyName", "earnedPayout"]) {
      assert.ok(field in top, `${division} missing ${field}`);
    }
    assert.equal(typeof top.earnedPayout, "number");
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
  assert.equal(denied.status, 404);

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

test("GET /api/challenge/config returns public fees, splits, and wave schedule", async () => {
  const { status, body } = await get("/api/challenge/config");
  assert.equal(status, 200);
  assert.equal(body.maxStallionSlots, 50);
  assert.equal(body.uncappedStallions, true);
  assert.equal(body.founding1Fee, 500);
  assert.equal(body.founding2Fee, 1500);
  assert.equal(body.founding3Fee, 2500);
  assert.equal(body.growthWaveFee, 4000);
  assert.equal(body.openWaveFee, 5000);
  assert.equal(body.waveLadder.length, 5);
  assert.equal(body.stallionAnnualFee, 5000);
  assert.equal(body.weanlingFee, 700);
  assert.equal(body.yearlingFee, 700);
  assert.equal(body.twoYoEntryFee, 1000);
  assert.equal(body.quarterlySustainingFee, 500);
  assert.equal(body.pursePoolSplit, 80);
  assert.equal(body.adminReserveSplit, 20);
  assert.equal(body.ownerPayoutPct, 80);
  assert.equal(typeof body.foundingSlotsRemaining, "number");
  assert.ok(body.feeSchedule);
});

test("GET /api/challenge/nomination-catalog lists the signed-in user's horses and stallion slots", async () => {
  const denied = await fetch(origin + "/api/challenge/nomination-catalog");
  assert.equal(denied.status, 404);
  const res = await fetch(origin + "/api/challenge/nomination-catalog", {
    headers: { authorization: "Bearer " + token },
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(body.horses));
  assert.ok(body.slots.length >= 1);
  assert.ok(body.slots[0].id);
  assert.ok(body.slots[0].stallionName);
  assert.ok(body.slots[0].equibaseSireId);
  if (body.horses[0]) {
    assert.ok("foalYear" in body.horses[0]);
    assert.ok("sex" in body.horses[0]);
    assert.ok("registrationNumber" in body.horses[0]);
    assert.equal(typeof body.horses[0].eligibleToNominate, "boolean");
  }
});

test("GET /api/challenge/horses/:id returns the quarter race log and fee status", async () => {
  const horse = (await db.query("select horse_id from challenge_nominations limit 1")).rows[0];
  const { status, body } = await get(`/api/challenge/horses/${horse.horse_id}?quarter=2027-Q1`);
  assert.equal(status, 200);
  assert.equal(body.horseId, horse.horse_id);
  assert.ok(body.races.length >= 1);
  const race = body.races[0];
  for (const field of ["date", "trackName", "raceClass", "finishPosition", "fieldSize", "basePoints", "classMultiplier", "fieldBonus", "totalPoints", "chartPdfUrl", "replayUrl"]) {
    assert.ok(field in race, `missing ${field}`);
  }
  assert.equal(typeof body.nominationFeePaid, "boolean");
  assert.equal(typeof body.qtrSustainingPaid, "boolean");
  assert.ok(body.nominationStatus);
  for (const field of ["ownerName", "breederName", "stallionFarmName", "trainerName", "jockeyName", "earnedPayout"]) {
    assert.ok(field in body, `missing ${field}`);
  }
  assert.equal(typeof body.earnedPayout, "number");
  assert.equal(body.nominated, true);

  const optional = await get(`/api/challenge/horses/${horse.horse_id}?quarter=2027-Q1&optional=1`);
  assert.equal(optional.status, 200);
  assert.equal(optional.body.nominated, true);
  assert.equal(optional.body.horseId, horse.horse_id);
  assert.ok(Array.isArray(optional.body.races));
});

test("GET /api/challenge/horses/:id keeps 404 for an un-nominated horse unless optional is set", async () => {
  const inserted = await db.query(
    "insert into owner_horses (owner_id, name, breed, sex, foaled_year) values ($1, 'Un-nominated Colt', 'Quarter Horse', 'colt', 2025) returning id",
    [CHALLENGE_DEMO_OWNERS[0].id],
  );
  const horseId = inserted.rows[0].id;

  const missing = await get(`/api/challenge/horses/${horseId}?quarter=2027-Q1`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "not_found");

  const optionalFalse = await get(`/api/challenge/horses/${horseId}?quarter=2027-Q1&optional=false`);
  assert.equal(optionalFalse.status, 404);

  const optional = await get(`/api/challenge/horses/${horseId}?quarter=2027-Q1&optional=1`);
  assert.equal(optional.status, 200);
  assert.deepEqual(optional.body, { nominated: false, horseId, quarter: "2027-Q1" });

  const optionalTrue = await get(`/api/challenge/horses/${horseId}?quarter=2027-Q1&optional=true`);
  assert.equal(optionalTrue.status, 200);
  assert.deepEqual(optionalTrue.body, { nominated: false, horseId, quarter: "2027-Q1" });

  const ytd = await get(`/api/challenge/horses/${horseId}?quarter=2027-YTD&optional=1`);
  assert.equal(ytd.status, 200);
  assert.deepEqual(ytd.body, { nominated: false, horseId, quarter: "2027-YTD" });
});

test("GET /api/challenge/my-barn returns the signed-in user's best horse per division", async () => {
  const denied = await fetch(origin + "/api/challenge/my-barn");
  assert.equal(denied.status, 404);
  const res = await fetch(origin + "/api/challenge/my-barn?quarter=2027-Q1", {
    headers: { authorization: "Bearer " + token },
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.divisions.length, 4);
  assert.ok(body.top);
  assert.ok(body.top.horseId);
  assert.equal(typeof body.top.rank, "number");
  assert.equal(typeof body.top.totalPoints, "number");
  assert.ok("pointsNeededForTop10" in body.top);
});

test("Stage 4 Equibase sync and lock-and-disburse run for an admin", async () => {
  const sync = await fetch(origin + "/api/challenge/cron/equibase-sync", {
    method: "POST",
    headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: JSON.stringify({ raceDate: "2027-03-27", source: "fixture" }),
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
