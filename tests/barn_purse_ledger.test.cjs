const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const purse = require("../dist/lib/barnPurseLedger");

test("purse split takes the trainer percent, then splits the net by share", () => {
  const split = purse.splitPurse(100000, 1000, 0, [
    { clientId: "a", name: "Ada", shareBps: 6000 },
    { clientId: "b", name: "Bea", shareBps: 4000 },
  ]);
  assert.equal(split.trainerCents, 10000);
  assert.equal(split.netCents, 90000);
  assert.equal(split.partners[0].netCents, 54000);
  assert.equal(split.partners[1].netCents, 36000);
});

test("purse split refuses a trainer cut and barn stake over 100 percent", () => {
  assert.throws(() => purse.splitPurse(10000, 8000, 3000, []), /100%/);
});

test("confirming a purse credit writes each partner's net as an unbilled credit", async () => {
  const { installDatabase } = require("./support/pgrest.cjs");
  const { supabase } = require("../dist/lib/supabase");
  process.env.FEATURE_BARN_RACING_BOOKS = "on";
  const database = await installDatabase(supabase);
  const db = database.db;
  const ann = "a1111111-1111-4111-8111-111111111111";
  const clientA = "c3333333-3333-4333-8333-333333333333";
  const clientB = "d4444444-4444-4444-8444-444444444444";
  try {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
    const stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
    await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
    await db.query("insert into billing_clients(id, stable_id, name, email, created_by) values ($1, $2, 'Ada', 'ada@example.test', $3), ($4, $2, 'Bea', 'bea@example.test', $3)", [clientA, stableA, ann, clientB]);
    const horseId = (await db.query("insert into member_horses(stable_id, inventory, tracking, created_by) values ($1, $2, '{}', $3) returning id", [stableA, { horseName: "Golden Gate" }, ann])).rows[0].id;
    await db.query("insert into billing_horse_owners(horse_id, client_id, stable_id, share_bps) values ($1, $2, $3, 6000), ($1, $4, $3, 4000)", [horseId, clientA, stableA, clientB]);
    await assert.rejects(
      () => purse.savePurseStart(stableA, ann, { horseId, raceDate: "2026-12-01", track: "Golden Gate", earningsCents: 100000, creditBill: true, confirm: false }),
      /Confirm/,
    );
    const saved = await purse.savePurseStart(stableA, ann, { horseId, raceDate: "2026-12-01", track: "Golden Gate", earningsCents: 100000, creditBill: true, confirm: true });
    assert.equal(saved.credited, true);
    assert.equal(saved.creditChargeIds.length, 2);
    const charges = (await db.query("select client_id, category, amount_cents, status from billing_charges where stable_id = $1 order by amount_cents", [stableA])).rows;
    assert.equal(charges.length, 2);
    assert.equal(charges[0].category, "credit");
    assert.equal(Number(charges[0].amount_cents), -54000);
    assert.equal(Number(charges[1].amount_cents), -36000);
    assert.equal(charges[0].status, "unbilled");
    const starts = await purse.listPurseStarts(stableA, horseId);
    assert.equal(starts[0].credited, true);
    assert.equal(starts[0].netCents, 90000);
  } finally {
    delete process.env.FEATURE_BARN_RACING_BOOKS;
    await database.close();
  }
});
