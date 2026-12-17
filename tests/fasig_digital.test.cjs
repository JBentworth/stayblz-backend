// Fasig Digital and the October yearling book. HTTP is stubbed with pages fetched from the public catalogs.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_AUCTION_ARCHIVE = "on";
process.env.FEATURE_CATALOG_LOOKUP = "on";
process.env.CATALOG_RESOLVE_ONLINE = "on";
process.env.AUCTION_FETCH_GAP_MS = "0";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { useAuctionHttp } = require("../dist/lib/auction/http");
const { hostRobotsAllow } = require("../dist/lib/auction/robots");
const { siblingNames, chooseCatalog } = require("../dist/lib/auction/catalogFallback");
const { fasigHipPdf } = require("../dist/lib/auction/catalogResolve");
const { digitalEntryFrom } = require("../dist/lib/auction/fasigDigital");

const anonymityText = fs.readFileSync("tests/fixtures/catalog/fasig-digital-659.txt", "utf8");
const digitalCatalog = fs.readFileSync("tests/fixtures/catalog/fasig-digital-december-2026.json");
const yearlingPdf = fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.pdf");
const octoberPage = Buffer.from('{"sale_name":"Kentucky October Yearlings","sale_start_date":"10-26-2020"}');
const resultsPage = Buffer.from(JSON.stringify({ events: [{ id: 67, title: "December Digital Sale 2026" }] }));

let database;
let server;
let origin;
let catalogFetches = 0;

function responseFor(url) {
  const address = String(url);
  const headers = { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/plain" : null) };
  if (address.endsWith("/robots.txt")) {
    return { status: 403, url: address, headers, arrayBuffer: async () => Buffer.from("") };
  }
  if (address.includes("/results/")) return { status: 200, url: address, headers, arrayBuffer: async () => resultsPage };
  if (address.includes("/events/catalog/67")) {
    catalogFetches += 1;
    return { status: 200, url: address, headers, arrayBuffer: async () => digitalCatalog };
  }
  if (address.includes("/Kentucky-October-Yearlings")) return { status: 200, url: address, headers, arrayBuffer: async () => octoberPage };
  if (address.includes("/catalogs/2020/1026/web.pdf")) {
    return {
      status: 200,
      url: address,
      headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "application/pdf" : null) },
      arrayBuffer: async () => yearlingPdf,
    };
  }
  return { status: 404, url: address, headers, arrayBuffer: async () => Buffer.from("") };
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
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function search(query) {
  const response = await fetch(origin + "/api/search/catalog?" + query);
  assert.equal(response.status, 200);
  return response.json();
}

test("a Fasig Digital entry page keeps sire and dam from listing.meta, and the covering sire from the description", () => {
  const listing = {
    id: 8566,
    title: "Truge",
    lot_number: "616",
    sold_price: "4000.00",
    seller_name: "Greenfield Farms, Agent III",
    public_winner_display_name: "J Bentworth",
    description: "<p>In foal early to promising young sire Rock Your World.</p>",
    meta: { sire: "Dialed In", dam: "Reggae Queen", dob: "2014-04-06" },
  };
  const html = `<div data-page="${JSON.stringify({ props: { listing } }).replace(/"/g, "&quot;")}"></div>`;
  const row = digitalEntryFrom(html);
  assert.equal(row.name, "Truge");
  assert.equal(row.hip, "616");
  assert.equal(row.sire, "Dialed In");
  assert.equal(row.dam, "Reggae Queen");
  assert.equal(row.year, 2014);
  assert.equal(row.price, "$4,000");
  assert.equal(row.seller, "Greenfield Farms, Agent III");
  assert.equal(row.buyer, "J Bentworth");
  assert.equal(row.coveringSire, "Rock Your World");
  assert.equal(row.entryUrl, "https://digital.fasigtipton.com/sales/entry/8566");
});

test("Fasig hip PDFs are not zero-padded", () => {
  assert.equal(fasigHipPdf(2020, "1026", "98"), "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf");
  assert.equal(fasigHipPdf(2020, "1026", "098"), "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf");
});

test("an unreadable robots file is not a disallow, and a real disallow still stops the host", () => {
  assert.equal(hostRobotsAllow(403, "", "StayblzArchiveBot/1.0", "/events/catalog/67"), true);
  assert.equal(hostRobotsAllow(404, "", "StayblzArchiveBot/1.0", "/events/catalog/67"), true);
  assert.equal(hostRobotsAllow(200, "User-agent: *\nDisallow: /\n", "StayblzArchiveBot/1.0", "/events/catalog/67"), false);
  assert.equal(hostRobotsAllow(200, "<html>Just a moment</html>", "StayblzArchiveBot/1.0", "/events/catalog/67"), false);
  assert.equal(hostRobotsAllow(429, "", "StayblzArchiveBot/1.0", "/events/catalog/67"), false);
});

test("Anonymity's catalog names Hansen as her full brother by Tapit", () => {
  const siblings = siblingNames(anonymityText, "Tapit").filter((name) => name !== "Anonymity");
  assert.ok(siblings.includes("HANSEN"));
});

test("a dam page and a half sibling stay suggestions, and the newest dam page wins", () => {
  const { newestDamPage } = require("../dist/lib/auction/catalogFallback");
  const older = fact("Stormy Sunday", "Sir Cat", "Thinkin'strait", 2002, "20", true);
  older.fetchedAt = "2020-01-01T00:00:00.000Z";
  const newer = fact("Stormy Sunday", "Sir Cat", "Thinkin'strait", 2002, "21", true);
  newer.fetchedAt = "2026-12-09T00:00:00.000Z";
  assert.equal(newestDamPage("Stormy Sunday", [older, newer]).hip, "21");
  const half = fact("Other Foal", "Into Mischief", "Stormy Sunday", 2021, "85", true);
  const ask = { name: "Anonymity", sire: "Tapit", dam: "Stormy Sunday", year: 2014 };
  assert.equal(chooseCatalog(ask, [half]).kind, "maternal_half");
  const damPage = fact("Stormy Sunday", "Sir Cat", "Thinkin'strait", 2002, "20", true);
  assert.equal(chooseCatalog(ask, [damPage]).kind, "dam");
});

test("Anonymity's own page outranks a full sibling, and a sibling is only a suggestion", () => {
  const own = fact("Anonymity", "Tapit", "Stormy Sunday", 2014, "659", true);
  const brother = fact("Hansen", "Tapit", "Stormy Sunday", 2012, "1", true);
  const ask = { name: "Anonymity", sire: "Tapit", dam: "Stormy Sunday", year: 2014 };
  assert.equal(chooseCatalog(ask, [brother, own]).kind, "exact");
  assert.equal(chooseCatalog(ask, [brother, own]).fact.hip, "659");
  const onlyBrother = chooseCatalog(ask, [brother]);
  assert.equal(onlyBrother.kind, "full_sibling");
  assert.equal(onlyBrother.fact.name, "Hansen");
});

test("Anonymity is hip 659 in the Fasig Digital sale, with every line sourced", async () => {
  const body = await search("name=Anonymity&sire=Tapit&dam=" + encodeURIComponent("Stormy Sunday") + "&year=2014");
  const hit = body.results[0];
  assert.equal(hit.hip, "659");
  assert.equal(hit.identity, "exact");
  assert.equal(hit.sire, "Tapit");
  assert.equal(hit.dam, "Stormy Sunday");
  assert.equal(hit.foalingYear, 2014);
  assert.equal(hit.sale, "December Digital Sale 2026");
  assert.equal(hit.officialCatalogUrl, "https://digital.fasigtipton.com/sales/entry/9147/anonymity");
  assert.equal(hit.provenance.company, "Fasig-Tipton Digital");
  assert.equal(hit.provenance.sale, "December Digital Sale 2026");
  assert.equal(hit.provenance.hip, "659");
  assert.equal(hit.provenance.officialCatalogUrl, hit.officialCatalogUrl);
  assert.match(hit.provenance.sourceDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(body.resolveStatus, "ready");
  const lines = new Map(hit.lines.map((line) => [line.label, line]));
  assert.equal(lines.get("Buyer").value, "J Bentworth");
  assert.equal(lines.get("Price").value, "$11,000");
  assert.equal(lines.get("Hip").value, "659");
  for (const line of hit.lines) {
    assert.equal(line.sourceUrl, hit.officialCatalogUrl);
    assert.match(line.fetchedAt, /^\d{4}-\d{2}-\d{2}T/);
  }
  assert.equal(body.results.some((row) => row.hip === "232"), false);
  const saved = await supabase.from("auction_hip_index").select("hip,registered_name,house,sale_code").eq("hip", "659");
  assert.equal(saved.data[0].registered_name, "Anonymity");
  assert.equal(saved.data[0].house, "fasig");
  assert.equal(saved.data[0].sale_code, "d9147");
});

test("the second Anonymity lookup is answered from the cache", async () => {
  const before = catalogFetches;
  const body = await search("name=Anonymity&sire=Tapit&dam=" + encodeURIComponent("Stormy Sunday") + "&year=2014");
  assert.equal(body.results[0].hip, "659");
  assert.equal(body.results[0].identity, "exact");
  assert.equal(catalogFetches, before);
});

test("Tapit out of Stormy Sunday returns Anonymity's hip first", async () => {
  const body = await search("sire=Tapit&dam=" + encodeURIComponent("Stormy Sunday") + "&year=2014");
  assert.equal(body.results[0].hip, "659");
  assert.equal(body.results[0].displayName, "Anonymity");
});

test("Truge is hip 616, in foal to Rock Your World", async () => {
  const body = await search("name=Truge&sire=" + encodeURIComponent("Dialed In") + "&dam=" + encodeURIComponent("Reggae Queen") + "&year=2014");
  const hit = body.results[0];
  assert.equal(hit.hip, "616");
  assert.equal(hit.identity, "exact");
  assert.equal(hit.officialCatalogUrl, "https://digital.fasigtipton.com/sales/entry/8566/truge");
  const covering = hit.lines.find((line) => line.label === "In foal to");
  assert.equal(covering.value, "Rock Your World");
  assert.equal(covering.sourceUrl, hit.officialCatalogUrl);
});

test("Panther Island resolves to Fasig October 2020 hip 98, and the page does not print his name", async () => {
  const text = fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.txt", "utf8");
  assert.equal(/panther island/i.test(text), false);
  const body = await search("name=" + encodeURIComponent("Panther Island") + "&sire=Speightstown&dam=" + encodeURIComponent("Holiday Blues") + "&year=2019");
  const hit = body.results[0];
  assert.equal(hit.hip, "98");
  assert.equal(hit.identity, "exact");
  assert.equal(hit.displayName, "Panther Island");
  assert.equal(hit.note, "Sold as an unnamed yearling");
  assert.equal(hit.sire, "Speightstown");
  assert.equal(hit.dam, "Holiday Blues");
  assert.equal(hit.foalingYear, 2019);
  assert.equal(hit.officialCatalogUrl, "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf");
  assert.equal(hit.lines.some((line) => line.label === "Name"), false);
  assert.equal(hit.lines.some((line) => line.label === "Why"), false);
  for (const line of hit.lines) assert.equal(line.sourceUrl, hit.officialCatalogUrl);
  const named = await supabase.from("auction_hip_index").select("id,registered_name,catalog_url").ilike("registered_name", "%Panther%");
  assert.equal(named.data.length, 1);
  assert.equal(named.data[0].registered_name, "Panther Island");
  assert.equal(hit.hipIndexId, named.data[0].id);
  assert.equal(hit.catalogPageId, named.data[0].id);
  const byName = await search("name=" + encodeURIComponent("Panther Island"));
  assert.equal(byName.results[0].hip, "98");
  assert.equal(byName.results[0].identity, "exact");
  assert.equal(byName.results[0].note, "Sold as an unnamed yearling");
  assert.equal(hit.provenance.company, "Fasig-Tipton");
  assert.equal(hit.provenance.hip, "98");
  assert.equal(hit.provenance.officialCatalogUrl, hit.officialCatalogUrl);
});

test("Panther Island's own entry is October 2020 hip 98, not the 2021 Gulfstream sale of the same foal", async () => {
  await supabase.from("auction_hip_index").insert({
    house: "fasig",
    sale_code: "0331",
    sale_name: "The Gulfstream Sale",
    sale_date: "2021-03-31",
    hip: "124",
    sire: "Speightstown",
    dam: "Holiday Blues",
    sire_key: "speightstown",
    dam_key: "holiday blues",
    foaling_year: 2019,
    catalog_url: "https://www.fasigtipton.com/catalogs/2021/0331/124.pdf",
    source_url: "https://www.fasigtipton.com/catalogs/2021/0331/124.pdf",
  });
  const body = await search("name=" + encodeURIComponent("Panther Island") + "&sire=Speightstown&dam=" + encodeURIComponent("Holiday Blues") + "&year=2019");
  assert.equal(body.results[0].hip, "98");
  assert.equal(body.results[0].identity, "exact");
  const gulf = body.results.find((row) => row.hip === "124");
  assert.equal(gulf.identity, "exact");
  assert.notEqual(body.results[0].hip, "124");
});

function fact(name, sire, dam, year, hip, named) {
  return {
    name,
    sire,
    dam,
    year,
    hip,
    sale: "Test",
    url: "https://www.fasigtipton.com/catalogs/test.pdf",
    fetchedAt: "2026-12-13T00:00:00.000Z",
    namedOnPage: named,
  };
}
