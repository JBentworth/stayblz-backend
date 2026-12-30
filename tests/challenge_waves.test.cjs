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
const { pendingSireEnrolledAlerts, clearSireEnrolledAlerts } = require("../dist/lib/challenge/activity");

let database, db, server, origin, token, otherToken, admin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3, email=$4 where id=$1", [
      owner.id,
      owner.first,
      owner.last,
      owner.email,
    ]);
  }
  const adminId = "c0a1ad00-1111-4111-8111-111111111111";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [adminId, "challenge.admin@example.test"]);
  await db.query("update accounts set platform_role='admin', first_name='Ada', last_name='Admin', email=$2 where id=$1", [
    adminId,
    "challenge.admin@example.test",
  ]);
  token = auth.createSession({
    id: CHALLENGE_DEMO_OWNERS[0].id,
    username: CHALLENGE_DEMO_OWNERS[0].email,
    displayName: "Riley Hart",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[0].email,
  });
  otherToken = auth.createSession({
    id: CHALLENGE_DEMO_OWNERS[1].id,
    username: CHALLENGE_DEMO_OWNERS[1].email,
    displayName: "Morgan Vega",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[1].email,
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
  auth.destroySession(otherToken);
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
});

async function json(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (!headers.authorization && !headers.Authorization) headers.authorization = "Bearer " + token;
  const res = await fetch(origin + path, { ...options, headers });
  return { status: res.status, body: await res.json() };
}

async function nominate(body, bearer = token) {
  return json("/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + bearer },
    body: JSON.stringify(body),
  });
}

async function fillSlotsThrough(lastSlot) {
  const existing = (await db.query("select coalesce(max(slot_number),0)::int as n from challenge_stallion_slots")).rows[0].n;
  for (let slot = existing + 1; slot <= lastSlot; slot += 1) {
    const wave = slot <= 10 ? "founding_1" : slot <= 25 ? "founding_2" : slot <= 50 ? "founding_3" : slot <= 100 ? "growth" : "open";
    await db.query(
      `insert into challenge_stallion_slots
        (slot_number, stallion_name, equibase_sire_id, owner_user_id, status, enrollment_year, annual_fee_paid, wave_tier, is_founding_slot, locked_renewal_fee, mares_bred_per_year, transferable)
       values ($1, $2, $3, $4, 'active', 2027, true, $5, $6, $7, 25, true)`,
      [
        slot,
        `Fill Stallion ${slot}`,
        `QH-FILL-${slot}`,
        CHALLENGE_DEMO_OWNERS[0].id,
        wave,
        slot <= 50,
        slot <= 10 ? 500 : slot <= 25 ? 1500 : slot <= 50 ? 2500 : null,
      ],
    );
  }
}

test("config, slots, and pricing-quote expose the five-step uncapped wave ladder", async () => {
  const config = await json("/api/challenge/config");
  assert.equal(config.status, 200);
  assert.equal(config.body.uncappedStallions, true);
  assert.equal(config.body.founding1Fee, 500);
  assert.equal(config.body.founding2Fee, 1500);
  assert.equal(config.body.founding3Fee, 2500);
  assert.equal(config.body.growthWaveFee, 4000);
  assert.equal(config.body.openWaveFee, 5000);
  assert.equal(config.body.waveLadder.length, 5);
  assert.equal(config.body.currentWave, "founding_1");
  assert.equal(config.body.foundingSlotsRemaining, 50);

  const quote = await json("/api/challenge/pricing-quote?role=stallion&maresBred=30");
  assert.equal(quote.status, 200);
  assert.equal(quote.body.waveTier, "founding_1");
  assert.equal(quote.body.annualFee, 500);
  assert.equal(quote.body.bookSize, "mid");
  assert.equal(quote.body.waveLadder.length, 5);

  const small = await json("/api/challenge/pricing-quote?role=stallion&maresBred=12");
  assert.equal(small.body.annualFee, 300);
  const commercial = await json("/api/challenge/pricing-quote?role=stallion&maresBred=80");
  assert.equal(commercial.body.annualFee, 700);

  const slots = await json("/api/challenge/slots");
  assert.equal(slots.status, 200);
  assert.equal(slots.body.uncapped, true);
  assert.equal(slots.body.feeSchedule.waveLadder.length, 5);
});

test("enrollment walks founding_1, founding_2, founding_3, growth, and open without a waitlist wall", async () => {
  clearSireEnrolledAlerts();
  await db.query(
    "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'Sire Alert Colt', 'Quarter Horse', 'colt', 2025, 'Early Founding Dash', 'Dashin Follies')",
    [CHALLENGE_DEMO_OWNERS[1].id],
  );

  const first = await nominate({
    kind: "stallion_slot",
    stallionName: "Early Founding Dash",
    equibaseSireId: "QH-WAVE-1",
    maresBredPerYear: 30,
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.waveTier, "founding_1");
  assert.equal(first.body.amount, 500);
  assert.equal(first.body.isFoundingSlot, true);
  assert.equal(first.body.lockedRenewalFee, 500);
  await db.query("update challenge_stallion_slots set status='active', annual_fee_paid=true where id=$1", [first.body.slotId]);

  await fillSlotsThrough(10);
  const tier2 = await nominate({
    kind: "stallion_slot",
    stallionName: "Founding Two Dash",
    equibaseSireId: "QH-WAVE-11",
    maresBredPerYear: 30,
  });
  assert.equal(tier2.status, 201);
  assert.equal(tier2.body.waveTier, "founding_2");
  assert.equal(tier2.body.amount, 1500);
  assert.equal(tier2.body.lockedRenewalFee, 1500);

  await fillSlotsThrough(25);
  const tier3 = await nominate({
    kind: "stallion_slot",
    stallionName: "Founding Three Dash",
    equibaseSireId: "QH-WAVE-26",
    maresBredPerYear: 12,
  });
  assert.equal(tier3.status, 201);
  assert.equal(tier3.body.waveTier, "founding_3");
  assert.equal(tier3.body.amount, 1500);

  await fillSlotsThrough(50);
  const growth = await nominate({
    kind: "stallion_slot",
    stallionName: "Growth Wave Dash",
    equibaseSireId: "QH-WAVE-51",
    maresBredPerYear: 30,
  });
  assert.equal(growth.status, 201);
  assert.equal(growth.body.waveTier, "growth");
  assert.equal(growth.body.amount, 4000);
  assert.equal(growth.body.isFoundingSlot, false);
  assert.equal(growth.body.waitlisted, undefined);

  await fillSlotsThrough(100);
  const open = await nominate({
    kind: "stallion_slot",
    stallionName: "Open Wave Dash",
    equibaseSireId: "QH-WAVE-101",
    maresBredPerYear: 80,
  });
  assert.equal(open.status, 201);
  assert.equal(open.body.waveTier, "open");
  assert.equal(open.body.amount, 7000);
  assert.equal(open.body.uncappedStallions, true);

  const quote = await json("/api/challenge/pricing-quote?role=stallion&maresBred=30");
  assert.equal(quote.body.currentWave, "open");
  assert.equal(quote.body.foundingSlotsRemaining, 0);

  const activity = await json("/api/challenge/activity");
  assert.equal(activity.status, 200);
  assert.ok(activity.body.events.length >= 1);
  assert.equal(activity.body.events[0].eventType, "stallion_enrolled");
  assert.match(activity.body.events.find((row) => row.slotNumber === 1).headline, /Founding Rate locked/);

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(pendingSireEnrolledAlerts().some((row) => row.stallionName === "Early Founding Dash"));
});

test("slot owner can swap a stallion once per season and keep nominated offspring grandfathered", async () => {
  const slot = (
    await db.query("select id, slot_number from challenge_stallion_slots where stallion_name='Early Founding Dash'")
  ).rows[0];
  const horse = (
    await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'Grandfather Colt', 'Quarter Horse', 'colt', 2025, 'Early Founding Dash', 'Dashin Follies') returning id",
      [CHALLENGE_DEMO_OWNERS[0].id],
    )
  ).rows[0];
  const nominated = await nominate({
    kind: "offspring",
    horseId: horse.id,
    sireSlotId: slot.id,
    damName: "Dashin Follies",
    foalYear: 2025,
    ageCategory: "2yo",
  });
  assert.equal(nominated.status, 201);

  const denied = await json(`/api/challenge/slots/${slot.id}/swap-stallion`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + otherToken },
    body: JSON.stringify({ stallionName: "Stolen Swap", equibaseSireId: "QH-SWAP-NO" }),
  });
  assert.equal(denied.status, 403);

  const swapped = await json(`/api/challenge/slots/${slot.id}/swap-stallion`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ stallionName: "Replacement Dash", equibaseSireId: "QH-SWAP-1" }),
  });
  assert.equal(swapped.status, 200);
  assert.equal(swapped.body.stallionName, "Replacement Dash");
  assert.equal(swapped.body.grandfatheredNominations, 1);
  assert.equal(swapped.body.swapsUsedThisSeason, 1);

  const still = (await db.query("select sire_slot_id from challenge_nominations where horse_id=$1", [horse.id])).rows[0];
  assert.equal(still.sire_slot_id, slot.id);

  const again = await json(`/api/challenge/slots/${slot.id}/swap-stallion`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ stallionName: "Second Swap", equibaseSireId: "QH-SWAP-2" }),
  });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "swap_limit");
});

test("founding program-slot transfer keeps is_founding_slot and locked_renewal_fee", async () => {
  const slot = (
    await db.query(
      "select id, is_founding_slot, locked_renewal_fee from challenge_stallion_slots where slot_number=11",
    )
  ).rows[0];
  await db.query("update challenge_stallion_slots set owner_user_id=$2, status='active' where id=$1", [
    slot.id,
    CHALLENGE_DEMO_OWNERS[0].id,
  ]);

  const transferred = await json(`/api/challenge/slots/${slot.id}/transfer`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ toUserId: CHALLENGE_DEMO_OWNERS[1].id }),
  });
  assert.equal(transferred.status, 200);
  assert.equal(transferred.body.toUserId, CHALLENGE_DEMO_OWNERS[1].id);
  assert.equal(transferred.body.isFoundingSlot, true);
  assert.equal(Number(transferred.body.lockedRenewalFee), 1500);

  const stored = (
    await db.query("select owner_user_id, is_founding_slot, locked_renewal_fee from challenge_stallion_slots where id=$1", [
      slot.id,
    ])
  ).rows[0];
  assert.equal(stored.owner_user_id, CHALLENGE_DEMO_OWNERS[1].id);
  assert.equal(stored.is_founding_slot, true);
  assert.equal(Number(stored.locked_renewal_fee), 1500);
});

test("admin can pressure-test wave prices and horse fees without a deploy", async () => {
  const denied = await json("/api/challenge/admin/config", {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ founding1Fee: 550 }),
  });
  assert.equal(denied.status, 403);

  const updated = await json("/api/challenge/admin/config", {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({
      founding1Fee: 550,
      founding2Fee: 1600,
      founding3Fee: 2600,
      growthWaveFee: 4100,
      openWaveFee: 5100,
      smallBookMultiplier: 0.5,
      weanlingFee: 750,
      yearlingFee: 750,
      twoYoEntryFee: 1100,
      quarterlySustainingFee: 525,
    }),
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.founding1Fee, 550);
  assert.equal(updated.body.founding2Fee, 1600);
  assert.equal(updated.body.growthWaveFee, 4100);
  assert.equal(updated.body.weanlingFee, 750);
  assert.equal(updated.body.quarterlySustainingFee, 525);

  const quote = await json("/api/challenge/pricing-quote?role=stallion&maresBred=30");
  assert.equal(quote.body.waveLadder[0].baseFee, 550);

  const badSplit = await json("/api/challenge/admin/config", {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ pursePoolSplit: 70, adminReserveSplit: 20 }),
  });
  assert.equal(badSplit.status, 400);
  assert.equal(badSplit.body.code, "invalid_split");

  const split = await json("/api/challenge/admin/config", {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ pursePoolSplit: 75 }),
  });
  assert.equal(split.status, 200);
  assert.equal(split.body.pursePoolSplit, 75);
  assert.equal(split.body.adminReserveSplit, 25);

  const restored = await json("/api/challenge/admin/config", {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ pursePoolSplit: 80, adminReserveSplit: 20 }),
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.pursePoolSplit, 80);
  assert.equal(restored.body.adminReserveSplit, 20);
});

test("activity ticker filters by breed and lists newest events first", async () => {
  await db.query(
    `insert into challenge_activity_events (event_type, breed, headline, pool_delta_cents, slot_number, stallion_name)
     values ('stallion_enrolled', 'TB', 'TB slot claimed', 100, 200, 'TB Sire')`,
  );
  const tb = await json("/api/challenge/activity?breed=TB");
  assert.equal(tb.status, 200);
  assert.ok(tb.body.events.every((row) => row.breed === "TB"));
  const all = await json("/api/challenge/activity");
  assert.ok(all.body.events.length <= 20);
  if (all.body.events.length >= 2) {
    assert.ok(Date.parse(all.body.events[0].createdAt) >= Date.parse(all.body.events[1].createdAt));
  }
});
