// Fasig-Tipton and Keeneland JSON hip lists, name-only catalog lookup, newest sale first, and the built PDF proxy.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_AUCTION_ARCHIVE = "on";
process.env.FEATURE_CATALOG_LOOKUP = "on";
process.env.FEATURE_CATALOG_ANY_HORSE = "on";
process.env.CATALOG_RESOLVE_ONLINE = "on";
process.env.AUCTION_FETCH_GAP_MS = "0";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { useAuctionHttp, clearRobotsCache } = require("../dist/lib/auction/http");
const {
  fasigCatalogPath,
  fasigHipsFromApi,
  fasigSalesFromApi,
  forgetHouseJsonCache,
  hipNumber,
  keenelandHipsFromJson,
  keenelandHipsUrl,
  keenelandPdfUrl,
  keenelandSalesFromJson,
  sortBySaleDateDesc,
} = require("../dist/lib/auction/houseJsonSync");
const { newestSaleFirst } = require("../dist/lib/auction/catalogBuilt");
const { builtPdfUrlAllowed } = require("../dist/lib/auction/catalogPagePdf");
const { searchCatalog } = require("../dist/lib/auction/catalogSearch");

const catalogues = fs.readFileSync("tests/fixtures/catalog/fasig-2024-catalogues.html");
const salePage = fs.readFileSync("tests/fixtures/catalog/fasig-k24a-sale.html");
const saleApi = fs.readFileSync("tests/fixtures/catalog/fasig-k24a-sale.json");
const horsesApi = fs.readFileSync("tests/fixtures/catalog/fasig-k24a-horses.json");
const keenSales = fs.readFileSync("tests/fixtures/catalog/keeneland-sales.json");
const keenHips = fs.readFileSync("tests/fixtures/catalog/keeneland-sep21-hips.json");
const fasigPdf = fs.readFileSync("tests/fixtures/catalog/fasig-2024-0205-125.pdf");
const keenPdf = fs.readFileSync("tests/fixtures/catalog/keeneland-sep21-2396.pdf");

let database, server, origin, fetched;

function reply(url, status, body, type) {
  return {
    status,
    url,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? type : null) },
    text: async () => body.toString(),
    arrayBuffer: async () => body,
  };
}

function responseFor(url) {
  const address = String(url);
  fetched.push(address);
  if (address.endsWith("/robots.txt")) return reply(address, 200, Buffer.from("User-agent: *\nAllow: /\n"), "text/plain");
  if (address.includes("/catalogues/2024")) return reply(address, 200, catalogues, "text/html");
  if (address.includes("/2024/Kentucky-Winter-Mixed")) return reply(address, 200, salePage, "text/html");
  if (address.includes("/django/api/sales/?sale_identifier=K24A")) return reply(address, 200, saleApi, "application/json");
  if (address.includes("/django/api/horses/?sale=243")) return reply(address, 200, horsesApi, "application/json");
  if (address.includes("SalesSummarySales")) return reply(address, 200, keenSales, "application/json");
  if (address.includes("SalesSummary") && address.includes("202202")) return reply(address, 200, keenHips, "application/json");
  if (address.endsWith("/catalogs/2024/0205/125.pdf")) return reply(address, 200, fasigPdf, "application/pdf");
  if (address.endsWith("/sales/Sep21/pdfs/2396.pdf")) return reply(address, 200, keenPdf, "application/pdf");
  return reply(address, 404, Buffer.from(""), "text/plain");
}

before(async () => {
  database = await installDatabase(supabase);
  useAuctionHttp(async (url) => responseFor(url));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  useAuctionHttp(null);
  clearRobotsCache();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

beforeEach(() => {
  fetched = [];
  forgetHouseJsonCache();
  clearRobotsCache();
});

test("Fasig-Tipton JSON maps Magic Glass to the 2024 Kentucky Winter Mixed hip PDF", () => {
  const sale = fasigSalesFromApi(JSON.parse(saleApi.toString()));
  assert.equal(sale.id, "243");
  assert.equal(sale.saleDate, "2024-02-05");
  assert.deepEqual(fasigCatalogPath(salePage.toString()), { year: 2024, mmdd: "0205" });
  const hips = fasigHipsFromApi(JSON.parse(horsesApi.toString()), {
    saleCode: "20240205",
    saleName: "Kentucky Winter Mixed",
    saleDate: "2024-02-05",
    catalogYear: 2024,
    catalogMmdd: "0205",
    sourceUrl: "https://www.fasigtipton.com/2024/Kentucky-Winter-Mixed",
  });
  const magic = hips.find((hip) => hip.horseName === "Magic Glass");
  assert.equal(magic.hip, "125");
  assert.equal(magic.sire, "Good Magic");
  assert.equal(magic.dam, "Majestic Heat");
  assert.equal(magic.foalYear, 2020);
  assert.equal(magic.catalogUrl, "https://www.fasigtipton.com/catalogs/2024/0205/125.pdf");
  assert.equal(hips.find((hip) => hip.hip === "126").horseName, "");
});

test("Keeneland JSON maps Magic Glass to the September 2021 hip PDF", () => {
  const sales = keenelandSalesFromJson(JSON.parse(keenSales.toString()), [2021, 2022, 2023, 2024]);
  const sep21 = sales.find((sale) => sale.saleId === "202202");
  assert.equal(sep21.saleDate, "2021-09-13");
  assert.match(sep21.saleName, /2021 September Yearling/);
  assert.match(keenelandHipsUrl("202202"), /paramValues=202202/);
  assert.equal(hipNumber("0001"), "1");
  assert.equal(keenelandPdfUrl("../sales/Sep21/pdfs/2396.pdf", "2396"), "https://secure.keeneland.com/sales/Sep21/pdfs/2396.pdf");
  const hips = keenelandHipsFromJson(JSON.parse(keenHips.toString()), {
    saleCode: "202202",
    saleName: "2021 September Yearling Sale",
    saleDate: "2021-09-13",
    saleType: "Y",
    sourceUrl: keenelandHipsUrl("202202"),
  });
  const magic = hips.find((hip) => hip.horseName === "Magic Glass");
  assert.equal(magic.hip, "2396");
  assert.equal(magic.saleCode, "Sep21");
  assert.equal(magic.sire, "Good Magic");
  assert.equal(magic.dam, "Majestic Heat");
  assert.equal(magic.foalYear, 2020);
  assert.equal(magic.catalogUrl, "https://secure.keeneland.com/sales/Sep21/pdfs/2396.pdf");
  assert.equal(hips.find((hip) => hip.hip === "1").horseName, "Supermajority");
});

test("same-horse sales sort by sale date, newest first", () => {
  const rows = sortBySaleDateDesc([
    { hip: "2396", saleDate: "2021-09-13", sale: "Keeneland September" },
    { hip: "125", saleDate: "2024-02-05", sale: "Kentucky Winter Mixed" },
  ]);
  assert.deepEqual(rows.map((row) => row.hip), ["125", "2396"]);
  const opened = newestSaleFirst([
    { house: "keeneland", sale_code: "Sep21", sale_name: "2021 September Yearling Sale", sale_date: "2021-09-13", hip: "2396", sire: "Good Magic", dam: "Majestic Heat", foaling_year: 2020, consignor: "", catalog_url: "https://secure.keeneland.com/sales/Sep21/pdfs/2396.pdf" },
    { house: "fasig", sale_code: "20240205", sale_name: "Kentucky Winter Mixed", sale_date: "2024-02-05", hip: "125", sire: "Good Magic", dam: "Majestic Heat", foaling_year: 2020, consignor: "", catalog_url: "https://www.fasigtipton.com/catalogs/2024/0205/125.pdf" },
  ]);
  assert.equal(opened[0].hip, "125");
  assert.equal(opened[0].sale_date, "2024-02-05");
});

test("a bare horse-name search resolves Magic Glass from the public sale JSON", async () => {
  const body = await searchCatalog({ name: "Magic Glass" });
  assert.equal(body.results[0].displayName, "Magic Glass");
  assert.equal(body.results[0].hip, "125");
  assert.equal(body.results[0].saleDate, "2024-02-05");
  assert.equal(body.results[0].officialCatalogUrl, "https://www.fasigtipton.com/catalogs/2024/0205/125.pdf");
  assert.equal(body.results[0].identity, "exact");
  const saved = await supabase.from("auction_hip_index").select("hip,sale_date,catalog_url,registered_name").eq("name_key", "magic glass");
  const hips = (saved.data ?? []).map((row) => row.hip).sort();
  assert.deepEqual(hips, ["125", "2396"]);
  const built = await fetch(origin + "/api/catalog/built?name=" + encodeURIComponent("Magic Glass"));
  const page = await built.json();
  assert.equal(built.status, 200, JSON.stringify(page));
  assert.equal(page.built.sales[0].hip, "125");
  assert.equal(page.built.officialCatalogUrl, "https://www.fasigtipton.com/catalogs/2024/0205/125.pdf");
  assert.ok(Array.isArray(page.built.otherSales));
  assert.equal(page.built.otherSales[0].hip, "125");
  assert.equal(page.built.otherSales[0].saleDate, "2024-02-05");
  assert.ok(page.built.otherSales.some((sale) => sale.hip === "2396" && sale.saleDate === "2021-09-13"));
  assert.ok(page.built.otherSales[0].hipId);
});

test("the built PDF proxy streams an allowlisted official PDF and refuses other hosts", async () => {
  assert.equal(builtPdfUrlAllowed("https://www.fasigtipton.com/catalogs/2024/0205/125.pdf"), true);
  assert.equal(builtPdfUrlAllowed("https://secure.keeneland.com/sales/Sep21/pdfs/2396.pdf"), true);
  assert.equal(builtPdfUrlAllowed("https://evil.example/catalog.pdf"), false);
  assert.equal(builtPdfUrlAllowed("http://www.fasigtipton.com/catalogs/2024/0205/125.pdf"), false);
  assert.equal(builtPdfUrlAllowed("https://equibase.com/catalog.pdf"), false);
  const saved = await supabase.from("auction_hip_index").select("id,hip").eq("hip", "125").eq("house", "fasig").maybeSingle();
  assert.ok(saved.data?.id);
  const pdf = await fetch(origin + "/api/catalog/built/pdf?hipId=" + saved.data.id);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.equal(pdf.headers.get("content-disposition"), "inline");
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 4).toString("latin1"), "%PDF");
  await database.db.query(
    "insert into auction_hip_index (house, sale_code, sale_name, hip, sire, dam, sire_key, dam_key, catalog_url, source_url) values ('fasig', 'bad-host', 'Blocked Sale', '9', 'Sire', 'Dam', 'sire', 'dam', 'https://evil.example/9.pdf', 'https://evil.example/9.pdf')",
  );
  const blocked = await supabase.from("auction_hip_index").select("id").eq("sale_code", "bad-host").maybeSingle();
  const refused = await fetch(origin + "/api/catalog/built/pdf?hipId=" + blocked.data.id);
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).code, "catalog_pdf_blocked");
  const missing = await fetch(origin + "/api/catalog/built/pdf?hipId=not-a-hip");
  assert.equal(missing.status, 400);
});
