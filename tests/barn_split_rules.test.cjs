const { test } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { saveShareChange, saveSplitRule } = require("../dist/lib/barnSplitRules");
const { supabase } = require("../dist/lib/supabase");

test("a vet split rule bills one client, and a dated share change applies from its start date", async () => {
  const database = await installDatabase(supabase);
  const db = database.db;
  const ann = "a1111111-1111-4111-8111-111111111111";
  try {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
    const stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
    await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
    const ada = (await db.query("insert into billing_clients(stable_id, name, email) values ($1, 'Ada', 'ada@example.test') returning id", [stableA])).rows[0].id;
    const bea = (await db.query("insert into billing_clients(stable_id, name, email) values ($1, 'Bea', 'bea@example.test') returning id", [stableA])).rows[0].id;
    const horseId = (await db.query("insert into member_horses(stable_id, inventory, tracking, created_by) values ($1, $2, '{}', $3) returning id", [stableA, { horseName: "Golden Gate" }, ann])).rows[0].id;
    await db.query("select public.billing_set_owners($1, $2, $3::jsonb)", [stableA, horseId, JSON.stringify([{ clientId: ada, shareBps: 5000 }, { clientId: bea, shareBps: 5000 }])]);
    await saveSplitRule(stableA, ann, { category: "vet", mode: "client", clientId: ada, confirm: true });
    await saveShareChange(stableA, ann, horseId, { effectiveOn: "2026-12-15", owners: [{ clientId: bea, shareBps: 10000 }], confirm: true });
    await db.query(
      `insert into billing_charges (stable_id, horse_id, horse_name, category, description, quantity, unit_cents, amount_cents, service_on, status, created_by)
       values ($1, $2, 'Golden Gate', 'vet', 'Vet exam', 1, 10000, 10000, '2026-12-10', 'unbilled', $3),
              ($1, $2, 'Golden Gate', 'board', 'Board before', 1, 8000, 8000, '2026-12-10', 'unbilled', $3),
              ($1, $2, 'Golden Gate', 'board', 'Board after', 1, 8000, 8000, '2026-12-20', 'unbilled', $3)`,
      [stableA, horseId, ann],
    );
    const billed = await db.query("select public.billing_bill_owners($1, $2, '2026-12-31', null) as result", [stableA, ann]);
    const invoices = billed.rows[0].result.invoices;
    const byClient = Object.fromEntries(invoices.map((invoice) => [invoice.clientId || invoice.billTo?.name, invoice]));
    const lines = (await db.query(
      `select c.name, l.description, l.amount_cents
         from billing_invoice_lines l
         join billing_invoices i on i.id = l.invoice_id
         join billing_clients c on c.id = i.client_id
        where i.stable_id = $1
        order by l.description, c.name`,
      [stableA],
    )).rows;
    const vet = lines.filter((row) => row.description === "Vet exam");
    assert.equal(vet.length, 1);
    assert.equal(vet[0].name, "Ada");
    assert.equal(Number(vet[0].amount_cents), 10000);
    const before = lines.filter((row) => row.description === "Board before");
    assert.equal(before.length, 2);
    const after = lines.filter((row) => row.description === "Board after");
    assert.equal(after.length, 1);
    assert.equal(after[0].name, "Bea");
    assert.equal(Boolean(byClient), true);
  } finally {
    await database.close();
  }
});
