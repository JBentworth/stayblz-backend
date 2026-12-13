// Catalog search, name suggestions, and a one-time "now on Stayblz" alert.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_AUCTION_ARCHIVE = "on";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { parseCatalogPage } = require("../dist/lib/auction/catalogPage");
const { withPdfEmphasis } = require("../dist/lib/auction/pdfEmphasis");
const { refreshCatalogIndex, trigramScore } = require("../dist/lib/auction/catalogSearch");

const fasig = fs.readFileSync("tests/fixtures/catalog/fasig-2023-1023-155.txt", "utf8");
const member = "11111111-1111-4111-8111-111111111111";
let database, server, origin, token, pageId, hipId;

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [member, "mina@example.test"]);
  await db.query("update accounts set email='mina@example.test', first_name='Mina', last_name='Member', status='active' where id=$1", [member]);
  token = auth.createSession({ id: member, username: "mina@example.test", displayName: "Mina Member", role: "member", email: "mina@example.test" });
  const house = (await db.query(
    "insert into auction_houses (name, slug, breed, website) values ('Fasig-Tipton', 'fasig-tipton', 'TB', 'https://www.fasigtipton.com') returning id",
  )).rows[0].id;
  const sale = (await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, start_date, source) values ($1, 'TB', '1023', 'Kentucky October Yearlings', 2023, '2023-10-23', 'fasig') returning id",
    [house],
  )).rows[0].id;
  const page = parseCatalogPage(fasig, "fasig", "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf");
  withPdfEmphasis(page, fs.readFileSync("tests/fixtures/catalog/fasig-2023-1023-155.pdf"));
  hipId = (await db.query(
    `insert into auction_hips (sale_id, breed, hip, hip_num, sire, dam, foaling_date, foaling_year, sire_key, dam_key, source_pdf_url)
     values ($1, 'TB', '155', 155, 'Omaha Beach', 'Blenheim Palace', '2022-04-26', 2022, 'omaha beach', 'blenheim palace', $2) returning id`,
    [sale, page.officialUrl],
  )).rows[0].id;
  pageId = (await db.query(
    "insert into auction_catalog_pages (hip_id, source, document) values ($1, 'fasig', $2::jsonb) returning id",
    [hipId, JSON.stringify(page)],
  )).rows[0].id;
  await refreshCatalogIndex(hipId);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  if (token) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(path, { method = "GET", body, user = true } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(user ? { Authorization: "Bearer " + token } : {}),
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

test("trigram similarity treats a near name as close", () => {
  assert.ok(trigramScore("Sota Summers", "sota sumers") >= 0.3);
  assert.ok(trigramScore("Omaha Beach", "zzzz") < 0.3);
});

describe("catalog search api", { concurrency: false }, () => {
test("hip, sire x dam, and a black-type name search the catalog", async () => {
  const hip = await call("/api/search/catalog?q=" + encodeURIComponent("hip 155 fasig"), { user: false });
  assert.equal(hip.status, 200);
  assert.equal(hip.data.results.length, 1);
  assert.equal(hip.data.results[0].catalogPageId, pageId);
  assert.equal(hip.data.results[0].horseId, null);
  assert.equal(hip.data.results[0].matchReason, "hip");
  assert.equal(hip.data.results[0].hip, "155");
  assert.equal(hip.data.results[0].sale, "Kentucky October Yearlings");
  assert.equal(hip.data.results[0].saleDate, "2023-10-23");
  assert.equal(hip.data.results[0].sire, "Omaha Beach");
  assert.equal(hip.data.results[0].dam, "Blenheim Palace");
  assert.equal(hip.data.results[0].displayName, "Omaha Beach – Blenheim Palace filly, 2022");
  assert.deepEqual(hip.data.suggestions, []);

  const cross = await call("/api/search/catalog?q=" + encodeURIComponent("omaha beach x blenheim palace"), { user: false });
  assert.equal(cross.data.results[0].matchReason, "sire_dam");
  const words = await call("/api/search/catalog?q=" + encodeURIComponent("omaha beach blenheim palace"), { user: false });
  assert.equal(words.data.results[0].matchReason, "sire_dam");

  const family = await call("/api/search/catalog?q=" + encodeURIComponent("guarana"), { user: false });
  assert.equal(family.data.results[0].matchReason, "family");
  assert.match(family.data.results[0].displayName, /Blenheim Palace/);
  assert.equal(family.data.results[0].displayName.includes("GUARANA"), false);
});

test("an empty exact search suggests the closest names", async () => {
  await database.db.query(
    "insert into racing_horses (name, country, foaled_year, sex, breed) values ('Zapata', '', 2020, 'horse', 'thoroughbred')",
  );
  const found = await call("/api/search/catalog?q=" + encodeURIComponent("zapeta"), { user: false });
  assert.deepEqual(found.data.results, []);
  assert.ok(found.data.suggestions.includes("Zapata"));
  assert.ok(found.data.suggestions.length <= 5);
  const global = await call("/api/public/racing/search?q=" + encodeURIComponent("zapeta"), { user: false });
  assert.deepEqual(global.data.horses, []);
  assert.ok(global.data.suggestions.includes("Zapata"));
  const thin = await call("/api/public/racing/search?q=" + encodeURIComponent("hip 155 fasig"), { user: false });
  assert.equal(thin.data.catalog.length, 1);
  assert.deepEqual(thin.data.suggestions, []);
});

test("a saved search notifies once when that name is created, and a stub horse is not claimed", async () => {
  const first = await call("/api/search/alerts", { method: "POST", body: { q: "Sota Summers" } });
  assert.equal(first.status, 201);
  const again = await call("/api/search/alerts", { method: "POST", body: { q: "sota  summers" } });
  assert.equal(again.status, 200);
  assert.equal(again.data.created, false);
  assert.equal(again.data.id, first.data.id);
  for (let i = 0; i < 19; i++) {
    const extra = await call("/api/search/alerts", { method: "POST", body: { q: "watch " + i + " name" } });
    assert.equal(extra.status, 201);
  }
  const full = await call("/api/search/alerts", { method: "POST", body: { q: "one more name" } });
  assert.equal(full.status, 409);

  const made = await call(`/api/catalog-pages/${pageId}/horse`, { method: "POST" });
  assert.equal(made.status, 201);
  assert.equal(made.data.created, true);
  assert.equal(made.data.claimed, false);
  const same = await call(`/api/catalog-pages/${pageId}/horse`, { method: "POST" });
  assert.equal(same.status, 200);
  assert.equal(same.data.horseId, made.data.horseId);
  assert.equal(same.data.created, false);
  const horses = await database.db.query("select count(*)::int as n from racing_horses where id = $1", [made.data.horseId]);
  assert.equal(horses.rows[0].n, 1);
  const early = await database.db.query("select notified_at from search_alerts where id = $1", [first.data.id]);
  assert.equal(early.rows[0].notified_at, null, "the unnamed filly is not the saved name");

  await database.db.query("update auction_hips set horse_name = 'Sota Summers' where id = $1", [hipId]);
  await database.db.query("update racing_horses set name = 'Sota Summers' where id = $1", [made.data.horseId]);
  await refreshCatalogIndex(hipId);
  const after = await database.db.query("select notified_at is not null as sent from search_alerts where normalized_query = 'sota summers'");
  assert.equal(after.rows[0].sent, true);
  const bells = await database.db.query("select chat_title from chat_alerts where user_id = $1 and kind = 'search' order by created_at", [member]);
  assert.equal(bells.rows.filter((row) => row.chat_title === "Now on Stayblz: Sota Summers").length, 1);
  await refreshCatalogIndex(hipId);
  const still = await database.db.query("select count(*)::int as n from chat_alerts where user_id = $1 and chat_title = 'Now on Stayblz: Sota Summers'", [member]);
  assert.equal(still.rows[0].n, 1);

  process.env.FEATURE_AUCTION_ARCHIVE = "off";
  try {
    assert.equal((await call("/api/search/catalog?q=hip%20155", { user: false })).status, 404);
    assert.equal((await call("/api/search/alerts", { method: "POST", body: { q: "another name" } })).status, 404);
  } finally {
    process.env.FEATURE_AUCTION_ARCHIVE = "on";
  }
});
});
