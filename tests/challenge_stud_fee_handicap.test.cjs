const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { parseRules } = require("../dist/lib/challenge/config");
const { computeRacePoints, studFeeMultiplierForFee } = require("../dist/lib/challenge/points");
const { conceptionYearFromFoalYear } = require("../dist/lib/challenge/sireId");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");
const { resolveStudFeeHandicap } = require("../dist/lib/challenge/studFee");

const rules = parseRules(null);
const paid = { status: "eligible", qtrSustainingPaid: true, sustainingPaidOn: "2027-01-01" };
const allowanceWin = { finishPosition: 1, fieldSize: 10, raceClass: "Allowance", isDisqualified: false };

test("stud-fee tier boundaries use under 2500, 2500-7500, and above 7500", () => {
  assert.equal(studFeeMultiplierForFee(2499, rules, "QH"), 1.5);
  assert.equal(studFeeMultiplierForFee(2500, rules, "QH"), 1.25);
  assert.equal(studFeeMultiplierForFee(7500, rules, "QH"), 1.25);
  assert.equal(studFeeMultiplierForFee(7501, rules, "QH"), 1);
  assert.equal(studFeeMultiplierForFee(2499, rules, "TB"), 1.5);
  assert.equal(studFeeMultiplierForFee(7501, rules, "TB"), 1);
});

test("missing stud fee defaults to 1.0x and conception year is foal year minus 1", () => {
  assert.equal(studFeeMultiplierForFee(null, rules, "QH"), 1);
  assert.equal(studFeeMultiplierForFee(undefined, rules, "QH"), 1);
  assert.equal(conceptionYearFromFoalYear(2025), 2024);
  const missing = computeRacePoints(allowanceWin, rules, paid, "2027-01-09");
  assert.equal(missing.studFeeMultiplier, 1);
  assert.equal(missing.studFeeNeeded, true);
  assert.equal(missing.pointsAwarded, 17);
});

test("handicap applies after base, class, and field bonus; DQ still scores 0", () => {
  const boosted = computeRacePoints(
    { ...allowanceWin, studFeeMultiplier: 1.5, advertisedStudFee: 2499, studFeeNeeded: false, conceptionYear: 2024 },
    rules,
    paid,
    "2027-01-09",
  );
  // (10 * 1.25 + 4.5) * 1.5 = 25.5
  assert.equal(boosted.rawPoints, 25.5);
  assert.equal(boosted.pointsAwarded, 25.5);
  assert.equal(boosted.studFeeMultiplier, 1.5);

  const mid = computeRacePoints(
    { ...allowanceWin, studFeeMultiplier: 1.25, advertisedStudFee: 2500, studFeeNeeded: false },
    rules,
    paid,
    "2027-01-09",
  );
  assert.equal(mid.pointsAwarded, 21.25);

  const dq = computeRacePoints(
    { ...allowanceWin, isDisqualified: true, studFeeMultiplier: 1.5, advertisedStudFee: 2000, studFeeNeeded: false },
    rules,
    paid,
    "2027-01-09",
  );
  assert.equal(dq.rawPoints, 0);
  assert.equal(dq.pointsAwarded, 0);
  assert.equal(dq.reason, "disqualified");
});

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

async function json(path, options = {}) {
  const res = await fetch(origin + path, options);
  return { status: res.status, body: await res.json() };
}

test("admin lists stud fee needed, records a conception-year fee, and later fee edits do not move the foal", async () => {
  const denied = await json("/api/challenge/admin/stud-fees");
  assert.equal(denied.status, 401);

  const needed = await json("/api/challenge/admin/stud-fees?needed=1", {
    headers: { authorization: "Bearer " + admin },
  });
  assert.equal(needed.status, 200);
  assert.ok(needed.body.needed.length >= 1);
  assert.equal(needed.body.needed[0].flag, "stud fee needed");

  const nomination = (
    await db.query(
      `select n.horse_id, n.sire_slot_id, n.foal_year, n.status, n.qtr_sustaining_paid
       from challenge_nominations n
       join challenge_race_results r on r.horse_id = n.horse_id
       where n.status = 'eligible' and n.qtr_sustaining_paid = true and r.is_disqualified = false
       limit 1`,
    )
  ).rows[0];
  const conceptionYear = nomination.foal_year - 1;
  const before = (
    await db.query(
      "select coalesce(sum(points_awarded),0)::float as pts from challenge_race_results where horse_id=$1 and is_disqualified=false",
      [nomination.horse_id],
    )
  ).rows[0];

  const memberWrite = await json("/api/challenge/admin/stud-fees", {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      stallionSlotId: nomination.sire_slot_id,
      breedingYear: conceptionYear,
      advertisedFee: 2499,
      source: "farm site",
    }),
  });
  assert.equal(memberWrite.status, 403);

  const recorded = await json("/api/challenge/admin/stud-fees", {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({
      stallionSlotId: nomination.sire_slot_id,
      breedingYear: conceptionYear,
      advertisedFee: 2499,
      source: "farm site",
    }),
  });
  assert.equal(recorded.status, 200);
  assert.equal(recorded.body.advertisedFee, 2499);
  assert.equal(recorded.body.breedingYear, conceptionYear);

  const locked = (
    await db.query(
      "select locked_stud_fee::float as fee, stud_fee_multiplier::float as mult, stud_fee_needed, conception_year from challenge_nominations where horse_id=$1",
      [nomination.horse_id],
    )
  ).rows[0];
  assert.equal(locked.fee, 2499);
  assert.equal(locked.mult, 1.5);
  assert.equal(locked.stud_fee_needed, false);
  assert.equal(locked.conception_year, conceptionYear);

  const afterLock = (
    await db.query(
      "select coalesce(sum(points_awarded),0)::float as pts from challenge_race_results where horse_id=$1 and is_disqualified=false",
      [nomination.horse_id],
    )
  ).rows[0];
  assert.ok(afterLock.pts > before.pts);

  const laterYear = await json("/api/challenge/admin/stud-fees", {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({
      stallionSlotId: nomination.sire_slot_id,
      breedingYear: nomination.foal_year,
      advertisedFee: 20000,
      source: "later season",
    }),
  });
  assert.equal(laterYear.status, 200);

  const rewritten = await json("/api/challenge/admin/stud-fees", {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({
      stallionSlotId: nomination.sire_slot_id,
      breedingYear: conceptionYear,
      advertisedFee: 10000,
      source: "corrected listing",
    }),
  });
  assert.equal(rewritten.status, 200);

  const stillLocked = await resolveStudFeeHandicap({
    horseId: nomination.horse_id,
    foalYear: nomination.foal_year,
    sireSlotId: nomination.sire_slot_id,
    breed: "QH",
  });
  assert.equal(stillLocked.advertisedStudFee, 2499);
  assert.equal(stillLocked.studFeeMultiplier, 1.5);
  assert.equal(stillLocked.conceptionYear, conceptionYear);

  const profile = await json(`/api/challenge/horses/${nomination.horse_id}?quarter=2027-Q1`);
  assert.equal(profile.status, 200);
  assert.equal(profile.body.studFeeMultiplier, 1.5);
  assert.equal(profile.body.conceptionYear, conceptionYear);
  assert.ok(profile.body.races.every((race) => race.studFeeMultiplier === 1.5 || race.isDisqualified));

  const board = await json("/api/challenge/leaderboard?quarter=2027-Q1&division=ALL");
  assert.equal(board.status, 200);
  const row = board.body.horses.find((horse) => horse.horseId === nomination.horse_id);
  assert.ok(row);
  assert.equal(row.studFeeMultiplier, 1.5);
  assert.equal(row.conceptionYear, conceptionYear);
  assert.ok(Array.isArray(row.raceStarts));
  assert.ok(row.raceStarts.every((start) => typeof start.studFeeMultiplier === "number"));
});

test("admin can tune per-breed stud-fee tiers through challenge config", async () => {
  const updated = await json("/api/challenge/admin/config", {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({
      studFeeTiers: {
        QH: { lowMaxExclusive: 2500, midMaxInclusive: 7500, lowMultiplier: 1.5, midMultiplier: 1.25, highMultiplier: 1 },
        TB: { lowMaxExclusive: 3000, midMaxInclusive: 8000, lowMultiplier: 1.4, midMultiplier: 1.2, highMultiplier: 1 },
      },
    }),
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.studFeeTiers.QH.lowMultiplier, 1.5);
  assert.equal(updated.body.studFeeTiers.TB.lowMaxExclusive, 3000);
  assert.equal(updated.body.rules.studFeeTiers.TB.midMultiplier, 1.2);

  const publicConfig = await json("/api/challenge/config");
  assert.equal(publicConfig.status, 200);
  assert.equal(publicConfig.body.studFeeTiers.TB.lowMaxExclusive, 3000);
});
