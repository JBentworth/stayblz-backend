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
const { validateCatalogPage, readyPageOrNull, officialLineDiff } = require("../dist/lib/generatedCatalog/validate");
const { printedCatalogLines, flattenBlocks } = require("../dist/lib/generatedCatalog/printed");
const { extractPdfText } = require("../dist/lib/auction/pdfText");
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
    ...(page.blocks || page.sections).flatMap((section) => [section.label, ...section.lines.map((line) => line.text)]),
    page.printedText,
  ].join("\n");
}

function boldText(page) {
  return (page.blocks || page.sections).flatMap((section) => section.lines.flatMap((line) => line.spans.filter((span) => span.bold).map((span) => span.text))).join(" ");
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
    const printed = printedCatalogLines(await extractPdfText(pdf, 500_000));
    const generated = flattenBlocks(page.blocks);
    const diff = officialLineDiff(page);
    assert.deepEqual(generated, printed, `${hip.id} line diff ${JSON.stringify(diff)}`);
    assert.equal(diff.differences, 0, JSON.stringify(diff));
    assert.equal(page.printedLines.length, printed.length);
    for (const id of hip.dams) assert.ok(page.blocks.some((section) => section.id === id && section.lines.length), id);
    const sire = page.blocks.find((section) => section.id === "sire");
    assert.ok(sire.lines.length >= 4, "full sire paragraph lines");
    assert.ok(sire.lines.every((line) => line.spans.filter((span) => span.text.trim()).every((span) => span.bold)), "sire paragraph bold");
    const dam1 = page.blocks.find((section) => section.id === "dam-1");
    assert.ok(dam1.lines.length >= 2, "1st dam lines");
    const bold = boldText(page);
    for (const name of hip.bold) assert.match(bold, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), `bold ${name}`);
    assert.ok(generated.some((line) => line.includes(hip.hip)), `hip ${hip.hip}`);
    for (const line of page.blocks.flatMap((section) => section.lines)) {
      assert.equal(line.source.kind, "official_catalog");
      assert.match(line.source.url, /^https:\/\//);
      assert.equal(typeof line.indent, "number");
    }
    const validation = validateCatalogPage(page, { name: hip.name, sire: hip.sire, dam: hip.dam, foalYear: hip.year });
    assert.equal(validation.status, "ready", JSON.stringify(validation));
    assert.equal(validation.checklist.lineDiffZero, true);
    const golden = {
      id: hip.id,
      status: validation.status,
      identity: page.identity,
      dams: hip.dams,
      hip: page.header.hip,
      sireBold: true,
      printedLines: printed.length,
      differences: 0,
    };
    fs.mkdirSync("tests/fixtures/catalog/golden", { recursive: true });
    const goldenPath = `tests/fixtures/catalog/golden/${hip.id}.json`;
    fs.writeFileSync(goldenPath, JSON.stringify(golden, null, 2) + "\n");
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

test("a stayblz_generated page is ready only with a full sire paragraph, 1st dam produce, 2nd dam, and a race or produce record", () => {
  const source = databaseSource("horse_public_profiles", "Cited public profile");
  const facts = {
    identity: { name: "Cited Mare", sire: "Cited Sire", dam: "Cited Dam", foalYear: 2016 },
    sex: "mare",
    color: "Bay",
    foaled: "2016",
    breed: "Thoroughbred",
    sources: { identity: source, pedigree: source },
    pedigree: [
      { role: "sire", name: "Cited Sire", year: "", source },
      { role: "dam", name: "Cited Dam", year: "", source },
    ],
    sireParagraph: { text: "By CITED SIRE (2010). Stakes winner of $400,000. Sire of 20 winners, including a graded stakes winner.", source },
    dams: [
      { generation: 1, name: "Cited Dam", by: "Dam Sire", record: "Winner at 3.", produce: [{ text: "2022 Cited Foal, f. by Other Sire. Unraced.", source }], source },
      { generation: 2, name: "Second Dam", by: "Second Sire", record: "Placed at 3.", produce: [], source },
    ],
    raceRecord: { text: "12 starts, 3 wins, earned $80,000.", source },
    produceRecord: null,
    sale: null,
    footer: [],
  };
  const page = generateFromStoredFacts(facts);
  assert.equal(validateCatalogPage(page, page.identity).status, "ready");
  const thin = generateFromStoredFacts({ ...facts, sireParagraph: { text: "By CITED SIRE.", source }, dams: facts.dams.slice(0, 1) });
  assert.equal(validateCatalogPage(thin, thin.identity).status, "incomplete");
});

test("an official recreation with a missing printed line is not ready", async () => {
  const pdf = fs.readFileSync("tests/fixtures/catalog/keeneland-k326-2746.pdf");
  const page = await recreateOfficialCatalogPage({
    pdf,
    identity: { name: "Shanghai Tariff", sire: "Shanghai Bobby", dam: "Star White", foalYear: 2015 },
    sourceUrl: "https://secure.keeneland.com/sales/k326/pdfs/2746.pdf",
    sale: "Keeneland November 2026 Breeding Stock Sale",
    hip: "2746",
    house: "keeneland",
  });
  page.blocks = page.blocks.map((block) => block.id === "dam-1" ? { ...block, lines: block.lines.slice(0, 2) } : block);
  page.sections = page.blocks;
  const validation = validateCatalogPage(page, page.identity);
  assert.equal(validation.status, "incomplete");
  assert.equal(validation.checklist.lineDiffZero, false);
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
  assert.ok(Array.isArray(body.page.blocks) && body.page.blocks.length > 0);
  assert.ok(Array.isArray(body.page.printedLines) && body.page.printedLines.length > 40);
  assert.equal(officialLineDiff(body.page).differences, 0);
  assert.match(pageText(body.page), /STARRY PURSUIT/);
  assert.ok(body.page.blocks.find((block) => block.id === "dam-1").lines.length >= 10);
  assert.ok(body.page.blocks.find((block) => block.id === "sire").lines.length >= 5);
  assert.ok(body.page.blocks.find((block) => block.id === "covering"));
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
