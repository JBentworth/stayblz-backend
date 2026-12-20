// Printable catalog-style pedigree pages saved on a horse profile.
// Facts come only from the in-memory Stayblz database. Nothing is invented.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const member = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token;
let horseId, siblingId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [member, "ann@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [member, "ann@example.test", "Ann", "Archer"]);
  token = auth.createSession({ id: member, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });

  horseId = (
    await db.query(
      `insert into racing_horses (name, country, foaled_year, sex, color, sire, dam, dam_sire, breeder, breed)
       values ('Catalog Page Star', 'US', 2022, 'filly', 'bay', 'Real Sire', 'Real Dam', 'Real Damsire', 'Real Breeder', 'thoroughbred')
       returning id`,
    )
  ).rows[0].id;
  siblingId = (
    await db.query(
      `insert into racing_horses (name, country, foaled_year, sex, sire, dam, breed)
       values ('Catalog Page Sib', 'US', 2020, 'colt', 'Other Sire', 'Real Dam', 'thoroughbred')
       returning id`,
    )
  ).rows[0].id;
  await db.query(
    `insert into racing_horses (name, country, foaled_year, sex, sire, dam, breed)
     values ('Real Sire', 'US', 2012, 'horse', 'Grandsire', 'Sire Dam', 'thoroughbred')`,
  );

  const house = (await db.query(`insert into auction_houses (name, slug, breed) values ('Keeneland', 'keeneland', 'TB') returning id`)).rows[0].id;
  const sale = (
    await db.query(
      `insert into auction_sales (house_id, breed, sale_code, name, year, start_date, catalog_url, source)
       values ($1, 'TB', 'sep22', 'Keeneland September 2022', 2022, '2022-09-12', 'https://www.keeneland.com/catalog.pdf', 'keeneland')
       returning id`,
      [house],
    )
  ).rows[0].id;
  await db.query(
    `insert into auction_hips (sale_id, breed, hip, horse_name, name_key, sire, dam, damsire, foaling_year, sex, color, consignor, source_pdf_url)
     values ($1, 'TB', '12', 'Catalog Page Star', 'catalog page star', 'Real Sire', 'Real Dam', 'Real Damsire', 2022, 'filly', 'bay', 'Lane Farm', 'https://www.keeneland.com/hips/12.pdf')`,
    [sale],
  );

  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, who } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { ...(who ? { Authorization: "Bearer " + who } : {}), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("GET catalog-page is empty until someone requests one, and still reports an official PDF", async () => {
  const missing = await call("/api/horses/00000000-0000-4000-8000-000000000099/catalog-page");
  assert.equal(missing.status, 404);

  const before = await call(`/api/horses/${horseId}/catalog-page`);
  assert.equal(before.status, 200);
  assert.equal(before.data.exists, false);
  assert.equal(before.data.officialPdfUrl, "https://www.keeneland.com/hips/12.pdf");
  assert.equal(before.data.catalogPage, undefined);
});

test("POST catalog-page saves verified facts and does not invent black type or a race record", async () => {
  const created = await call(`/api/horses/${horseId}/catalog-page`, { method: "POST", body: {}, who: token });
  assert.equal(created.status, 200);
  assert.equal(created.data.exists, true);
  const page = created.data.catalogPage;
  assert.equal(page.horseKey, horseId);
  assert.equal(page.horseName, "Catalog Page Star");
  assert.equal(page.officialPdfUrl, "https://www.keeneland.com/hips/12.pdf");
  assert.equal(page.requestedByUserId, member);
  const data = page.catalogData;
  assert.equal(data.horseName, "Catalog Page Star");
  assert.equal(data.foalingYear, 2022);
  assert.equal(data.breeder, "Real Breeder");
  assert.equal(data.pedigree.sire, "Real Sire");
  assert.equal(data.pedigree.dam, "Real Dam");
  assert.equal(data.pedigree.broodmareSire, "Real Damsire");
  assert.equal(data.pedigree.sireSire, "Grandsire");
  assert.equal(data.pedigree.sireDam, "Sire Dam");
  assert.equal(data.raceRecord, null);
  assert.deepEqual(data.blackType.wins, []);
  assert.deepEqual(data.blackType.places, []);
  assert.equal(data.siblings.some((row) => row.name === "Catalog Page Sib"), true);
  assert.equal(data.sales[0].officialPdfUrl, "https://www.keeneland.com/hips/12.pdf");
  assert.ok(data.dataNotes.some((note) => /No official published starts/.test(note)));
  assert.ok(data.dataNotes.some((note) => /does not invent black type/.test(note)));
  assert.equal(JSON.stringify(data).includes("Grade 1"), false);

  const again = await call(`/api/horses/${horseId}/catalog-page`);
  assert.equal(again.status, 200);
  assert.equal(again.data.exists, true);
  assert.equal(again.data.catalogPage.id, page.id);

  const cached = await call(`/api/horses/${horseId}/catalog-page`, { method: "POST", body: {} });
  assert.equal(cached.status, 200);
  assert.equal(cached.data.catalogPage.generatedAt, page.generatedAt);

  const refreshed = await call(`/api/horses/${horseId}/catalog-page`, { method: "POST", body: { refresh: true }, who: token });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.data.catalogPage.horseKey, horseId);
  assert.notEqual(refreshed.data.catalogPage.updatedAt, page.updatedAt);
});

test("the same saved page is found by the horse uuid used on /h and /horses", async () => {
  const saved = await db.query("select horse_key, horse_name from horse_catalog_pages where horse_key = $1", [horseId]);
  assert.equal(saved.rows.length, 1);
  const byName = await call(`/api/horses/${horseId}/catalog-page`);
  assert.equal(byName.data.catalogPage.horseKey, horseId);
});

test("GET still answers when the catalog-page table is missing", async () => {
  await db.exec("drop table public.horse_catalog_pages");
  const read = await call(`/api/horses/${horseId}/catalog-page`);
  assert.equal(read.status, 200);
  assert.equal(read.data.exists, false);
  assert.equal(read.data.officialPdfUrl, "https://www.keeneland.com/hips/12.pdf");
  const write = await call(`/api/horses/${horseId}/catalog-page`, { method: "POST", body: {} });
  assert.equal(write.status, 503);
  assert.equal(write.data.code, "catalog_page_unavailable");
});
