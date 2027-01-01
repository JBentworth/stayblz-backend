const { test } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { horsePnl } = require("../dist/lib/barnHorsePnl");
const { supabase } = require("../dist/lib/supabase");

test("horse and owner profit counts sent invoice lines in the date range", async () => {
  const database = await installDatabase(supabase);
  const db = database.db;
  const ann = "a1111111-1111-4111-8111-111111111111";
  try {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
    const stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
    const ada = (await db.query("insert into billing_clients(stable_id, name, email) values ($1, 'Ada', 'ada@example.test') returning id", [stableA])).rows[0].id;
    const horseId = (await db.query("insert into member_horses(stable_id, inventory, tracking, created_by) values ($1, $2, '{}', $3) returning id", [stableA, { horseName: "Golden Gate" }, ann])).rows[0].id;
    const invoice = (await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, client_id, bill_to, status, number, issued_at, created_by)
       values ('stable', $1, 'stable', $2, '{"name":"Ada"}', 'open', 'QA-1', '2026-12-15', $3) returning id`,
      [stableA, ada, ann],
    )).rows[0].id;
    await db.query(
      `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents, horse_id, horse_name, service_on)
       values ($1, 0, 'board', 'Board', 1, 8000, 8000, $2, 'Golden Gate', '2026-12-10'),
              ($1, 1, 'vet', 'Old vet', 1, 2000, 2000, $2, 'Golden Gate', '2026-11-01')`,
      [invoice, horseId],
    );
    const draft = (await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, client_id, bill_to, status, created_by)
       values ('stable', $1, 'stable', $2, '{"name":"Ada"}', 'draft', $3) returning id`,
      [stableA, ada, ann],
    )).rows[0].id;
    await db.query(
      `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents, horse_id, horse_name, service_on)
       values ($1, 0, 'board', 'Draft board', 1, 5000, 5000, $2, 'Golden Gate', '2026-12-12')`,
      [draft, horseId],
    );
    await db.query(
      `insert into billing_charges (stable_id, horse_id, horse_name, category, description, quantity, unit_cents, amount_cents, cost_cents, service_on, status, created_by)
       values ($1, $2, 'Golden Gate', 'vet', 'Vet pass-through', 1, 4500, 4500, 4000, '2026-12-11', 'unbilled', $3)`,
      [stableA, horseId, ann],
    );
    await db.query(
      `insert into barn_purse_starts (stable_id, horse_id, race_date, track, earnings_cents, trainer_cents, stake_cents, net_cents, splits, created_by)
       values ($1, $2, '2026-12-14', 'QA Park', 10000, 1000, 0, 9000, $3::jsonb, $4)`,
      [stableA, horseId, JSON.stringify([{ clientId: ada, name: "Ada", shareBps: 10000, netCents: 9000 }]), ann],
    );
    const report = await horsePnl(stableA, "2026-12-01", "2026-12-31");
    assert.equal(report.billedCents, 8000);
    assert.equal(report.purseCents, 10000);
    assert.equal(report.incomeCents, 18000);
    assert.equal(report.expenseCents, 4000);
    assert.equal(report.horses[0].name, "Golden Gate");
    assert.equal(report.horses[0].expenseCents, 4000);
    assert.equal(report.horses[0].purseCents, 10000);
    assert.equal(report.owners[0].name, "Ada");
    assert.equal(report.owners[0].paidCents, 8000);
    assert.equal(report.owners[0].earnedCents, 9000);
    assert.equal(report.owners[0].paidForItselfCents, 1000);
    assert.equal(report.lines.some((line) => line.kind === "expense" && line.amountCents === 4000), true);
    assert.equal(report.lines.some((line) => line.kind === "purse" && line.amountCents === 10000), true);
  } finally {
    await database.close();
  }
});
