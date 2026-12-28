// Scratch database only. Applies 202701010004_sb079_billing_clients_indexes and its down file.
// Never touches production.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { MIGRATIONS } = require("./support/pgrest.cjs");

const UP = "202701010004_sb079_billing_clients_indexes.sql";
const DOWN = "202701010004_sb079_billing_clients_indexes.down.sql";
const NEW_INDEXES = [
  "accounts_lower_email",
  "billing_charges_stable_client_status",
  "billing_horse_owners_client_stable",
  "billing_invoices_stable_client_created",
  "billing_invoices_stable_open",
];
const KEPT_INDEXES = [
  "billing_charges_stable",
  "billing_clients_stable",
  "billing_horse_owners_stable",
  "billing_invoices_account",
  "billing_invoices_stable",
];

const sql = (file) => fs.readFileSync(path.join("migrations", file), "utf8");

async function indexNames(db, names) {
  const { rows } = await db.query(
    "select indexname from pg_indexes where schemaname = 'public' and indexname = any($1) order by indexname",
    [names],
  );
  return rows.map((row) => row.indexname);
}

test("SB-079 billing client indexes apply, re-apply, and roll back cleanly", async () => {
  assert.ok(MIGRATIONS.includes(UP), "the SB-079 index migration is in the test database list");
  const db = new PGlite();
  await db.exec(
    "create schema auth; create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}', raw_app_meta_data jsonb not null default '{}');" +
      "create role anon; create role authenticated; create role service_role bypassrls;" +
      "create schema storage; create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);",
  );
  for (const file of MIGRATIONS) {
    if (file !== UP) await db.exec(sql(file));
  }
  assert.deepEqual(await indexNames(db, NEW_INDEXES), [], "none of the SB-079 indexes exist before the migration");

  await db.exec(sql(UP));
  assert.deepEqual(await indexNames(db, NEW_INDEXES), NEW_INDEXES);
  await db.exec(sql(UP));
  assert.deepEqual(await indexNames(db, NEW_INDEXES), NEW_INDEXES, "re-running the up file is a no-op");

  const defs = await db.query(
    "select indexname, indexdef from pg_indexes where schemaname = 'public' and indexname = any($1)",
    [NEW_INDEXES],
  );
  const byName = Object.fromEntries(defs.rows.map((row) => [row.indexname, row.indexdef]));
  assert.match(byName.billing_invoices_stable_open, /WHERE \(status = 'open'::text\)/);
  assert.match(byName.billing_invoices_stable_client_created, /\(stable_id, client_id, created_at DESC\)/);
  assert.match(byName.billing_horse_owners_client_stable, /\(client_id, stable_id\)/);
  assert.match(byName.billing_charges_stable_client_status, /\(stable_id, client_id, status\)/);
  assert.match(byName.accounts_lower_email, /lower\(email\)/);

  await db.exec(sql(DOWN));
  assert.deepEqual(await indexNames(db, NEW_INDEXES), []);
  await db.exec(sql(DOWN));
  assert.deepEqual(await indexNames(db, NEW_INDEXES), [], "re-running the down file is a no-op");
  assert.deepEqual(await indexNames(db, KEPT_INDEXES), KEPT_INDEXES, "earlier indexes stay after rollback");

  await db.exec(sql(UP));
  assert.deepEqual(await indexNames(db, NEW_INDEXES), NEW_INDEXES, "the up file applies again after rollback");
  await db.close();
});
