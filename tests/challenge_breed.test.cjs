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

let database, db, server, origin, token;
let qhHorseId, tbHorseId, tbSlotId, qhSlotId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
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

  qhSlotId = (await db.query("select id from challenge_stallion_slots where status='active' order by slot_number limit 1")).rows[0].id;

  qhHorseId = (
    await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'QH Breed Colt', 'Quarter Horse', 'colt', 2025, 'First Down Dash', 'Dashin Follies') returning id",
      [CHALLENGE_DEMO_OWNERS[0].id],
    )
  ).rows[0].id;
  tbHorseId = (
    await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'TB Breed Colt', 'Thoroughbred', 'colt', 2025, 'Into Mischief', $2) returning id",
      [CHALLENGE_DEMO_OWNERS[0].id, "Leslie's Lady"],
    )
  ).rows[0].id;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
});

async function get(path) {
  const res = await fetch(origin + path);
  return { status: res.status, body: await res.json() };
}

async function nominate(body) {
  const res = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test("GET /api/challenge/config exposes QH and TB plus the four divisions", async () => {
  const { status, body } = await get("/api/challenge/config");
  assert.equal(status, 200);
  assert.deepEqual(body.supportedBreeds, ["QH", "TB"]);
  assert.deepEqual(body.divisions, ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"]);
});

test("stallion-slot and nomination writes store QH by default and TB when requested", async () => {
  const tbSlot = await nominate({
    kind: "stallion_slot",
    stallionName: "Gun Runner",
    equibaseSireId: "TB-SIRE-WRITE",
    breed: "tb",
  });
  assert.equal(tbSlot.status, 201);
  assert.equal(tbSlot.body.breed, "TB");
  const storedSlot = (await db.query("select breed from challenge_stallion_slots where id=$1", [tbSlot.body.slotId])).rows[0];
  assert.equal(storedSlot.breed, "TB");
  tbSlotId = tbSlot.body.slotId;
  await db.query("update challenge_stallion_slots set status='active', annual_fee_paid=true where id=$1", [tbSlotId]);

  const qhNom = await nominate({
    kind: "offspring",
    horseId: qhHorseId,
    sireSlotId: qhSlotId,
    damName: "Dashin Follies",
    foalYear: 2025,
    ageCategory: "2yo",
  });
  assert.equal(qhNom.status, 201);
  assert.equal(qhNom.body.breed, "QH");

  const tbNom = await nominate({
    kind: "offspring",
    horseId: tbHorseId,
    sireSlotId: tbSlotId,
    damName: "Leslie's Lady",
    foalYear: 2025,
    ageCategory: "2yo",
    breed: "TB",
    registrationNumber: "TB2025001",
  });
  assert.equal(tbNom.status, 201);
  assert.equal(tbNom.body.breed, "TB");

  await db.query(
    "update challenge_nominations set status='eligible', qtr_sustaining_paid=true, nomination_fee_paid=true, breed='QH' where horse_id=$1",
    [qhHorseId],
  );
  await db.query(
    "update challenge_nominations set status='eligible', qtr_sustaining_paid=true, nomination_fee_paid=true, breed='TB' where horse_id=$1",
    [tbHorseId],
  );
  await db.query(
    `insert into challenge_race_results
      (horse_id, quarter_id, track_code, track_name, race_date, race_number, race_class, finish_position, field_size, official_earnings, points_awarded)
     values
      ($1, '2027-Q1', 'CD', 'Churchill Downs', '2027-02-06', 4, 'Maiden', 1, 8, 18000, 22),
      ($2, '2027-Q1', 'LA', 'Los Alamitos', '2027-02-06', 5, 'Maiden', 1, 8, 18000, 21)`,
    [tbHorseId, qhHorseId],
  );
});

test("GET /api/challenge/slots returns breed on each slot and filters QH or TB", async () => {
  const omitted = await get("/api/challenge/slots");
  assert.equal(omitted.status, 200);
  assert.equal(omitted.body.breed, "QH");
  assert.ok(omitted.body.slots.every((slot) => slot.breed === "QH"));

  const all = await get("/api/challenge/slots?breed=ALL");
  assert.equal(all.status, 200);
  assert.equal(all.body.breed, "ALL");
  assert.equal(all.body.combinedSlots, true);
  assert.ok(all.body.slots.length >= 2);
  assert.ok(all.body.slots.every((slot) => slot.breed === "QH" || slot.breed === "TB"));
  assert.ok(all.body.slots.some((slot) => slot.breed === "TB" && slot.stallionName === "Gun Runner"));
  assert.equal(typeof all.body.programs.QH.nextSlotNumber, "number");
  assert.equal(typeof all.body.programs.TB.nextSlotNumber, "number");

  const tb = await get("/api/challenge/slots?breed=tb");
  assert.equal(tb.status, 200);
  assert.equal(tb.body.breed, "TB");
  assert.ok(tb.body.slots.length >= 1);
  assert.ok(tb.body.slots.every((slot) => slot.breed === "TB"));

  const qh = await get("/api/challenge/slots?breed=QH");
  assert.equal(qh.body.breed, "QH");
  assert.ok(qh.body.slots.every((slot) => slot.breed === "QH"));
  assert.equal(qh.body.slots.some((slot) => slot.breed === "TB"), false);

  const bad = await get("/api/challenge/slots?breed=paint");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "invalid_breed");
});

test("leaderboard rows include breed and honor division plus breed on quarterly and YTD boards", async () => {
  const omitted = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG");
  assert.equal(omitted.status, 200);
  assert.equal(omitted.body.breed, "QH");
  assert.ok(omitted.body.horses.every((row) => row.breed === "QH"));
  assert.equal(omitted.body.horses.some((row) => row.horseId === tbHorseId), false);

  const mixed = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG&breed=ALL");
  assert.equal(mixed.status, 200);
  assert.equal(mixed.body.breed, "ALL");
  assert.equal(mixed.body.bonusPool, null);
  assert.ok(mixed.body.horses.every((row) => row.breed === "QH" || row.breed === "TB"));
  assert.ok(mixed.body.horses.some((row) => row.horseId === tbHorseId && row.breed === "TB"));
  assert.ok(mixed.body.horses.some((row) => row.horseId === qhHorseId && row.breed === "QH"));
  const tbRanks = mixed.body.horses.filter((row) => row.breed === "TB").map((row) => row.rank);
  const qhRanks = mixed.body.horses.filter((row) => row.breed === "QH").map((row) => row.rank);
  assert.ok(tbRanks.includes(1));
  assert.ok(qhRanks.includes(1));

  const tb = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG&breed=TB");
  assert.equal(tb.status, 200);
  assert.equal(tb.body.breed, "TB");
  assert.equal(tb.body.division, "2YO_CG");
  assert.ok(tb.body.horses.length >= 1);
  assert.ok(tb.body.horses.every((row) => row.breed === "TB"));
  assert.equal(tb.body.horses.some((row) => row.horseId === qhHorseId), false);

  const qh = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG&breed=qh");
  assert.equal(qh.body.breed, "QH");
  assert.ok(qh.body.horses.every((row) => row.breed === "QH"));
  assert.equal(qh.body.horses.some((row) => row.horseId === tbHorseId), false);

  const ytdTb = await get("/api/challenge/leaderboard?period=ytd&division=2YO_CG&breed=TB");
  assert.equal(ytdTb.status, 200);
  assert.equal(ytdTb.body.period, "ytd");
  assert.equal(ytdTb.body.breed, "TB");
  assert.ok(ytdTb.body.horses.every((row) => row.breed === "TB"));
  assert.ok(ytdTb.body.horses.some((row) => row.horseId === tbHorseId));

  const ytdNamed = await get("/api/challenge/leaderboard?quarter=2027-YTD&division=2YO_CG&breed=QH");
  assert.equal(ytdNamed.body.period, "ytd");
  assert.ok(ytdNamed.body.horses.every((row) => row.breed === "QH"));

  const allDivisions = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=ALL&breed=TB");
  assert.equal(allDivisions.body.division, "ALL");
  assert.ok(allDivisions.body.horses.every((row) => row.breed === "TB"));
});

test("pool-summary returns the breed filter and QH/TB breakdown counts", async () => {
  const omitted = await get("/api/challenge/pool-summary");
  assert.equal(omitted.status, 200);
  assert.equal(omitted.body.breed, "QH");
  assert.equal(typeof omitted.body.grossInflows, "number");
  assert.equal(omitted.body.bonusPool, omitted.body.pools.QH.bonusPool);

  const all = await get("/api/challenge/pool-summary?breed=ALL");
  assert.equal(all.status, 200);
  assert.equal(all.body.breed, "ALL");
  assert.equal(all.body.combinedPool, true);
  assert.equal(all.body.grossInflows, null);
  assert.equal(all.body.bonusPool, null);
  assert.equal(typeof all.body.combinedGrossInflows, "number");
  assert.ok(all.body.breeds.QH.activeHorses >= 1);
  assert.ok(all.body.breeds.QH.stallionSlots >= 1);
  assert.ok(all.body.breeds.TB.activeHorses >= 1);
  assert.ok(all.body.breeds.TB.stallionSlots >= 1);
  assert.equal(all.body.maxStallionSlots, 50);

  const tb = await get("/api/challenge/pool-summary?breed=TB&period=ytd");
  assert.equal(tb.status, 200);
  assert.equal(tb.body.breed, "TB");
  assert.equal(tb.body.period, "ytd");
  assert.equal(tb.body.activeStallionSlots, tb.body.breeds.TB.stallionSlots);
  assert.ok(tb.body.breeds.QH.stallionSlots >= 1);

  const qh = await get("/api/challenge/pool-summary?quarter=2027-Q1&breed=qh");
  assert.equal(qh.body.breed, "QH");
  assert.equal(qh.body.activeStallionSlots, qh.body.breeds.QH.stallionSlots);
});

test("GET /api/challenge/horses/:id includes breed on a nominated horse", async () => {
  const tb = await get(`/api/challenge/horses/${tbHorseId}?quarter=2027-Q1`);
  assert.equal(tb.status, 200);
  assert.equal(tb.body.nominated, true);
  assert.equal(tb.body.breed, "TB");

  const qh = await get(`/api/challenge/horses/${qhHorseId}?quarter=2027-Q1`);
  assert.equal(qh.status, 200);
  assert.equal(qh.body.breed, "QH");
});
