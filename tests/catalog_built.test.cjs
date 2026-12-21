// The Stayblz catalog page for any horse: real words from the official page, an honest label, or "not on file".
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_CATALOG_ANY_HORSE = "on";
process.env.AUCTION_FETCH_GAP_MS = "0";
const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { useAuctionHttp, clearRobotsCache } = require("../dist/lib/auction/http");
const { catalogSubject, inReadingOrder, pageFromPdf, forgetCatalogMisses, rememberPage, PAGES_IN_MEMORY } = require("../dist/lib/auction/catalogBuilt");
const { buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");

const filly = fs.readFileSync("tests/fixtures/catalog/fasig-2023-1023-155.pdf");
const colt = fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.pdf");
let database, server, origin, fetched, failing;

const reply = (url, status, body, type) => ({ status, url, headers: { get: (name) => (name === "content-type" ? type : null) }, text: async () => body.toString(), arrayBuffer: async () => body });

before(async () => {
  database = await installDatabase(supabase);
  const hip = (house, code, sale, date, no, sire, dam, year, url) =>
    database.db.query(
      `insert into auction_hip_index (house, sale_code, sale_name, sale_date, hip, sire, dam, sire_key, dam_key, foaling_year, catalog_url, source_url)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
      [house, code, sale, date, no, sire, dam, sire.toLowerCase().replace(",", ""), dam.toLowerCase(), year, url],
    );
  await hip("fasig", "2023-1023", "Kentucky October Yearlings", "2023-10-23", "155", "Omaha Beach", "Blenheim Palace", 2022, "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf");
  await hip("fasig", "2020-1026", "Kentucky October Yearlings", "2020-10-26", "98", "Speightstown", "Holiday Blues", 2019, "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf");
  await hip("obs", "2024-apr", "OBS 2024 apr", null, "5", "Gone Sire", "Gone Dam", 2022, "https://obscatalog.com/2024/gone/5.pdf");
  // The index says hip 7 is this pair. The page behind the link is another horse.
  await hip("fasig", "2023-1023", "Kentucky October Yearlings", "2023-10-23", "7", "Wrong Sire", "Wrong Dam", 2022, "https://www.fasigtipton.com/catalogs/2023/1023/7.pdf");
  useAuctionHttp(async (url) => {
    const address = String(url);
    if (address.endsWith("/robots.txt")) return reply(address, 200, Buffer.from("User-agent: *\nAllow: /\n"), "text/plain");
    fetched.push(address);
    if (failing) throw new Error("offline");
    if (address.endsWith("/155.pdf") || address.endsWith("/7.pdf")) return reply(address, 200, filly, "application/pdf");
    if (address.endsWith("/98.pdf")) return reply(address, 200, colt, "application/pdf");
    return reply(address, 404, Buffer.from(""), "text/html");
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  useAuctionHttp(null);
  clearRobotsCache();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(() => {
  fetched = [];
  failing = false;
  forgetCatalogMisses();
});

async function built(query) {
  const response = await fetch(`${origin}/api/catalog/built?${new URLSearchParams(query)}`);
  return { status: response.status, data: await response.json() };
}

test("a horse sold unnamed is found by sire, dam and foal year, with the page's own words", async () => {
  const answer = await built({ name: "Sota Summers", sire: "Omaha Beach", dam: "Blenheim Palace", year: "2022" });
  assert.equal(answer.status, 200, JSON.stringify(answer.data));
  const page = answer.data.built;
  assert.equal(page.identity, "exact");
  assert.equal(page.title, "Sota Summers");
  assert.equal(page.note, "Sold unnamed. Matched by sire, dam and foal year.");
  assert.equal(page.header.sex, "filly");
  assert.equal(page.header.foaled, "2022");
  assert.equal(page.header.source.citation, "Kentucky October Yearlings · Hip 155");
  assert.equal(page.bracket.find((row) => row.role === "sss").name, "Danzig");
  assert.equal(page.bracket.find((row) => row.role === "ddd").name, "Our Country Place");
  assert.match(page.sections.find((row) => row.id === "sire").text, /^By OMAHA BEACH \(2016\)/);
  assert.match(page.sections.find((row) => row.id === "dam-1").text, /BLENHEIM PALACE/);
  assert.deepEqual([page.sales[0].hip, page.sales[0].date, page.sales[0].price, page.sales[0].buyer], ["155", "2023-10-23", "", ""]);
  assert.equal(page.saleCompany, "Fasig-Tipton");
  assert.match(page.sourceDate, /^\d{4}-\d{2}-\d{2}/);
  assert.match(page.officialCatalogUrl, /^https:\/\/www\.fasigtipton\.com\/catalogs\//);
});

test("the second visit uses the saved page and does not ask the sale company again", async () => {
  await built({ name: "Sota Summers", sire: "Omaha Beach", dam: "Blenheim Palace", year: "2022" });
  fetched = [];
  const again = await built({ name: "Another Spelling", sire: "OMAHA BEACH", dam: "blenheim palace", year: "2022" });
  assert.equal(again.status, 200);
  assert.equal(again.data.built.title, "Another Spelling");
  assert.deepEqual(fetched, []);
  const saved = await database.db.query("select query_key from catalog_built_pages where query_key like '%:155'");
  assert.deepEqual(saved.rows, [{ query_key: "hip:v3:fasig:2023-1023:155" }]);
});

test("a search result for an unnamed hip opens that hip, titled by its parents", async () => {
  const answer = await built({ name: "Omaha Beach – Blenheim Palace, 2022", sire: "Omaha Beach", dam: "Blenheim Palace", year: "2022" });
  assert.equal(answer.status, 200);
  assert.equal(answer.data.built.identity, "exact");
  assert.equal(answer.data.built.title, "Omaha Beach – Blenheim Palace filly, 2022");
  assert.equal(answer.data.built.note, "");
});

test("another foal of the same parents gets a suggestion, never a confirmed page", async () => {
  const answer = await built({ name: "Younger Sister", sire: "Omaha Beach", dam: "Blenheim Palace", year: "2023" });
  assert.equal(answer.status, 200);
  const page = answer.data.built;
  assert.equal(page.identity, "suggested");
  assert.match(page.sectionSources[0].relative, /Omaha Beach – Blenheim Palace filly, 2022 · full sibling/);
  assert.match(page.sections.find((row) => row.id === "race").missing, /Not available from relatives/);
  assert.deepEqual(page.sales, []);
});

test("without a foal year the same parents are not enough to confirm the horse", async () => {
  const page = (await built({ name: "Sota Summers", sire: "Omaha Beach", dam: "Blenheim Palace" })).data.built;
  assert.equal(page.identity, "suggested");
  assert.match(page.note, /foal year is missing/);
});

test("a half sibling by another sire fills the dam's side only, as a suggestion", async () => {
  const answer = await built({ name: "Half Brother", sire: "Nobody Listed", dam: "Holiday Blues", year: "2021" });
  assert.equal(answer.status, 200);
  const page = answer.data.built;
  assert.equal(page.identity, "suggested");
  assert.equal(page.sections.some((row) => row.id === "sire"), false);
  assert.equal(page.sections.some((row) => row.id === "dam-1"), true);
  assert.match(page.note, /Built from a sibling's catalog page/);
  assert.match(page.note, /same dam Holiday Blues/);
  assert.equal(page.confidence, "Medium");
  assert.equal(page.sections.some((row) => row.id === "race" && row.text), false);
});

test("a name-only miss stays off until sire and dam blocks are exactly on", async () => {
  const previous = process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS;
  delete process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS;
  try {
    const answer = await built({ name: "Half Brother" });
    assert.equal(answer.status, 404);
    assert.equal(answer.data.code, "catalog_not_on_file");
  } finally {
    if (previous == null) delete process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS;
    else process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS = previous;
  }
});

test("a name-only horse is rebuilt from a checked sibling when the flag is exactly on", async () => {
  const previous = process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS;
  process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS = "on";
  await database.db.query(
    "insert into racing_horses (name, sire, dam, foaled_year, breed) values ('Half Brother', 'Nobody Listed', 'Holiday Blues', 2021, 'thoroughbred')",
  );
  try {
    const answer = await built({ name: "Half Brother" });
    assert.equal(answer.status, 200, JSON.stringify(answer.data));
    assert.equal(answer.data.built.identity, "suggested");
    assert.match(answer.data.built.note, /same dam Holiday Blues/);
    assert.equal(answer.data.built.confidence, "Medium");
    assert.match(answer.data.built.sections.find((row) => row.id === "dam-1").text, /HOLIDAY BLUES/);
  } finally {
    if (previous == null) delete process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS;
    else process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS = previous;
  }
});

test("a horse with no page, a dead link, and a link to the wrong horse are all 'not on file'", async () => {
  for (const query of [
    { name: "Nobody Knows Him" },
    { name: "Nobody Knows Him", sire: "Unknown Sire", dam: "Unknown Dam", year: "2020" },
    { name: "Gone Horse", sire: "Gone Sire", dam: "Gone Dam", year: "2022" },
    { name: "Wrong Horse", sire: "Wrong Sire", dam: "Wrong Dam", year: "2022" },
  ]) {
    const answer = await built(query);
    assert.equal(answer.status, 404, JSON.stringify(query));
    assert.equal(answer.data.code, "catalog_not_on_file");
    assert.equal(answer.data.built, undefined);
  }
  fetched = [];
  await built({ name: "Gone Horse", sire: "Gone Sire", dam: "Gone Dam", year: "2022" });
  assert.deepEqual(fetched, [], "a dead link is not asked again right away");
});

test("a sale site that doesn't answer is 'busy', not 'not on file'", async () => {
  await database.db.query("delete from catalog_built_pages");
  failing = true;
  const answer = await built({ name: "Panther Island", sire: "Speightstown", dam: "Holiday Blues", year: "2019" });
  assert.equal(answer.status, 503);
  assert.equal(answer.data.code, "catalog_busy");
});

test("names are checked, and paid catalogs are not given away here", async () => {
  assert.equal((await built({ name: "" })).status, 400);
  assert.equal((await built({ name: "<script>alert(1)</script>" })).status, 400);
  assert.equal((await built({ name: "Fine Name", sire: "x".repeat(200) })).status, 400);
  process.env.FEATURE_CATALOG_PAYWALL = "on";
  try {
    const answer = await built({ name: "Sota Summers", sire: "Omaha Beach", dam: "Blenheim Palace", year: "2022" });
    assert.equal(answer.status, 403);
    assert.equal(answer.data.code, "catalog_paywall");
  } finally {
    delete process.env.FEATURE_CATALOG_PAYWALL;
  }
});

// Invented horses in the two printed layouts. A mare's page also prints the year she was bred (2026), not her own.
const named = (title) => `
Consigned by Example Farm, Agent
${title}
Great One
Chestnut Lady
Great Three
Barnstorm Lass
Great Five
Great Six
Great Seven
Great Eight
Second One ........................
Second Two..........................
Second Three ............................
Second Four............................
Example Sire........................
Example Dam ..................................
(2010)
TEST MARE
By EXAMPLE SIRE(2014). Black-type winner of $641,-
700, sire of win-
ners.
Mated to Other Horse (Someone--Somebody), last service March 3, 2026.
PRODUCE RECORD: 2025 c. by Other Horse.
RACE RECORD: At 3, one win. Earned $13,779.
Foaled in Kentucky.
Engagements: Breeders' Cup.
1st dam
EXAMPLE DAM, by Second Three. Champion 3-
year-old filly. Dam of 2 registered foals, 2 to race, both winners--
MR. EXAMPLE(c. by Example Sire). 5 wins, $120,000)-
ncr, Example S.-
R (XXX, $1,000).
2nd dam
Second Four, by Great Seven. Winner.
Barn
28
Hip No.
12
`;

test("a named horse's page gives her name, her own foal year, and the chart in order", () => {
  const text = named("TEST MARE\nChestnut Mare; foaled 2019");
  assert.deepEqual(catalogSubject(text), { hip: "12", name: "Test Mare", sire: "Example Sire", dam: "Example Dam", year: 2019, sex: "mare" });
  const bracket = buildOwnCatalog(text, { name: "Test Mare", sourceUrl: "https://example.test/12.pdf", fetchedAt: "2026-12-15T00:00:00Z" }).bracket;
  assert.equal(bracket.find((row) => row.role === "ssd").name, "Chestnut Lady");
  assert.equal(bracket.find((row) => row.role === "sdd").name, "Barnstorm Lass");
});

test("the Keeneland layout keeps every line once, in its own section, with wrapped words and amounts joined", () => {
  const text = named("TEST MARE\nChestnut Mare; foaled 2019");
  const { built } = pageFromPdf(text, Buffer.from(""), { hip: "12", sire: "Test Mare, 2019", dam: "Example Sire", sale_name: "Sale", catalog_url: "https://example.test/12.pdf" });
  const said = Object.fromEntries(built.sections.map((section) => [section.id, section.lines.map((line) => line.text).join(" | ")]));
  assert.deepEqual(Object.keys(said), ["sire", "dam-1", "dam-2", "race", "produce", "footer"]);
  assert.equal(said.sire, "By EXAMPLE SIRE(2014). Black-type winner of $641,700, sire of winners.");
  assert.equal(said["dam-1"], "EXAMPLE DAM, by Second Three. Champion 3-year-old filly. Dam of 2 registered foals, 2 to race, both winners-- | MR. EXAMPLE(c. by Example Sire). 5 wins, $120,000)-ncr, Example S.-R (XXX, $1,000).");
  assert.equal(said["dam-2"], "Second Four, by Great Seven. Winner.");
  assert.equal(said.race, "Race Record: At 3, one win. Earned $13,779.");
  assert.equal(said.produce, "Produce Record: 2025 c. by Other Horse. Mated to Other Horse (Someone--Somebody), last service March 3, 2026.");
  assert.equal(said.footer, "Foaled in Kentucky. | Engagements: Breeders' Cup.");
  assert.equal(built.header.registration, "");
});

test("a page already in reading order is left alone", () => {
  const fasig = fs.readFileSync("tests/fixtures/catalog/fasig-2023-1023-155.txt", "utf8");
  assert.equal(inReadingOrder(fasig), fasig);
});

test("a Keeneland row with the name in the sire column is read the right way round", () => {
  const text = named("TEST MARE\nChestnut Mare; foaled 2019");
  const row = { hip: "12", sire: "Test Mare, 2019", dam: "Example Sire", sale_name: "Sale", catalog_url: "https://example.test/12.pdf" };
  assert.equal(pageFromPdf(text, Buffer.from(""), row).subject.name, "Test Mare");
  assert.equal(pageFromPdf(text, Buffer.from(""), { ...row, dam: "Other Sire" }), null);
  assert.equal(pageFromPdf(text, Buffer.from(""), { ...row, hip: "13" }), null);
});

test("only the last pages opened stay in memory", () => {
  let size = 0;
  for (let index = 0; index < PAGES_IN_MEMORY + 50; index++) size = rememberPage("test:" + index, { at: Date.now(), built: {} });
  assert.equal(size, PAGES_IN_MEMORY);
});

// ————— Rows from Keeneland's mixed sales: "Name, year" | sire, with the dam lost —————

const { listedHorse, listedTitle } = require("../dist/lib/auction/facts");

test("a mixed-sale row is put the right way round, and any other row is left alone", () => {
  assert.deepEqual(listedHorse({ sire: "Vahva, 2020", dam: "Gun Runner", registered_name: "", foaling_year: null }), { sire: "Gun Runner", dam: "", registered_name: "Vahva", foaling_year: 2020 });
  assert.deepEqual(listedHorse({ sire: "unnamed, 2022", dam: "Vekoma" }), { sire: "Vekoma", dam: "", registered_name: "", foaling_year: 2022 });
  assert.deepEqual(listedHorse({ sire: "Desert Rose Drive, 2006 A.P. Indy", dam: "Felicita" }), { sire: "A.P. Indy", dam: "Felicita", registered_name: "Desert Rose Drive", foaling_year: 2006 });
  assert.deepEqual(listedHorse({ sire: "Dreaming of Drew, 2018Speightster", dam: "Dreaming of Liz" }), { sire: "Speightster", dam: "Dreaming of Liz", registered_name: "Dreaming of Drew", foaling_year: 2018 });
  const plain = { sire: "Omaha Beach", dam: "Blenheim Palace", foaling_year: 2022 };
  assert.equal(listedHorse(plain), plain);
  assert.equal(listedTitle(plain), "Omaha Beach – Blenheim Palace, 2022");
  assert.equal(listedTitle(listedHorse({ sire: "unnamed, 2022", dam: "Vekoma" })), "Unnamed, by Vekoma");
});

test("an unnamed foal's page never borrows another foal's dam or sales", async () => {
  const previous = process.env.FEATURE_CATALOG_LOOKUP;
  process.env.FEATURE_CATALOG_LOOKUP = "on";
  const add = async (code, no, sire, dam, year = null) =>
    (await database.db.query(
      `insert into auction_hip_index (house, sale_code, sale_name, hip, sire, dam, sire_key, dam_key, foaling_year, catalog_url, source_url)
       values ('keeneland', $1, $2, $3, $4, $5, $6, $7, $8, $9, $9) returning id`,
      [code, "Keeneland " + code, no, sire, dam, sire.toLowerCase().replace(",", ""), dam.toLowerCase(), year, `https://secure.keeneland.com/sales/${code}/pdfs/${no}.pdf`],
    )).rows[0].id;
  try {
    // The page behind hip 155 says: filly, 2022, by Omaha Beach out of Blenheim Palace. The other two only share her sire.
    const filly = await add("k322", "155", "unnamed, 2022", "Omaha Beach");
    await add("k322", "201", "unnamed, 2022", "Omaha Beach");
    await add("k322", "202", "unnamed, 2022", "Omaha Beach");
    // Her parents again: a September 2023 yearling is the same foal, a September 2024 yearling is her younger brother.
    await add("k223", "301", "Omaha Beach", "Blenheim Palace");
    await add("k224", "302", "Omaha Beach", "Blenheim Palace");
    const page = await (await fetch(`${origin}/api/catalog-hips/${filly}/page`)).json();
    assert.equal(page.state, "page", JSON.stringify(page).slice(0, 300));
    assert.equal(page.page.bracket.find((row) => row.role === "dam").name, "Blenheim Palace");
    assert.match(page.page.sections.find((row) => row.id === "dam-1").text, /BLENHEIM PALACE/);
    assert.deepEqual(page.page.sales.map((sale) => `${sale.sale} ${sale.hip}`).sort(), ["Keeneland k223 301", "Keeneland k322 155", "Kentucky October Yearlings 155"]);
    const record = await (await fetch(`${origin}/api/catalog-hips/${filly}`)).json();
    assert.deepEqual([record.sire, record.dam, record.year], ["Omaha Beach", "Blenheim Palace", 2022]);

    // No page could be read for hip 201: it still says who the sire is, and doesn't call him the dam.
    const other = (await database.db.query("select id from auction_hip_index where hip = '201'")).rows[0].id;
    const thin = await (await fetch(`${origin}/api/catalog-hips/${other}/page`)).json();
    assert.doesNotMatch(JSON.stringify(thin), /unnamed, 2022|1st dam[^a-z]*OMAHA BEACH/i);

    const found = await (await fetch(`${origin}/api/search/catalog?q=omaha%20beach`)).json();
    const unnamed = found.results.filter((row) => row.displayName === "Unnamed, by Omaha Beach");
    assert.equal(unnamed.length, 1, JSON.stringify(found.results.map((row) => [row.hip, row.displayName])));
    assert.deepEqual([unnamed[0].sire, unnamed[0].dam, unnamed[0].foalingYear], ["Omaha Beach", "", 2022]);
    const recent = await (await fetch(`${origin}/api/catalog/recent`)).json();
    assert.equal(recent.recent.some((row) => /, 20\d\d$/.test(row.sire)), false);
  } finally {
    if (previous === undefined) delete process.env.FEATURE_CATALOG_LOOKUP;
    else process.env.FEATURE_CATALOG_LOOKUP = previous;
    await database.db.query("delete from auction_hip_index where house = 'keeneland'");
  }
});

test("a shared name returns a chooser, and sire or hipId does not", async () => {
  const insert = (id, sire, dam, year, hip) =>
    database.db.query(
      `insert into auction_hip_index (id, house, sale_code, sale_name, hip, sire, dam, sire_key, dam_key, foaling_year, catalog_url, source_url, registered_name, name_key, breed)
       values ($1, 'fasig', $2, 'October', $3, $4, $5, $6, $7, $8, $9, $9, 'Shared Name', 'shared name', 'TB')`,
      [id, `sale-${hip}`, hip, sire, dam, sire.toLowerCase(), dam.toLowerCase(), year, `https://www.fasigtipton.com/catalogs/shared/${hip}.pdf`],
    );
  const tapit = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const curlin = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await insert(tapit, "Tapit", "Stormy Sunday", 2014, "11");
  await insert(curlin, "Curlin", "Bea", 2018, "22");
  try {
    fetched = [];
    const many = await built({ name: "Shared Name" });
    assert.equal(many.status, 200, JSON.stringify(many.data));
    assert.equal(many.data.built, undefined);
    assert.equal(many.data.choose.length, 2);
    assert.deepEqual(Object.keys(many.data.choose[0]).sort(), ["breed", "dam", "foalYear", "hipId", "name", "sire"]);
    assert.deepEqual(fetched, []);
    const narrowed = await built({ name: "Shared Name", sire: "Tapit", dam: "Stormy Sunday", year: "2014" });
    assert.equal(narrowed.data.choose, undefined);
    const byHip = await built({ hipId: curlin });
    assert.equal(byHip.data.choose, undefined);
    assert.notEqual(byHip.data.choose?.length, 2);
  } finally {
    await database.db.query("delete from auction_hip_index where name_key = 'shared name'");
  }
});
