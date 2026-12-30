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

let database, db, server, origin, ownerToken, otherToken;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
  ownerToken = auth.createSession({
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
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(ownerToken);
  auth.destroySession(otherToken);
  await new Promise((resolve) => server.close(resolve));
});

async function get(path, token) {
  const res = await fetch(origin + path, token ? { headers: { authorization: "Bearer " + token } } : undefined);
  return { status: res.status, body: await res.json() };
}

test("GET /api/challenge/my-slots requires auth and returns only the caller's stallion slots", async () => {
  const denied = await get("/api/challenge/my-slots");
  assert.equal(denied.status, 401);

  const mine = await get("/api/challenge/my-slots", ownerToken);
  assert.equal(mine.status, 200);
  assert.ok(Array.isArray(mine.body.slots));
  assert.ok(mine.body.slots.length >= 1);

  const owned = await db.query("select id, slot_number, stallion_name, owner_user_id from challenge_stallion_slots where owner_user_id = $1 order by slot_number", [
    CHALLENGE_DEMO_OWNERS[0].id,
  ]);
  const otherOwned = await db.query("select id from challenge_stallion_slots where owner_user_id = $1", [CHALLENGE_DEMO_OWNERS[1].id]);
  assert.equal(mine.body.slots.length, owned.rows.length);
  const returnedIds = new Set(mine.body.slots.map((slot) => slot.slotId));
  for (const row of owned.rows) assert.ok(returnedIds.has(row.id));
  for (const row of otherOwned.rows) assert.equal(returnedIds.has(row.id), false);

  const first = mine.body.slots[0];
  for (const field of [
    "slotId",
    "slotNumber",
    "stallionName",
    "equibaseSireId",
    "breed",
    "wave",
    "lockedRenewalFee",
    "maresBred",
    "swapsUsed",
    "swapsAllowed",
    "status",
  ]) {
    assert.ok(field in first, `missing ${field}`);
  }
  assert.equal(first.slotNumber, owned.rows[0].slot_number);
  assert.equal(first.stallionName, owned.rows[0].stallion_name);
  assert.ok(["early_founding", "founding_tier2", "founding_tier3", "growth", "open"].includes(first.wave));
  assert.equal(first.swapsAllowed, 1);
  assert.equal("owner_user_id" in first, false);
  assert.equal("ownerUserId" in first, false);

  const theirs = await get("/api/challenge/my-slots", otherToken);
  assert.equal(theirs.status, 200);
  const theirIds = new Set(theirs.body.slots.map((slot) => slot.slotId));
  for (const row of owned.rows) assert.equal(theirIds.has(row.id), false);
  assert.equal(theirs.body.slots.length, otherOwned.rows.length);
});

test("GET /api/challenge/pool-summary includes activeNominatedHorses for the requested scope", async () => {
  const omitted = await get("/api/challenge/pool-summary");
  assert.equal(omitted.status, 200);
  assert.equal(omitted.body.breed, "QH");
  assert.equal(typeof omitted.body.activeNominatedHorses, "number");
  assert.equal(typeof omitted.body.activeStallionSlots, "number");
  assert.equal(typeof omitted.body.grossInflows, "number");
  assert.ok(omitted.body.activeNominatedHorses >= 1);

  const all = await get("/api/challenge/pool-summary?breed=ALL");
  assert.equal(all.body.breed, "ALL");
  assert.equal(all.body.combinedPool, true);
  const expected = await db.query(
    "select count(*)::int as n from challenge_nominations where status <> 'lapsed' and (active_quarter is null or active_quarter = '2027-Q1')",
  );
  assert.equal(all.body.activeNominatedHorses, expected.rows[0].n);
  assert.equal(all.body.activeNominatedHorses, all.body.breeds.QH.activeHorses + all.body.breeds.TB.activeHorses);
  assert.equal(omitted.body.activeNominatedHorses, omitted.body.breeds.QH.activeHorses);

  const tb = await get("/api/challenge/pool-summary?breed=TB");
  assert.equal(tb.status, 200);
  assert.equal(tb.body.activeNominatedHorses, tb.body.breeds.TB.activeHorses);

  const qh = await get("/api/challenge/pool-summary?quarter=2027-Q1&breed=QH");
  assert.equal(qh.body.activeNominatedHorses, qh.body.breeds.QH.activeHorses);

  const ytd = await get("/api/challenge/pool-summary?period=ytd");
  assert.equal(ytd.status, 200);
  assert.equal(ytd.body.activeNominatedHorses, all.body.activeNominatedHorses);
});

test("GET /api/challenge/nomination-catalog hides placeholders, dedupes names, and sorts A-Z", async () => {
  const ownerId = CHALLENGE_DEMO_OWNERS[0].id;
  await db.query(
    `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values
      ($1, 'Pending', 'Quarter Horse', 'colt', 2025, 'First Down Dash', 'Dashin Follies'),
      ($1, 'SB Hoonagain', 'Quarter Horse', 'colt', 2025, 'First Down Dash', 'Dashin Follies'),
      ($1, 'Sb Hoonagain', 'Quarter Horse', 'filly', 2025, 'First Down Dash', 'Dashin Follies'),
      ($1, '  ', 'Quarter Horse', 'colt', 2025, 'First Down Dash', 'Dashin Follies'),
      ($1, 'Zebra Cartel', 'Quarter Horse', 'colt', 2025, 'First Down Dash', 'Dashin Follies')`,
    [ownerId],
  );

  const catalog = await get("/api/challenge/nomination-catalog", ownerToken);
  assert.equal(catalog.status, 200);
  const names = catalog.body.horses.map((horse) => horse.horseName);
  assert.equal(names.includes("Pending"), false);
  assert.equal(names.some((name) => !String(name ?? "").trim()), false);
  const folded = names.map((name) => String(name).trim().toLowerCase().replace(/\s+/g, " "));
  assert.equal(folded.filter((name) => name === "sb hoonagain").length, 1);
  assert.ok(names.includes("Zebra Cartel"));
  const sorted = [...names].sort((a, b) => String(a).localeCompare(String(b), undefined, { sensitivity: "base" }));
  assert.deepEqual(names, sorted);
});
