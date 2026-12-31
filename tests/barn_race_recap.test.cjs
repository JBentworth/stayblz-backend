const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const recap = require("../dist/lib/barnRaceRecap");

test("start costs keep only positive amounts and known categories", () => {
  const costs = recap.normalizeStartCosts([
    { category: "jockey", description: "Jockey fee", amountCents: 15000 },
    { category: "vet", description: "Skip", amountCents: 2000 },
    { category: "race_fees", description: "Entry", amountCents: 0 },
  ]);
  assert.equal(costs.length, 2);
  assert.equal(costs[0].category, "jockey");
  assert.equal(costs[1].category, "race_fees");
  assert.equal(costs[1].amountCents, 2000);
});

test("confirming a race recap saves the finish and writes start costs", async () => {
  const { installDatabase } = require("./support/pgrest.cjs");
  const { supabase } = require("../dist/lib/supabase");
  const database = await installDatabase(supabase);
  const db = database.db;
  const ann = "a1111111-1111-4111-8111-111111111111";
  try {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
    const stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
    await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
    const horseId = (await db.query("insert into member_horses(stable_id, inventory, tracking, created_by) values ($1, $2, '{}', $3) returning id", [stableA, { horseName: "Golden Gate" }, ann])).rows[0].id;
    await assert.rejects(
      () => recap.saveRaceRecap(stableA, ann, { horseId, raceDate: "2026-12-01", track: "Golden Gate", finish: "2nd", notes: "Good trip", photoName: "", startCosts: [{ category: "race_fees", description: "Entry fee", amountCents: 25000 }], confirm: false }),
      /Confirm/,
    );
    const saved = await recap.saveRaceRecap(stableA, ann, {
      horseId,
      raceDate: "2026-12-01",
      track: "Golden Gate",
      finish: "2nd",
      notes: "Good trip",
      photoName: "finish.jpg",
      startCosts: [{ category: "race_fees", description: "Entry fee", amountCents: 25000 }, { category: "jockey", description: "Jockey fee", amountCents: 15000 }],
      confirm: true,
    });
    assert.equal(saved.chargeIds.length, 2);
    const charges = (await db.query("select category, amount_cents, status from billing_charges where stable_id = $1 order by amount_cents", [stableA])).rows;
    assert.equal(charges.length, 2);
    assert.equal(charges[0].category, "jockey");
    assert.equal(Number(charges[0].amount_cents), 15000);
    assert.equal(charges[1].category, "race_fees");
    const listed = await recap.listRaceRecaps(stableA, horseId);
    assert.equal(listed[0].finish, "2nd");
    assert.equal(listed[0].photoName, "finish.jpg");
    assert.equal(listed[0].billed, true);
    assert.equal(Array.isArray(saved.delivery.emailed), true);
    assert.equal(saved.delivery.emailed.length, 0);
  } finally {
    await database.close();
  }
});
