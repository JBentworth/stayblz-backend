// Marketplace catalog, 1-click horse prefill, grounded enhance, and public privacy.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.AUTH_SITE_URL = "https://stayblz-app.com";
delete process.env.STAYBLZ_AI_API_KEY;
delete process.env.XAI_API_KEY;
delete process.env.OPENAI_API_KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const {
  catalogInput,
  missingCatalogColumn,
  parseRepositoryDocs,
  publicBadges,
  raceRecordFromRows,
  stripCatalogWrite,
} = require("../dist/lib/marketplaceCatalog");
const { enhanceMarketplaceListing } = require("../dist/lib/marketplaceEnhance");

const alice = "11111111-1111-4111-8111-111111111111";
const bob = "22222222-2222-4222-8222-222222222222";
const tokens = new Map();
let server, origin, database, horseId;

before(async () => {
  database = await installDatabase(supabase);
  for (const [id, name] of [
    [alice, "Alice Seller"],
    [bob, "Bob Buyer"],
  ]) {
    await database.db.query("insert into auth.users(id,email) values($1,$2)", [id, id + "@example.test"]);
    await database.db.query("update accounts set first_name=$2, last_name='Seller', email=$3, status='active' where id=$1", [
      id,
      name.split(" ")[0],
      id + "@example.test",
    ]);
    tokens.set(id, auth.createSession({ id, username: id, displayName: name, role: "member", email: id + "@example.test" }));
  }
  horseId = (
    await database.db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, color, sire, dam, dam_sire, state_bred, status, trainer, location, ownership_status, registration_number, in_foal_to, cover_date)
       values ($1, 'Catalog Mare', 'Thoroughbred', 'mare', 2018, 'Bay', 'Tapit', 'Leslie''s Lady', 'Tricky Creek', 'KY', 'breeding', 'North Barn', 'Lexington, Kentucky', 'registry_documented', '18001234', 'Into Mischief', '2026-03-01')
       returning id`,
      [alice],
    )
  ).rows[0].id;
  await database.db.query(
    `insert into owner_horse_records (horse_id, owner_id, race_date, track, race_name, finish, field_size, earnings_cents)
     values ($1, $2, '2024-05-04', 'Churchill Downs', 'Kentucky Oaks', 1, 14, 25000000),
            ($1, $2, '2024-04-06', 'Keeneland', 'Ashland Stakes', 2, 8, 4000000)`,
    [horseId, alice],
  );
  await database.db.query(
    `insert into owner_horse_papers (horse_id, added_by, kind, label, number) values
      ($1, $2, 'registration', 'Jockey Club papers', '18001234'),
      ($1, $2, 'coggins', 'Coggins 2026', 'C-1'),
      ($1, $2, 'microchip', 'Chip', '985141000123456')`,
    [horseId, alice],
  );
  await database.db.query(
    `insert into owner_horse_images (horse_id, owner_id, path, content_type, size_bytes, width, height, caption, position)
     values ($1, $2, 'horses/catalog-mare.jpg', 'image/jpeg', 1200, 800, 600, 'Left side', 0)`,
    [horseId, alice],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, text };
}

const horse = (overrides = {}) => ({
  name: "Northern Ledger",
  price: 45000,
  breed: "thoroughbred",
  discipline: "flat-racing",
  type: "racehorse",
  gender: "gelding",
  color: "bay",
  age: 4,
  heightIn: 66,
  location: "Lexington, Kentucky",
  ...overrides,
});

test("older listing bodies still save, and catalog fields round-trip when sent", async () => {
  const plain = await call(alice, "/api/marketplace/listings", { body: horse() });
  assert.equal(plain.status, 201);
  assert.equal(plain.data.listing.name, "Northern Ledger");
  assert.equal(plain.data.listing.sire, null);
  assert.equal(plain.data.listing.raceRecord, null);

  const rich = await call(alice, "/api/marketplace/listings", {
    body: horse({
      name: "Catalog Mare",
      type: "broodmare",
      gender: "mare",
      sire: "Tapit",
      dam: "Leslie's Lady",
      broodmareSire: "Tricky Creek",
      foaledYear: 2018,
      pedigreeTree: { horse: "Catalog Mare", sire: { name: "Tapit" }, dam: { name: "Leslie's Lady", sire: { name: "Tricky Creek" } } },
      raceRecord: { starts: 8, wins: 3, places: 2, shows: 1, earnings: 290000, recentRaces: [{ date: "2024-05-04", track: "Churchill Downs", raceName: "Kentucky Oaks", finish: 1 }] },
      repositoryDocs: { registryPapersOnFile: true, coggins: true, ppeVetReport: true, radiographs: true },
      breedingStatus: { status: "in-foal", coveringSire: "Into Mischief", lastServiceDate: "2026-03-01" },
      videos: [{ kind: "race_replay", url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Oaks replay" }],
      catalogNarrative: "Catalog Mare is a stakes winner by Tapit.",
    }),
  });
  assert.equal(rich.status, 201);
  assert.equal(rich.data.listing.sire, "Tapit");
  assert.equal(rich.data.listing.dam, "Leslie's Lady");
  assert.equal(rich.data.listing.broodmareSire, "Tricky Creek");
  assert.equal(rich.data.listing.foaledYear, 2018);
  assert.equal(rich.data.listing.raceRecord.starts, 8);
  assert.equal(rich.data.listing.repositoryDocs.registryPapersOnFile, true);
  assert.equal(rich.data.listing.breedingStatus.coveringSire, "Into Mischief");
  assert.equal(rich.data.listing.videos[0].kind, "race_replay");
  assert.match(rich.data.listing.badges.map((b) => b.label).join(" "), /Registry papers on file/);
  assert.equal(JSON.stringify(rich.data).includes("Verified owner"), false);
});

test("prefill copies owned horse facts and hides another member's horse", async () => {
  assert.equal((await call(null, `/api/marketplace/prefill-horse/${horseId}`)).status, 401);
  assert.equal((await call(null, `/api/marketplace/prefill/${horseId}`)).status, 401);
  const mine = await call(alice, `/api/marketplace/prefill-horse/${horseId}`);
  const alias = await call(alice, `/api/marketplace/prefill/${horseId}`);
  assert.equal(alias.status, 200);
  assert.equal(alias.data.listing.name, "Catalog Mare");
  assert.equal(alias.data.listing.sire, "Tapit");
  assert.equal(mine.status, 200);
  assert.equal(mine.data.listing.name, "Catalog Mare");
  assert.equal(mine.data.listing.sire, "Tapit");
  assert.equal(mine.data.listing.dam, "Leslie's Lady");
  assert.equal(mine.data.listing.broodmareSire, "Tricky Creek");
  assert.equal(mine.data.listing.foaledYear, 2018);
  assert.equal(mine.data.listing.raceRecord.starts, 2);
  assert.equal(mine.data.listing.raceRecord.wins, 1);
  assert.equal(mine.data.listing.raceRecord.places, 1);
  assert.equal(mine.data.listing.repositoryDocs.registryPapersOnFile, true);
  assert.equal(mine.data.listing.repositoryDocs.coggins, true);
  assert.equal(mine.data.listing.tattooOrMicrochip, "985141000123456");
  assert.equal(mine.data.listing.breedingStatus.status, "in-foal");
  assert.equal(mine.data.photos.length, 1);
  assert.equal(mine.data.photos[0].url, `/api/community/media/horse/${mine.data.photos[0].id}`);
  assert.equal(mine.data.documentsOnFile.some((doc) => doc.label === "Registry papers on file"), true);
  assert.equal(JSON.stringify(mine.data).includes("file_path"), false);
  assert.equal((await call(bob, `/api/marketplace/prefill-horse/${horseId}`)).status, 404);
});

test("enhance fills missing grounded facts and never invents a race line or pedigree", async () => {
  const started = Date.now();
  const blank = await call(alice, "/api/marketplace/enhance", {
    body: { horseId, listing: { name: "Catalog Mare" } },
  });
  assert.equal(blank.status, 200);
  assert.ok(Date.now() - started < 25_000);
  assert.equal(blank.data.grounded, true);
  assert.equal(blank.data.listing.sire, "Tapit");
  assert.equal(blank.data.listing.dam, "Leslie's Lady");
  assert.equal(blank.data.listing.raceRecord.starts, 2);
  assert.match(blank.data.catalogNarrative, /Tapit/);
  assert.equal(blank.data.catalogNarrative.includes("Verified owner"), false);
  assert.match(blank.data.catalogNarrative, /Registry papers on file/);

  const invented = await enhanceMarketplaceListing(
    { id: alice, username: alice, displayName: "Alice Seller", role: "member", email: alice + "@example.test" },
    {
      skipAi: true,
      name: "Unknown Colt",
      sire: null,
      raceRecord: null,
    },
  );
  assert.equal(invented.listing.sire, null);
  assert.equal(invented.listing.raceRecord, null);
  assert.equal(invented.catalogNarrative.includes("stakes winner"), false);
  assert.equal(invented.fallback, true);
});

test("enhance keeps a grounded AI narrative and drops an invented sire or race line", async () => {
  process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                catalogNarrative: "Catalog Mare is a Kentucky Oaks winner by Tapit. Registry papers on file.",
                description: "Kentucky Oaks winner by Tapit.",
                highlights: ["Kentucky Oaks winner"],
                sire: "Invented Sire",
                dam: "Leslie's Lady",
                raceRecord: { starts: 99, wins: 99, places: 0, shows: 0, earnings: 1 },
                notChecked: [],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 5 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const enhanced = await enhanceMarketplaceListing(
      { id: alice, username: alice, displayName: "Alice Seller", role: "member", email: alice + "@example.test" },
      { horseId, name: "Catalog Mare" },
    );
    assert.equal(enhanced.listing.sire, "Tapit");
    assert.notEqual(enhanced.listing.sire, "Invented Sire");
    assert.equal(enhanced.listing.raceRecord.starts, 2);
    assert.equal(enhanced.listing.raceRecord.wins, 1);
    assert.match(enhanced.catalogNarrative, /Tapit|Kentucky Oaks|Registry papers on file/);
    assert.equal(enhanced.catalogNarrative.includes("Verified owner"), false);
    assert.equal(enhanced.grounded, true);
  } finally {
    global.fetch = originalFetch;
    delete process.env.STAYBLZ_AI_API_KEY;
  }
});

test("public listing exposes catalog badges and keeps private files, contact, and account ids off the card", async () => {
  const created = await call(alice, "/api/marketplace/listings", {
    body: horse({
      name: "Public Catalog Mare",
      type: "broodmare",
      gender: "mare",
      sire: "Tapit",
      dam: "Leslie's Lady",
      broodmareSire: "Tricky Creek",
      foaledYear: 2018,
      raceRecord: { starts: 2, wins: 1, places: 1, shows: 0, earnings: 290000 },
      repositoryDocs: { registryPapersOnFile: true, coggins: true, ppeVetReport: true, radiographs: true, scopeReport: false },
      breedingStatus: { status: "in-foal", coveringSire: "Into Mischief" },
      videos: [{ kind: "walking", url: "https://cdn.example.test/walk.mp4", title: "Walk" }],
    }),
  });
  assert.equal(created.status, 201);
  const id = created.data.listing.id;
  await database.db.query(
    "insert into marketplace_files(listing_id,seller_id,kind,storage_key,content_type,size_bytes,position,file_name) values($1,$2,'document',$3,'application/pdf',100,0,'Vet-PPE.pdf')",
    [id, alice, `marketplace/${alice}/secret-vet.pdf`],
  );

  const pub = await call(null, `/api/public/marketplace/listings/${id}`);
  assert.equal(pub.status, 200);
  const card = pub.data.listing;
  assert.equal(card.sire, "Tapit");
  assert.equal(card.dam, "Leslie's Lady");
  assert.equal(card.broodmareSire, "Tricky Creek");
  assert.equal(card.raceRecord.starts, 2);
  assert.equal(card.breedingStatus.status, "in-foal");
  assert.equal(card.repositoryDocs.registryPapersOnFile, true);
  assert.equal(card.repositoryDocs.coggins, true);
  assert.deepEqual(
    card.badges.map((badge) => badge.label),
    ["Registry papers on file", "Coggins on file", "Vet / PPE on file", "Radiographs on file"],
  );
  assert.equal(card.videos[0].url, "https://cdn.example.test/walk.mp4");
  assert.equal("documents" in card, false);
  assert.equal("email" in card, false);
  assert.equal("phone" in card, false);
  assert.equal("horseId" in card, false);
  for (const secret of [alice, "seller-secret", "Vet-PPE.pdf", "secret-vet.pdf", "file_path", "Verified owner"])
    assert.equal(pub.text.includes(secret), false, secret);

  const share = await fetch(origin + `/api/share/marketplace/${id}`, { headers: { "User-Agent": "facebookexternalhit/1.1" } });
  const html = await share.text();
  assert.equal(share.status, 200);
  assert.match(html, /Public Catalog Mare \(Tapit × Leslie/);
  assert.match(html, /Registry papers on file/);
  assert.equal(html.includes("Vet-PPE.pdf"), false);
  assert.equal(html.includes(alice), false);
});

test("catalog helpers keep papers wording, strip missing columns, and count only stored races", () => {
  const docs = parseRepositoryDocs({ registryPapersOnFile: true, coggins: true });
  assert.equal(publicBadges(docs)[0].label, "Registry papers on file");
  assert.equal(JSON.stringify(publicBadges(docs)).includes("Verified owner"), false);
  const written = catalogInput({ sire: "Tapit", raceRecord: { starts: 2, wins: 1, places: 1, shows: 0, earnings: 10 } });
  assert.equal(written.sire, "Tapit");
  assert.equal(stripCatalogWrite({ name: "A", sire: "Tapit", price: 1 }).sire, undefined);
  assert.equal(missingCatalogColumn({ code: "42703", message: "column marketplace_listings.sire does not exist" }), true);
  const record = raceRecordFromRows([
    { race_date: "2024-05-04", track: "Churchill Downs", race_name: "Kentucky Oaks", finish: 1, earnings_cents: 25000000 },
    { race_date: "2024-01-01", track: "Note", race_name: "Life Time Earnings", finish: null, earnings_cents: 999 },
  ]);
  assert.equal(record.starts, 1);
  assert.equal(record.wins, 1);
  assert.equal(record.earnings, 250000);
});

test("listings still answer after catalog columns are missing", async () => {
  await database.db.query(`
    alter table marketplace_listings
      drop column if exists horse_id,
      drop column if exists sire,
      drop column if exists dam,
      drop column if exists broodmare_sire,
      drop column if exists second_dam,
      drop column if exists female_family_highlights,
      drop column if exists foaled_year,
      drop column if exists state_bred,
      drop column if exists registration_number,
      drop column if exists tattoo_or_microchip,
      drop column if exists consignor_name,
      drop column if exists barn_name,
      drop column if exists pedigree_tree,
      drop column if exists race_record,
      drop column if exists training_status,
      drop column if exists soundness_notes,
      drop column if exists catalog_videos,
      drop column if exists repository_docs,
      drop column if exists breeding_status,
      drop column if exists catalog_narrative
  `);
  const { resetCatalogColumnCache } = require("../dist/lib/marketplaceCatalog");
  resetCatalogColumnCache();
  const created = await call(alice, "/api/marketplace/listings", { body: horse({ name: "No Catalog Columns", sire: "Tapit" }) });
  assert.equal(created.status, 201);
  assert.equal(created.data.listing.name, "No Catalog Columns");
  const listed = await call(alice, "/api/marketplace/listings");
  assert.equal(listed.status, 200);
  const pub = await call(null, `/api/public/marketplace/listings/${created.data.listing.id}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.data.listing.sire, null);
});
