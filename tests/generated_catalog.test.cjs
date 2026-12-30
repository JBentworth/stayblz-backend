// Generated catalog pages: official recreations match printed books, and a not-ready page is never returned.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.AUCTION_FETCH_GAP_MS = "0";
const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { generatedCatalogPagesOn, featureFlags } = require("../dist/lib/features");
const { recreateOfficialCatalogPage, generateFromStoredFacts, databaseSource } = require("../dist/lib/generatedCatalog/generate");
const { validateCatalogPage, readyPageOrNull } = require("../dist/lib/generatedCatalog/validate");
const { useAuctionHttp, clearRobotsCache } = require("../dist/lib/auction/http");

const HIPS = [
  {
    id: "keeneland-k326-2746",
    file: "tests/fixtures/catalog/keeneland-k326-2746.pdf",
    house: "keeneland",
    sale: "Keeneland November 2026 Breeding Stock Sale",
    hip: "2746",
    url: "https://secure.keeneland.com/sales/k326/pdfs/2746.pdf",
    name: "Shanghai Tariff",
    sire: "Shanghai Bobby",
    dam: "Star White",
    year: 2015,
    phrases: ["By SHANGHAI BOBBY", "1st dam", "Star White", "STARRY PURSUIT", "2nd dam", "FLO WHITE", "Hip No. 2746", "Barn 43 & 44", "PRODUCE RECORD", "RACE RECORD"],
    bold: ["SHANGHAI TARIFF", "STARRY PURSUIT", "VANNISTELROOY STAR"],
    dams: ["dam-1", "dam-2"],
  },
  {
    id: "fasig-2020-1026-98",
    file: "tests/fixtures/catalog/fasig-2020-1026-98.pdf",
    house: "fasig",
    sale: "Kentucky October Yearlings",
    hip: "98",
    url: "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf",
    name: "Unnamed 2019 colt",
    sire: "Speightstown",
    dam: "Holiday Blues",
    year: 2019,
    phrases: ["By SPEIGHTSTOWN", "HOLIDAY BLUES", "DEPUTY CURES BLUES", "Hip No. 98", "Barn 7", "Consigned by Eaton Sales"],
    bold: ["SPEIGHTSTOWN"],
    dams: ["dam-1", "dam-2", "dam-3"],
  },
  {
    id: "fasig-2023-1023-155",
    file: "tests/fixtures/catalog/fasig-2023-1023-155.pdf",
    house: "fasig",
    sale: "Kentucky October Yearlings",
    hip: "155",
    url: "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf",
    name: "Unnamed 2022 filly",
    sire: "Omaha Beach",
    dam: "Blenheim Palace",
    year: 2022,
    phrases: ["By OMAHA BEACH", "BLENHEIM PALACE", "Hip No. 155", "Consigned by Indian Creek"],
    bold: ["OMAHA BEACH"],
    dams: ["dam-1", "dam-2", "dam-3"],
  },
  {
    id: "heritage-2024-609",
    file: "tests/fixtures/catalog/heritage-2024-qhy-609.pdf",
    house: "heritage",
    sale: "Heritage Place Quarter Horse Yearling Sale",
    hip: "609",
    url: "https://heritageplace.com/sales_2024/QHY/609.pdf",
    name: "Gunsumoke",
    sire: "Jess Good Candy",
    dam: "Sumokin",
    year: 2023,
    phrases: ["Gunsumoke", "JESS GOOD CANDY", "SUMOKIN", "1st dam", "2nd dam", "3rd dam", "Hip No. 609", "ENGAGEMENTS"],
    bold: ["JESS GOOD CANDY"],
    dams: ["dam-1", "dam-2", "dam-3"],
  },
  {
    id: "obs-2023-85",
    file: "tests/fixtures/catalog/obs-2023-85.pdf",
    house: "obs",
    sale: "OBS March 2023",
    hip: "85",
    url: "https://obscatalog.com/mar/2023/85.PDF",
    name: "Unnamed 2021 colt",
    sire: "Into Mischief",
    dam: "Stormy Sunday",
    year: 2021,
    phrases: ["By INTO MISCHIEF", "STORMY SUNDAY", "HANSEN", "Hip No. 85", "Foaled in Kentucky"],
    bold: ["HANSEN", "INTO MISCHIEF"],
    dams: ["dam-1", "dam-2", "dam-3"],
  },
];

function pageText(page) {
  return [
    page.header.name,
    page.header.consignor,
    page.header.sale,
    ...page.bracket.map((row) => row.name),
    ...page.sections.flatMap((section) => [section.label, ...section.lines.map((line) => line.text)]),
    page.printedText,
  ].join("\n");
}

function boldText(page) {
  return page.sections.flatMap((section) => section.lines.flatMap((line) => line.spans.filter((span) => span.bold).map((span) => span.text))).join(" ");
}

let database, server, origin;
const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
let incompleteId, readyId, conflictId;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
  await database.db.query("update accounts set email='owner@example.test', first_name='Own', last_name='Er' where id=$1", [owner]);
  const incomplete = await database.db.query(
    "insert into owner_horses (owner_id, name, breed, sex, sire, dam, foaled_year, visibility) values ($1, 'Bare Mare', 'Thoroughbred', 'mare', 'Some Sire', '', 2018, 'members') returning id",
    [owner],
  );
  incompleteId = incomplete.rows[0].id;
  const ready = await database.db.query(
    "insert into owner_horses (owner_id, name, breed, sex, sire, dam, foaled_year, visibility) values ($1, 'Shanghai Tariff', 'Thoroughbred', 'mare', 'Shanghai Bobby', 'Star White', 2015, 'members') returning id",
    [owner],
  );
  readyId = ready.rows[0].id;
  const conflict = await database.db.query(
    "insert into owner_horses (owner_id, name, breed, sex, sire, dam, foaled_year, visibility) values ($1, 'Shanghai Tariff', 'Thoroughbred', 'mare', 'Wrong Sire', 'Star White', 2015, 'members') returning id",
    [owner],
  );
  conflictId = conflict.rows[0].id;
  await database.db.query(
    `insert into auction_hip_index (house, sale_code, sale_name, sale_date, hip, sire, dam, sire_key, dam_key, foaling_year, consignor, catalog_url, source_url, registered_name)
     values ('keeneland', 'k326', 'Keeneland November 2026 Breeding Stock Sale', '2026-11-02', '2746', 'Shanghai Bobby', 'Star White', 'shanghai bobby', 'star white', 2015, 'Paramount Sales, Agent XCI', $1, $1, 'Shanghai Tariff')`,
    ["https://secure.keeneland.com/sales/k326/pdfs/2746.pdf"],
  );
  const pdf = fs.readFileSync("tests/fixtures/catalog/keeneland-k326-2746.pdf");
  useAuctionHttp(async (url) => {
    const address = String(url);
    const reply = (status, body, type) => ({ status, url: address, headers: { get: (name) => (name === "content-type" ? type : null) }, text: async () => body.toString(), arrayBuffer: async () => body });
    if (address.endsWith("/robots.txt")) return reply(200, Buffer.from("User-agent: *\nAllow: /\n"), "text/plain");
    if (address.includes("2746.pdf")) return reply(200, pdf, "application/pdf");
    return reply(404, Buffer.from(""), "text/plain");
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  useAuctionHttp(null);
  clearRobotsCache();
  delete process.env.FEATURE_GENERATED_CATALOG_PAGES;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("FEATURE_GENERATED_CATALOG_PAGES is on only when it is exactly on", () => {
  const previous = process.env.FEATURE_GENERATED_CATALOG_PAGES;
  delete process.env.FEATURE_GENERATED_CATALOG_PAGES;
  assert.equal(generatedCatalogPagesOn(), false);
  process.env.FEATURE_GENERATED_CATALOG_PAGES = "ON";
  assert.equal(generatedCatalogPagesOn(), false);
  process.env.FEATURE_GENERATED_CATALOG_PAGES = "true";
  assert.equal(generatedCatalogPagesOn(), false);
  process.env.FEATURE_GENERATED_CATALOG_PAGES = "on";
  assert.equal(generatedCatalogPagesOn(), true);
  assert.equal(featureFlags().generatedCatalogPages, true);
  process.env.FEATURE_GENERATED_CATALOG_PAGES = previous;
});

for (const hip of HIPS) {
  test(`golden recreation matches the printed ${hip.id} page`, async () => {
    const pdf = fs.readFileSync(hip.file);
    const page = await recreateOfficialCatalogPage({
      pdf,
      identity: { name: hip.name, sire: hip.sire, dam: hip.dam, foalYear: hip.year },
      sourceUrl: hip.url,
      sale: hip.sale,
      hip: hip.hip,
      house: hip.house,
    });
    assert.ok(page, hip.id);
    const text = pageText(page);
    for (const phrase of hip.phrases) assert.match(text, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), phrase);
    for (const id of hip.dams) assert.ok(page.sections.some((section) => section.id === id && section.lines.length), id);
    const sire = page.sections.find((section) => section.id === "sire");
    assert.ok(sire.lines.every((line) => line.spans.filter((span) => span.text.trim()).every((span) => span.bold)), "sire paragraph bold");
    const dam1 = page.sections.find((section) => section.id === "dam-1");
    if (hip.dams.includes("dam-1") && dam1.lines.length > 1) {
      assert.ok(dam1.lines.some((line) => line.kind === "entry" && line.indent >= 1), "indented foal entries");
    }
    const bold = boldText(page);
    for (const name of hip.bold) assert.match(bold, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), `bold ${name}`);
    assert.ok(page.sections.find((section) => section.id === "footer")?.lines.some((line) => line.text.includes(hip.hip)));
    for (const line of page.sections.flatMap((section) => section.lines)) {
      assert.equal(line.source.kind, "official_catalog");
      assert.match(line.source.url, /^https:\/\//);
    }
    const validation = validateCatalogPage(page, { name: hip.name, sire: hip.sire, dam: hip.dam, foalYear: hip.year });
    assert.equal(validation.status, "ready", JSON.stringify(validation));
    const golden = {
      id: hip.id,
      status: validation.status,
      identity: page.identity,
      dams: hip.dams,
      hip: page.header.hip,
      sireBold: true,
    };
    fs.mkdirSync("tests/fixtures/catalog/golden", { recursive: true });
    const goldenPath = `tests/fixtures/catalog/golden/${hip.id}.json`;
    if (!fs.existsSync(goldenPath)) fs.writeFileSync(goldenPath, JSON.stringify(golden, null, 2) + "\n");
    assert.deepEqual(JSON.parse(fs.readFileSync(goldenPath, "utf8")), golden);
  });
}

test("a generated page with placeholders or missing sources is not ready", () => {
  const source = databaseSource("owner_horses", "Stayblz horse record");
  const page = generateFromStoredFacts({
    identity: { name: "Unknown", sire: "Sire", dam: "Dam", foalYear: 2018 },
    sex: "mare",
    color: "Bay",
    foaled: "2018",
    breed: "Thoroughbred",
    sources: { identity: source, pedigree: source },
    pedigree: [{ role: "sire", name: "Sire", year: "", source }],
    sireParagraph: { text: "By SIRE.", source },
    dams: [{ generation: 1, name: "Dam", by: "", record: "", produce: [], source }],
    raceRecord: { text: "Unraced.", source },
    produceRecord: null,
    sale: null,
    footer: [],
  });
  const validation = validateCatalogPage(page, page.identity);
  assert.equal(validation.status, "incomplete");
  assert.equal(readyPageOrNull(page, validation), null);
});

test("the catalog page route stays hidden unless the flag is exactly on", async () => {
  delete process.env.FEATURE_GENERATED_CATALOG_PAGES;
  const hidden = await fetch(`${origin}/api/horses/${incompleteId}/catalog-page`);
  assert.equal(hidden.status, 404);
  const body = await hidden.json();
  assert.equal(body.code, "route_not_found");
});

test("a not-ready page is never returned", async () => {
  process.env.FEATURE_GENERATED_CATALOG_PAGES = "on";
  const incomplete = await fetch(`${origin}/api/horses/${incompleteId}/catalog-page`);
  assert.equal(incomplete.status, 404);
  const incompleteBody = await incomplete.json();
  assert.equal(incompleteBody.error, "Catalog page is not ready.");
  assert.equal(incompleteBody.status, "incomplete");
  assert.equal(incompleteBody.page, undefined);
  assert.ok(Array.isArray(incompleteBody.reasons) && incompleteBody.reasons.length);

  const conflict = await fetch(`${origin}/api/horses/${conflictId}/catalog-page`);
  assert.equal(conflict.status, 404);
  const conflictBody = await conflict.json();
  assert.equal(conflictBody.page, undefined);
  assert.ok(["conflict", "incomplete"].includes(conflictBody.status));
});

test("a ready official recreation is returned and the profile field points at it", async () => {
  process.env.FEATURE_GENERATED_CATALOG_PAGES = "on";
  const response = await fetch(`${origin}/api/horses/${readyId}/catalog-page`);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ready, true);
  assert.equal(body.kind, "official_recreation");
  assert.equal(body.page.identity.name, "Shanghai Tariff");
  assert.match(pageText(body.page), /STARRY PURSUIT/);
  const { catalogPageField } = require("../dist/lib/generatedCatalog/store");
  const field = await catalogPageField("owner", readyId);
  assert.deepEqual(field, { ready: true, url: `/api/horses/${readyId}/catalog-page`, kind: "official_recreation" });
  const hidden = await catalogPageField("owner", incompleteId);
  assert.deepEqual(hidden, { ready: false, url: null, kind: null });
});

test("health reports ready, incomplete, and conflict counts", async () => {
  process.env.FEATURE_GENERATED_CATALOG_PAGES = "on";
  const response = await fetch(`${origin}/api/health/generated-catalog-pages`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(typeof body.ready, "number");
  assert.equal(typeof body.incomplete, "number");
  assert.equal(typeof body.conflict, "number");
  assert.ok(body.ready >= 1);
  assert.ok(body.incomplete >= 1);
});
