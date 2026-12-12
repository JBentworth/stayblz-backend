// Scratch database only. Applies 202612120006 and its down file. Never touches production.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { MIGRATIONS } = require("./support/pgrest.cjs");

test("the registry document migration applies and reverses without touching earlier tables", async () => {
  const db = new PGlite();
  await db.exec(
    "create schema auth; create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}', raw_app_meta_data jsonb not null default '{}');" +
      "create role anon; create role authenticated; create role service_role bypassrls;" +
      "create schema storage; create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);",
  );
  for (const file of MIGRATIONS) {
    await db.exec(fs.readFileSync(path.join("migrations", file), "utf8"));
  }
  const up = await db.query(
    "select to_regclass('public.registry_document_filings') as filings, to_regclass('public.horse_documents') as docs, to_regclass('public.owner_horses') as horses, to_regclass('public.owner_horse_papers') as papers",
  );
  assert.equal(up.rows[0].filings, "registry_document_filings");
  assert.equal(up.rows[0].docs, "horse_documents");
  assert.ok(up.rows[0].horses);
  assert.ok(up.rows[0].papers);
  const reports = await db.query("select to_regclass('public.breeding_reports') as reports, to_regclass('public.breeding_report_agents') as agents");
  assert.equal(reports.rows[0].reports, "breeding_reports");
  assert.equal(reports.rows[0].agents, "breeding_report_agents");

  const markings = await db.query("select to_regclass('public.horse_registration_photos') as photos, to_regclass('public.horse_registration_markings') as marks");
  assert.equal(markings.rows[0].photos, "horse_registration_photos");
  assert.equal(markings.rows[0].marks, "horse_registration_markings");

  await db.exec(fs.readFileSync(path.join("migrations", "202612120008_horse_registration_markings.down.sql"), "utf8"));
  const markingsDown = await db.query("select to_regclass('public.horse_registration_photos') as photos, to_regclass('public.breeding_reports') as reports");
  assert.equal(markingsDown.rows[0].photos, null);
  assert.equal(markingsDown.rows[0].reports, "breeding_reports");

  await db.exec(fs.readFileSync(path.join("migrations", "202612120007_stallion_breeding_reports.down.sql"), "utf8"));
  const reportsDown = await db.query("select to_regclass('public.breeding_reports') as reports, to_regclass('public.registry_document_filings') as filings");
  assert.equal(reportsDown.rows[0].reports, null);
  assert.equal(reportsDown.rows[0].filings, "registry_document_filings");

  await db.exec(fs.readFileSync(path.join("migrations", "202612120006_registry_document_center.down.sql"), "utf8"));
  const down = await db.query(
    "select to_regclass('public.registry_document_filings') as filings, to_regclass('public.horse_documents') as docs, to_regclass('public.owner_horses') as horses, to_regclass('public.owner_horse_papers') as papers",
  );
  assert.equal(down.rows[0].filings, null);
  assert.equal(down.rows[0].docs, null);
  assert.equal(down.rows[0].horses, "owner_horses");
  assert.equal(down.rows[0].papers, "owner_horse_papers");
  await db.close();
});
