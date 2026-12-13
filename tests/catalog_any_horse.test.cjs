// Rebuilt catalog pages. Sections are copied from the PDF. A disagreement blocks the page.
const { test, before, after } = require("node:test");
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
const { useCatalogTexts } = require("../dist/lib/auction/catalogResolve");
const {
  asOfLabel,
  buildFromDam,
  buildShift,
  buildSibling,
  catalogDate,
  conflictRate,
  familyBlocks,
  reconcileSections,
  whitespaceNorm,
} = require("../dist/lib/auction/catalogFamily");
const { heritageCatalogLinks, heritageYearlingCatalog, hipsFromQuarterHorseBook } = require("../dist/lib/auction/qhSales");
const { catalogBodyCap } = require("../dist/lib/auction/http");
const { catalogSheet } = require("../dist/lib/auction/catalogSheet");
const { catalogIndexRefreshArmed } = require("../dist/lib/auction/schedule");

const pageText = fs.readFileSync("tests/fixtures/heritage-2025-qhy-hip-383.txt", "utf8");
const practice = "44444444-4444-4444-8444-444444444444";
const hipUrl = "https://heritageplace.com/sales_2025/QHY/hip-383.pdf";
let database, server, origin;

function catalog(text, extra = {}) {
  return {
    sale: "2025 Heritage Place Quarter Horse Yearling Sale",
    hip: "383",
    url: hipUrl,
    sha256: "a".repeat(64),
    date: catalogDate(text),
    text,
    emphasisKnown: false,
    ...extra,
  };
}

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query(
    `insert into racing_horses (id, name, country, foaled_year, sex, sire, dam, dam_sire, breed)
     values ($1, 'Perfect Practice', 'US', 2019, 'mare', 'One Famous Eagle', 'Little Talks', 'Favorite Cartel', 'quarter_horse')`,
    [practice],
  );
  await database.db.query(
    `insert into auction_hip_index (house, sale_code, sale_name, sale_date, hip, subject, subject_key, sire, dam, sire_key, dam_key, foaling_year, sex, catalog_url)
     values ('heritage', '2025-qhy', '2025 Heritage Place Quarter Horse Yearling Sale', '2025-09-17', '383', 'Daybrake', 'daybrake',
             'Kiss My Hocks', 'Perfect Practice', 'kiss my hocks', 'perfect practice', 2024, 'colt', $1)`,
    [hipUrl],
  );
  useCatalogTexts(async (url) => (url === hipUrl ? { text: pageText, sha256: "b".repeat(64) } : null));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  useCatalogTexts(null);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("shift-up copies Little Talks and Babe On The Fly verbatim, with a catalog date", async () => {
  const response = await fetch(`${origin}/api/horses/${practice}/catalog-page`);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.state, "page");
  assert.equal(body.source, "shift");
  assert.equal(body.charged, false);
  assert.equal(body.asOfLabel, "current as of August 2025");
  assert.match(body.label, /Stayblz catalog page · built from 2025 Heritage Place Quarter Horse Yearling Sale catalogs, updated 2025-08/);
  const blocks = familyBlocks(pageText);
  const first = body.sections.find((section) => section.role === "1st");
  const second = body.sections.find((section) => section.role === "2nd");
  const own = body.sections.find((section) => section.role === "own");
  assert.match(first.text, /^1st dam LITTLE TALKS SI 94/);
  assert.match(second.text, /^2nd dam Babe On The Fly SI 101/);
  assert.match(own.text, /^Perfect Practice SI 103/);
  assert.equal(whitespaceNorm(first.text).replace(/^1st dam/, "2nd dam"), whitespaceNorm(blocks.second));
  assert.equal(whitespaceNorm(second.text).replace(/^2nd dam/, "3rd dam"), whitespaceNorm(blocks.third));
  assert.match(first.text, /LITTLE TALKS SI 94/);
  assert.match(first.text, /\[G1\]/);
  assert.match(second.text, /Babe On The Fly SI 101/);
  assert.match(second.text, /\[R\]/);
  assert.match(own.text, /Kissin Perfect SI 105/);
  assert.equal(first.asOfLabel, "current as of August 2025");
  assert.equal(first.provenance.hip, "383");
  assert.equal(first.provenance.sha256, "b".repeat(64));
  for (const section of body.sections) assert.match(section.asOfLabel, /^current as of /);

  process.env.FEATURE_CATALOG_ANY_HORSE = "";
  const hidden = await fetch(`${origin}/api/horses/${practice}/catalog-page`);
  assert.equal(hidden.status, 404);
  process.env.FEATURE_CATALOG_ANY_HORSE = "on";
  const clashText = pageText.replaceAll("Ruidoso Derby [G1]", "Ruidoso Derby [G2]");
  const other = "https://heritageplace.com/sales_2024/QHY/hip-12.pdf";
  useCatalogTexts(async (url) => {
    if (url === hipUrl) return { text: pageText, sha256: "b".repeat(64) };
    if (url === other) return { text: clashText, sha256: "c".repeat(64) };
    return null;
  });
  await database.db.query(
    `insert into auction_hip_index (house, sale_code, sale_name, sale_date, hip, subject, subject_key, sire, dam, sire_key, dam_key, foaling_year, sex, catalog_url)
     values ('heritage', '2024-qhy', '2024 Heritage Place Quarter Horse Yearling Sale', '2024-09-01', '12', 'Other Foal', 'other foal',
             'Kiss My Hocks', 'Perfect Practice', 'kiss my hocks', 'perfect practice', 2023, 'filly', $1)`,
    [other],
  );
  const blocked = await fetch(`${origin}/api/horses/${practice}/catalog-page`);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.state, "unavailable");
  assert.equal(blockedBody.reason, "conflict");
  assert.equal(blockedBody.charged, false);
  assert.equal(JSON.stringify(blockedBody).includes("Golden State Million"), false);
  assert.equal(blockedBody.official.length, 2);
});

test("a newer catalog may add produce, and any other disagreement blocks the page", () => {
  const older = catalog(pageText, { date: "2025-08", hip: "383" });
  const added = pageText.replace(
    "3rd dam",
    "   Later Foal SI 90 (f. by Kiss My Hocks). Winner at 2, 2026, $12,000.\n3rd dam",
  );
  const newer = catalog(added, { date: "2025-09", hip: "400", url: "https://heritageplace.com/sales_2025/QHY/hip-400.pdf" });
  const addedPage = buildShift([older, newer], { name: "Perfect Practice", sex: "mare", year: 2019, sire: "One Famous Eagle", dam: "Little Talks" }, []);
  assert.equal(addedPage.blocked, undefined);
  const first = addedPage.sections.find((section) => section.role === "1st");
  assert.match(first.text, /Later Foal SI 90/);
  assert.deepEqual(first.dates.sort(), ["2025-08", "2025-09"]);
  const clash = pageText.replace("LITTLE TALKS SI 94", "OTHER TALKS SI 94");
  const blocked = buildShift(
    [older, catalog(clash, { date: "2025-09", hip: "401", url: "https://heritageplace.com/sales_2025/QHY/hip-401.pdf" })],
    { name: "Perfect Practice", sex: "mare", year: 2019, sire: "One Famous Eagle", dam: "Little Talks" },
    [],
  );
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, "conflict");
  assert.equal(blocked.official.length, 2);
  const undated = catalog(pageText.replace(/QData[^\n]*/i, ""), { date: "" });
  const hidden = buildShift([undated], { name: "Perfect Practice", sex: "mare", year: 2019, sire: "One Famous Eagle", dam: "Little Talks" }, []);
  assert.equal(hidden.reason, "undated");
  assert.equal(reconcileSections({ text: "Dam of 1 foal.", date: "2024-08" }, { text: "Dam of 2 foals.\nNew Foal SI 90. Winner, $1,000.", date: "2025-08" }).kind, "newer-adds");
  assert.equal(reconcileSections({ text: "Winner at 2, $10,000.", date: "2024-08" }, { text: "Unplaced.", date: "2025-08" }).kind, "conflict");
  assert.equal(reconcileSections({ text: "one 2- year-old", date: "2024-08" }, { text: "one 2-year-old", date: "2025-08" }).kind, "same");
  assert.equal(reconcileSections({ text: "Kindergarten Fut. [G2]", date: "2024-08" }, { text: "Kindergarten Futurity [G2]", date: "2025-08" }).kind, "same");
  assert.equal(reconcileSections({ text: "All American Juvenile Inv. [G3]", date: "2024-08" }, { text: "All American Juvenile Juv. [G3]", date: "2025-08" }).kind, "conflict");
  assert.equal(reconcileSections({ text: "New Mexico bred", date: "2024-08" }, { text: "NM bred", date: "2025-08" }).kind, "same");
  assert.equal(reconcileSections({ text: "by Maria", date: "2024-08" }, { text: "by Mariah", date: "2025-08" }).kind, "conflict");
  assert.equal(reconcileSections({ text: "Winner, $10,000.", date: "2024-08" }, { text: "Winner, $12,500.", date: "2025-08" }).kind, "newer-adds");
});

test("a sibling page keeps the dam section, and the dam's page shifts her family down", () => {
  const source = catalog(pageText);
  const sibling = buildSibling([source], { name: "Unsold Foal", sex: "colt", year: 2024, sire: "Kiss My Hocks", dam: "Perfect Practice" }, []);
  assert.equal(sibling.source, "sibling");
  assert.equal(whitespaceNorm(sibling.sections.find((section) => section.role === "1st").text), whitespaceNorm(familyBlocks(pageText).first));
  assert.equal(sibling.header.name, "Unsold Foal");
  const damPage = catalog(
    "Hip No.\nConsigned by Test\nHip No.\n12\nLittle Talks\nBy FAVORITE CARTEL SI 104 (2001). Stakes winner.\n1st dam\nBabe On The Fly SI 101, by Strawfly Special. 4 wins to 3, $246,111 [G1].\n2nd dam\nSix On The Beach SI 106, by Dash For Cash. Winner.\nQData Custom Catalogs 8/2024\n",
    { hip: "12", date: "2024-08", sale: "2024 Heritage Place Quarter Horse Yearling Sale" },
  );
  const dam = buildFromDam([damPage], { name: "Perfect Practice", sex: "mare", year: 2019, sire: "One Famous Eagle", dam: "Little Talks" }, []);
  assert.equal(dam.source, "dam");
  assert.match(dam.sections.find((section) => section.role === "2nd").text, /^2nd dam Babe On The Fly SI 101/);
  assert.match(dam.sections.find((section) => section.role === "3rd").text, /^3rd dam Six On The Beach SI 106/);
  assert.equal(dam.asOfLabel, asOfLabel("2024-08"));
});

test("two catalogs of one dam are counted in the conflict rate", () => {
  const left = catalog(pageText, { hip: "1" });
  const right = catalog(pageText, { hip: "2", url: "https://heritageplace.com/sales_2025/QHY/hip-2.pdf" });
  const same = conflictRate([left, right]);
  assert.equal(same.compared > 0, true);
  assert.equal(same.conflicts, 0);
  assert.equal(same.rate, 0);
  const other = catalog(pageText.replace("LITTLE TALKS SI 94", "OTHER TALKS SI 94"), { hip: "3" });
  const clash = conflictRate([left, other]);
  assert.equal(clash.conflicts > 0, true);
});

test("Heritage catalog links and the weekly refresh stay off in tests", () => {
  assert.equal(heritageYearlingCatalog(2025), "https://heritageplace.com/sales_2025/QHY/2025QHYCatalog.pdf");
  const links = heritageCatalogLinks('<a href="/sales_2025/QHY/2025QHYCatalog.pdf">book</a><a href="/about">no</a>');
  assert.deepEqual(links, ["https://heritageplace.com/sales_2025/QHY/2025QHYCatalog.pdf"]);
  assert.equal(catalogIndexRefreshArmed(), false);
  const sheet = catalogSheet(
    buildShift([catalog(pageText)], { name: "Perfect Practice", sex: "mare", year: 2019, sire: "One Famous Eagle", dam: "Little Talks" }, []),
    null,
    "https://heritageplace.com/sales_2025/QHY/2025QHYCatalog.pdf",
  );
  const shown = sheet.blocks.map((block) => block.spans.map((span) => span.text).join("")).join("\n");
  assert.match(shown, /By One Famous Eagle/);
  assert.match(shown, /1st dam LITTLE TALKS SI 94/);
  assert.match(shown, /2nd dam Babe On The Fly SI 101/);
  assert.equal(shown.includes("Sire of 322 ROM"), false);
  assert.equal(/\n2nd dam\s+LITTLE TALKS/.test(shown), false);
  assert.equal(catalogBodyCap("heritageplace.com"), 80 * 1024 * 1024);
  assert.equal(catalogBodyCap("www.fasigtipton.com"), 20 * 1024 * 1024);
  const hips = hipsFromQuarterHorseBook(pageText);
  assert.equal(hips[0].hip, "383");
  assert.equal(hips[0].name, "Daybrake");
  assert.equal(hips[0].dam.includes("Perfect Practice"), true);
});
