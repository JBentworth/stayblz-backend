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
const { persistProvisionalPayouts } = require("../dist/lib/challenge/ranking");

let database, db, server, origin, token, admin;
let qhHorseId, tbHorseId, qhSlotId, tbSlotId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  const adminId = "c0a1ad00-2222-4222-8222-222222222222";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [adminId, "challenge.breed.admin@example.test"]);
  await db.query("update accounts set platform_role='admin', first_name='Ada', last_name='Admin', email=$2 where id=$1", [
    adminId,
    "challenge.breed.admin@example.test",
  ]);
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
    username: "challenge.breed.admin@example.test",
    displayName: "Ada Admin",
    role: "admin",
    email: "challenge.breed.admin@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  qhSlotId = (await db.query("select id from challenge_stallion_slots where status='active' and breed='QH' order by slot_number limit 1")).rows[0].id;
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
});

async function get(path, bearer) {
  const res = await fetch(origin + path, bearer ? { headers: { authorization: "Bearer " + bearer } } : undefined);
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

test("QH and TB stallion waves, founding counts, and pricing stay independent", async () => {
  const qhQuote = await get("/api/challenge/pricing-quote?role=stallion&maresBred=30");
  assert.equal(qhQuote.status, 200);
  assert.equal(qhQuote.body.breed, "QH");
  assert.ok(qhQuote.body.slotNumber >= 51);

  const tbQuote = await get("/api/challenge/pricing-quote?role=stallion&maresBred=30&breed=TB");
  assert.equal(tbQuote.status, 200);
  assert.equal(tbQuote.body.breed, "TB");
  assert.equal(tbQuote.body.slotNumber, 1);
  assert.equal(tbQuote.body.waveTier, "founding_1");
  assert.equal(tbQuote.body.annualFee, 500);
  assert.equal(tbQuote.body.foundingSlotsRemaining, 50);

  const tbSlot = await nominate({
    kind: "stallion_slot",
    stallionName: "Into Mischief",
    equibaseSireId: "TB-SIRE-PROGRAM",
    breed: "TB",
    maresBredPerYear: 30,
  });
  assert.equal(tbSlot.status, 201);
  assert.equal(tbSlot.body.breed, "TB");
  assert.equal(tbSlot.body.waveTier, "founding_1");
  assert.equal(tbSlot.body.amount, 500);
  tbSlotId = tbSlot.body.slotId;
  const stored = (await db.query("select slot_number, breed, is_founding_slot from challenge_stallion_slots where id=$1", [tbSlotId])).rows[0];
  assert.equal(stored.breed, "TB");
  assert.equal(Number(stored.slot_number), 1);
  assert.equal(stored.is_founding_slot, true);

  await db.query("update challenge_stallion_slots set status='active', annual_fee_paid=true where id=$1", [tbSlotId]);
  await db.query(
    `insert into challenge_fee_ledger (quarter_id, kind, amount, stallion_slot_id, paid_on, breed)
     values ('2027-Q1', 'stallion_annual', 500, $1, '2027-01-02', 'TB')`,
    [tbSlotId],
  );

  const qhSlots = await get("/api/challenge/slots?breed=QH");
  const tbSlots = await get("/api/challenge/slots?breed=TB");
  assert.equal(qhSlots.body.slots.some((slot) => slot.breed === "TB"), false);
  assert.equal(tbSlots.body.slots.every((slot) => slot.breed === "TB"), true);
  assert.equal(tbSlots.body.nextSlotNumber, 2);
  assert.ok(qhSlots.body.nextSlotNumber >= 51);
  assert.equal(tbSlots.body.foundingSlotsRemaining, 49);
});

test("nomination fees fund only the sire breed pool and offspring follow the sire", async () => {
  qhHorseId = (
    await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'QH Program Colt', 'Quarter Horse', 'colt', 2025, 'First Down Dash', 'Dashin Follies') returning id",
      [CHALLENGE_DEMO_OWNERS[0].id],
    )
  ).rows[0].id;
  tbHorseId = (
    await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'TB Program Colt', 'Thoroughbred', 'colt', 2025, 'Into Mischief', $2) returning id",
      [CHALLENGE_DEMO_OWNERS[0].id, "Leslie's Lady"],
    )
  ).rows[0].id;

  const mismatch = await nominate({
    kind: "offspring",
    horseId: tbHorseId,
    sireSlotId: qhSlotId,
    damName: "Leslie's Lady",
    foalYear: 2025,
    ageCategory: "2yo",
    breed: "TB",
    registrationNumber: "TBPROG1",
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.code, "breed_mismatch");

  const qhNom = await nominate({
    kind: "offspring",
    horseId: qhHorseId,
    sireSlotId: qhSlotId,
    damName: "Dashin Follies",
    foalYear: 2025,
    ageCategory: "2yo",
    registrationNumber: "QHPROG1",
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
    registrationNumber: "TBPROG2",
  });
  assert.equal(tbNom.status, 201);
  assert.equal(tbNom.body.breed, "TB");

  await db.query(
    "update challenge_nominations set status='eligible', qtr_sustaining_paid=true, nomination_fee_paid=true where horse_id in ($1,$2)",
    [qhHorseId, tbHorseId],
  );
  await db.query(
    `insert into challenge_fee_ledger (quarter_id, kind, amount, nomination_id, paid_on, breed)
     values
      ('2027-Q1', 'two_yo_entry', 1000, $1, '2027-01-03', 'QH'),
      ('2027-Q1', 'two_yo_entry', 1000, $2, '2027-01-03', 'TB')`,
    [qhNom.body.nominationId, tbNom.body.nominationId],
  );
  await db.query(
    `insert into challenge_race_results
      (horse_id, quarter_id, track_code, track_name, race_date, race_number, race_class, finish_position, field_size, official_earnings, points_awarded)
     values
      ($1, '2027-Q1', 'LA', 'Los Alamitos', '2027-02-06', 5, 'Maiden', 1, 8, 18000, 30),
      ($2, '2027-Q1', 'CD', 'Churchill Downs', '2027-02-06', 4, 'Maiden', 1, 8, 18000, 40)`,
    [qhHorseId, tbHorseId],
  );

  const qhPool = await get("/api/challenge/pool-summary?breed=QH");
  const tbPool = await get("/api/challenge/pool-summary?breed=TB");
  assert.equal(qhPool.body.breed, "QH");
  assert.equal(tbPool.body.breed, "TB");
  assert.ok(tbPool.body.grossInflows >= 1500);
  assert.equal(tbPool.body.bonusPool, Math.round(tbPool.body.grossInflows * 0.8 * 100) / 100);
  assert.equal(tbPool.body.adminReserve, Math.round((tbPool.body.grossInflows - tbPool.body.bonusPool) * 100) / 100);
  assert.notEqual(qhPool.body.grossInflows, tbPool.body.grossInflows);
  assert.equal(qhPool.body.grossInflows, qhPool.body.pools.QH.grossInflows);
  assert.equal(tbPool.body.grossInflows, tbPool.body.pools.TB.grossInflows);

  const combined = await get("/api/challenge/pool-summary?breed=ALL");
  assert.equal(combined.body.combinedPool, true);
  assert.equal(combined.body.bonusPool, null);
  assert.equal(combined.body.pools.TB.grossInflows, tbPool.body.grossInflows);
});

test("leaderboard ranks and projected payouts never mix QH and TB", async () => {
  const qh = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG&breed=QH");
  const tb = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG&breed=TB");
  assert.equal(qh.status, 200);
  assert.equal(tb.status, 200);
  assert.ok(qh.body.horses.every((row) => row.breed === "QH"));
  assert.ok(tb.body.horses.every((row) => row.breed === "TB"));
  assert.equal(qh.body.horses.some((row) => row.horseId === tbHorseId), false);
  assert.equal(tb.body.horses.some((row) => row.horseId === qhHorseId), false);
  assert.equal(tb.body.horses[0].horseId, tbHorseId);
  assert.equal(tb.body.horses[0].rank, 1);
  assert.equal(tb.body.bonusPool, tb.body.pools.TB.bonusPool);
  assert.ok(tb.body.horses[0].projectedPayout > 0);
  const qhTop = qh.body.horses.find((row) => row.horseId === qhHorseId);
  assert.ok(qhTop);
  assert.notEqual(qh.body.bonusPool, tb.body.bonusPool);
});

test("provisional payouts, lock, and the payout ledger stay inside one breed", async () => {
  await persistProvisionalPayouts("2027-Q1");
  const payouts = (
    await db.query("select horse_id, breed, rank, total_award from challenge_quarterly_payouts where quarter_id='2027-Q1' and horse_id in ($1,$2)", [
      qhHorseId,
      tbHorseId,
    ])
  ).rows;
  const qhPay = payouts.find((row) => row.horse_id === qhHorseId);
  const tbPay = payouts.find((row) => row.horse_id === tbHorseId);
  assert.equal(qhPay.breed, "QH");
  assert.equal(tbPay.breed, "TB");
  assert.equal(Number(tbPay.rank), 1);

  const tbLedger = await get("/api/challenge/payout-ledger?quarter=2027-Q1&breed=TB", token);
  assert.equal(tbLedger.status, 200);
  assert.equal(tbLedger.body.breed, "TB");
  assert.ok(tbLedger.body.horses.every((row) => row.breed === "TB"));
  assert.equal(tbLedger.body.horses.some((row) => row.horseId === qhHorseId), false);

  const qhLedger = await get("/api/challenge/payout-ledger?quarter=2027-Q1", token);
  assert.equal(qhLedger.body.breed, "QH");
  assert.ok(qhLedger.body.horses.every((row) => row.breed === "QH"));
  assert.equal(qhLedger.body.horses.some((row) => row.horseId === tbHorseId), false);

  const lockTb = await fetch(origin + "/api/challenge/quarter/lock-and-disburse", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ quarter: "2027-Q1", breed: "TB" }),
  });
  const lockBody = await lockTb.json();
  assert.equal(lockTb.status, 200);
  assert.equal(lockBody.breed, "TB");
  const locks = (await db.query("select quarter_id, breed, status from challenge_quarter_locks where quarter_id='2027-Q1' order by breed")).rows;
  assert.deepEqual(
    locks.map((row) => row.breed),
    ["TB"],
  );
  const qhStatus = (await db.query("select payout_status from challenge_quarterly_payouts where horse_id=$1", [qhHorseId])).rows[0];
  assert.equal(qhStatus.payout_status, "provisional");
});

test("activity defaults to QH and can list TB without mixing headlines", async () => {
  const omitted = await get("/api/challenge/activity");
  assert.equal(omitted.status, 200);
  assert.equal(omitted.body.breed, "QH");
  assert.ok(omitted.body.events.every((row) => row.breed === "QH"));

  const tb = await get("/api/challenge/activity?breed=TB");
  assert.equal(tb.body.breed, "TB");
  assert.ok(tb.body.events.length >= 1);
  assert.ok(tb.body.events.every((row) => row.breed === "TB"));
});
