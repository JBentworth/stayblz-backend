const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.AUCTION_CALENDAR = "off";

const { installDatabase } = require("./support/pgrest.cjs");
const { supabase } = require("../dist/lib/supabase");
const catalog = require("../dist/lib/auction/houseCatalog");
const sync = require("../dist/lib/auction/hipSync");

const RUIDOSO_ROW = `
<tr class="odd">
  <td><span id="Repeater1_Label2_0">1</span></td>
  <td><a href="https://catalogs.robinglenn.com/account/RGPCatBTNew.aspx?hid=191456&amp;wv=1&amp;catID=3010">Fist Pump Perry</a></td>
  <td><span>04/15/2025</span></td>
  <td><span>Sorrel</span></td>
  <td><span>C</span></td>
  <td><span>Mr Jess Perry</span></td>
  <td><span>Marcysfastdash</span></td>
  <td><span>Heza Fast Dash</span></td>
  <td><span>Grant Farms LLC</span></td>
</tr>`;

const RUIDOSO_PAGE = `<title>2026 Ruidoso Select Yearling Sale</title><a href="https://catalogs.robinglenn.com/Account/SalePreview?catID=3010&uid=14cee86f-c9b4-4dea-88b7-28da17785f72">Catalog</a>`;

const INDEX = `
<table><tr><th>Hip</th><th>Name</th><th>Sex</th><th>Color</th><th>Year</th><th>Sire</th><th>Dam</th><th>Damsire</th><th>Consignor</th><th>Session</th></tr>
<tr><td>1</td><td>Fist Pump Perry</td><td>C</td><td>Sorrel</td><td>2025</td><td>Mr Jess Perry</td><td>Marcysfastdash</td><td>Heza Fast Dash</td><td>Grant Farms LLC</td><td>Book 1</td></tr>
</table>`;

let database;

before(async () => {
  database = await installDatabase(supabase);
});

after(async () => {
  sync.useCatalogLoader(null);
  if (database) await database.close();
});

test("each house parser reads a published index and leaves an empty page empty", () => {
  const ruidoso = catalog.parseHouseCatalog("ruidoso", `2026 Ruidoso Select Yearling Sale ${RUIDOSO_ROW}`);
  assert.equal(ruidoso.published, true);
  assert.equal(ruidoso.year, 2026);
  assert.equal(ruidoso.saleCode, "select");
  assert.equal(ruidoso.hips[0].hip, "1");
  assert.equal(ruidoso.hips[0].horseName, "Fist Pump Perry");
  assert.equal(ruidoso.hips[0].sex, "colt");
  assert.equal(ruidoso.hips[0].sire, "Mr Jess Perry");
  assert.equal(ruidoso.hips[0].dam, "Marcysfastdash");
  assert.equal(ruidoso.hips[0].damsire, "Heza Fast Dash");
  assert.match(ruidoso.hips[0].catalogUrl, /^https:\/\/catalogs\.robinglenn\.com\//);

  const tqha = catalog.parseTqhaResults("1 TRES OLE$110,000.00 F 03/19/2025 TRES SEISVOLCOM BAYRobicheaux Ranch Inc");
  assert.equal(tqha[0].hip, "1");
  assert.equal(tqha[0].horseName, "TRES OLE");
  assert.equal(tqha[0].price, 110000);
  assert.equal(tqha[0].sex, "filly");
  assert.equal(tqha[0].foalingDate, "2025-03-19");
  assert.equal(tqha[0].sire, "");
  assert.equal(tqha[0].status, "sold");

  const los = catalog.parseNameHipIndex("Index to Horses\nA Warriors Call5\nAB Blood Era47\n");
  assert.deepEqual(los.map((row) => [row.hip, row.horseName]), [["5", "A Warriors Call"], ["47", "AB Blood Era"]]);
  assert.equal(los[0].sire, "");

  for (const house of ["keeneland", "fasig-tipton", "obs", "tattersalls", "ctba"]) {
    const parsed = catalog.parseHouseCatalog(house, INDEX, "https://example.test/index");
    assert.equal(parsed.hips.length, 1, house);
    assert.equal(parsed.hips[0].sire, "Mr Jess Perry");
    assert.equal(parsed.hips[0].dam, "Marcysfastdash");
    assert.equal(parsed.hips[0].damsire, "Heza Fast Dash");
    assert.equal(parsed.hips[0].session, "Book 1");
    const empty = catalog.parseHouseCatalog(house, "<html><p>Entries are not open.</p></html>");
    assert.equal(empty.published, false, house);
    assert.equal(empty.hips.length, 0);
    assert.match(empty.note, /No hip index/);
  }

  const link = catalog.catalogDocument("ruidoso", RUIDOSO_PAGE, "https://www.raceruidoso.com/horse-sales");
  assert.match(link.url, /SalePreview/);
  assert.equal(catalog.catalogDocument("keeneland", "<html></html>", "https://www.keeneland.com/sales/"), null);
});

function hostIs(url, host) {
  const name = new URL(url).hostname.toLowerCase();
  const want = host.toLowerCase();
  return name === want || name.endsWith(`.${want}`);
}

test("a published index is stored, and a page with no hips stores none", async () => {
  sync.useCatalogLoader(async (url) => {
    if (hostIs(url, "raceruidoso.com")) return { body: RUIDOSO_PAGE, pdf: null };
    if (hostIs(url, "robinglenn.com")) return { body: `2026 Ruidoso Select Yearling Sale ${RUIDOSO_ROW}`, pdf: null };
    return { body: "<html><p>Catalog not posted.</p></html>", pdf: null };
  });
  const report = await sync.syncHouseCatalogs();
  const ruidoso = report.sources.find((item) => item.id === "ruidoso");
  assert.equal(ruidoso.status, "ok");
  assert.equal(ruidoso.hips, 1);
  const keeneland = report.sources.find((item) => item.id === "keeneland");
  assert.equal(keeneland.status, "empty");
  assert.equal(keeneland.hips, 0);
  const stored = await database.db.query(
    "select h.hip, h.horse_name, h.sire, h.dam, h.source_pdf_url from auction_hips h join auction_sales s on s.id = h.sale_id join auction_houses house on house.id = s.house_id where house.slug = 'ruidoso'",
  );
  assert.equal(stored.rows.length, 1);
  assert.equal(stored.rows[0].horse_name, "Fist Pump Perry");
  assert.equal(stored.rows[0].sire, "Mr Jess Perry");
  assert.equal(stored.rows[0].dam, "Marcysfastdash");
  assert.match(stored.rows[0].source_pdf_url, /^https:\/\/catalogs\.robinglenn\.com\//);
  const others = await database.db.query("select count(*)::int as n from auction_hips h join auction_sales s on s.id = h.sale_id join auction_houses house on house.id = s.house_id where house.slug <> 'ruidoso'");
  assert.equal(others.rows[0].n, 0);
});
