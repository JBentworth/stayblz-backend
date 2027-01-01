const { test } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_BARN_ASSISTANT = "on";

const { billCheck } = require("../dist/lib/barnBillCheck");
const { supabase } = require("../dist/lib/supabase");

test("bill check flags a logged shoeing with no farrier charge and a horse charge with no owner", async () => {
  const database = await installDatabase(supabase);
  const db = database.db;
  const ann = "a1111111-1111-4111-8111-111111111111";
  try {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
    const stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
    const ownerHorse = (await db.query("insert into owner_horses(owner_id, name) values ($1, 'Golden Gate') returning id", [ann])).rows[0].id;
    const horseId = (await db.query(
      "insert into member_horses(stable_id, inventory, tracking, created_by, owner_horse_id) values ($1, $2, '{}', $3, $4) returning id",
      [stableA, { horseName: "Golden Gate" }, ann, ownerHorse],
    )).rows[0].id;
    await db.query(
      "insert into care_records(horse_id, author_id, kind, record_on, notes) values ($1, $2, 'shoeing', '2026-12-10', 'Front shoes')",
      [ownerHorse, ann],
    );
    await db.query(
      `insert into billing_charges (stable_id, horse_id, horse_name, category, description, quantity, unit_cents, amount_cents, service_on, status, created_by)
       values ($1, $2, 'Golden Gate', 'training', 'Day rate', 1, 8500, 8500, '2026-12-10', 'unbilled', $3)`,
      [stableA, horseId, ann],
    );
    const result = await billCheck(stableA, "2026-12-31");
    assert.equal(result.ready, false);
    assert.equal(result.items.some((item) => /shoeing/.test(item.detail)), true);
    assert.equal(result.items.some((item) => item.kind === "no_owner"), true);
  } finally {
    await database.close();
  }
});
