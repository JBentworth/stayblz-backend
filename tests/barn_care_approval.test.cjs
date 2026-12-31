const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const care = require("../dist/lib/barnCareApproval");

test("a vet bill over the threshold waits, and an emergency needs a reason", () => {
  assert.equal(care.needsCareApproval("vet", 25000, 20000), true);
  assert.equal(care.needsCareApproval("vet", 15000, 20000), false);
  assert.equal(care.needsCareApproval("transport", 25000, 20000), false);
  assert.equal(care.needsCareApproval("farrier", 25000, 0), false);
});

test("confirming a held vet bill writes the charge only after approval", async () => {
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
    await assert.rejects(() => care.saveCareThreshold(stableA, ann, 20000, false), /Confirm/);
    await care.saveCareThreshold(stableA, ann, 20000, true);
    const held = await care.holdOrSaveCareBill({
      stableId: stableA,
      userId: ann,
      horseId,
      horseName: "Golden Gate",
      category: "vet",
      description: "Colic exam",
      costCents: 25000,
      markupBps: 0,
    });
    assert.equal(held.held, true);
    assert.equal((await db.query("select id from billing_charges where stable_id = $1", [stableA])).rows.length, 0);
    await assert.rejects(() => care.approveCareBill(stableA, ann, held.approvalId, false), /Confirm/);
    const approved = await care.approveCareBill(stableA, ann, held.approvalId, true);
    assert.equal(approved.held, false);
    const charges = (await db.query("select category, amount_cents from billing_charges where stable_id = $1", [stableA])).rows;
    assert.equal(charges.length, 1);
    assert.equal(charges[0].category, "vet");
    await assert.rejects(
      () => care.holdOrSaveCareBill({ stableId: stableA, userId: ann, horseId, horseName: "Golden Gate", category: "vet", description: "Emergency", costCents: 30000, markupBps: 0, emergency: true }),
      /emergency/,
    );
    const emergency = await care.holdOrSaveCareBill({
      stableId: stableA,
      userId: ann,
      horseId,
      horseName: "Golden Gate",
      category: "vet",
      description: "Emergency",
      costCents: 30000,
      markupBps: 0,
      emergency: true,
      emergencyReason: "Horse was colicking",
    });
    assert.equal(emergency.held, false);
    assert.equal((await db.query("select id from billing_charges where stable_id = $1", [stableA])).rows.length, 2);
  } finally {
    await database.close();
  }
});
