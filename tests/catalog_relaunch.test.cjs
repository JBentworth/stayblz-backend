// Catalog accuracy for relaunch: unread emphasis stays plain, catalogs must agree, a newer book may only add.
const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
process.env.NODE_ENV = "test";
const { applyBlackType, blockCatalog, buildOwnCatalog, completeFromFamily, publishCatalog, reviewHtml } = require("../dist/lib/auction/catalogBuild");
const { choicesFromRows } = require("../dist/lib/auction/catalogBuilt");
const { groupCatalogHits } = require("../dist/lib/auction/catalogSearch");
const { reconcileSections, crossCheckSection } = require("../dist/lib/auction/catalogReconcile");
const { headerFromPdfText, foalingYearOf } = require("../dist/lib/auction/catalogAccuracy");
const { parseCatalogPage } = require("../dist/lib/auction/catalogPage");

const fetchedAt = "2026-12-14T00:00:00.000Z";

function page() {
  return buildOwnCatalog(
    "By TAPIT (2001). Leading sire.\n1st dam\nSTORMY SUNDAY, by Sir Cat. Dam of 9 foals. HANSEN (c. by Tapit). Anonymity (f. by Tapit). Tapanna (g. by Tapit).\n",
    { name: "Anonymity", sourceUrl: "https://example.com/anonymity", fetchedAt, sale: {
      sale: "December Digital", hip: "659", date: "2026-12-09", price: "", buyer: "", consignor: "", inFoalTo: "",
      sourceUrl: "https://example.com/anonymity", fetchedAt,
    } },
  );
}

test("unread emphasis stays plain, is flagged, and is not charged", () => {
  const painted = applyBlackType(page(), null);
  const published = publishCatalog(painted);
  assert.equal(published.status, "emphasis-unknown");
  assert.equal(published.emphasisKnown, false);
  assert.equal(published.chargeable, false);
  assert.match(published.note, /Black type not verified, see official catalog/);
  assert.equal(published.internal.blackType, "unknown");
  for (const section of published.sections) {
    for (const line of section.lines) assert.equal(line.spans.every((span) => span.bold === false), true, section.id);
  }
  assert.equal(published.sections.find((section) => section.id === "dam-1").asOf, "2026-12-09");
  assert.equal(published.sections.find((section) => section.id === "dam-1").asOfLabel, "current as of December 9, 2026");
  assert.equal(published.sections.find((section) => section.id === "dam-1").source.date, "2026-12-09");
  assert.equal(published.sections.find((section) => section.id === "dam-1").source.sourceUrl, "https://example.com/anonymity");
  const html = reviewHtml(published);
  assert.match(html, /data-status="emphasis-unknown"/);
  assert.match(html, /Black type not verified, see official catalog/);
  assert.match(html, /https:\/\/example.com\/anonymity/);
  assert.equal(html.includes("<strong>HANSEN</strong>"), false);
  assert.match(html, /HANSEN/);
});

test("a newer catalog that only adds produce wins and keeps both dates", () => {
  const older = "1st dam STORMY SUNDAY, by Sir Cat. Dam of 2 foals. HANSEN. Winner, $10,000.";
  const newer = `${older} Later Foal (f. by Tapit). Winner, $12,500.`;
  const added = reconcileSections({ text: older, date: "2024-08" }, { text: newer, date: "2025-09" });
  assert.equal(added.kind, "newer-adds");
  assert.deepEqual(added.dates.sort(), ["2024-08", "2025-09"]);
  assert.equal(reconcileSections({ text: "one 2- year-old", date: "2024-08" }, { text: "one 2-year-old", date: "2025-08" }).kind, "same");
  assert.equal(reconcileSections({ text: "Winner, $10,000.", date: "2024-08" }, { text: "Winner, $12,500.", date: "2025-08" }).kind, "newer-adds");
  const verdict = crossCheckSection([
    { text: older, source: { sale: "Older", hip: "1", date: "2024-08", url: "https://example.com/old" } },
    { text: newer, source: { sale: "Newer", hip: "2", date: "2025-09", url: "https://example.com/new" } },
  ]);
  assert.equal(verdict.ok, true);
  assert.match(verdict.text, /Later Foal/);
  assert.deepEqual(verdict.dates.sort(), ["2024-08", "2025-09"]);
  assert.equal(verdict.provenance.url, "https://example.com/new");
});

test("a real catalog conflict blocks the page and shows the official links only", () => {
  assert.equal(reconcileSections({ text: "Winner at 2, $10,000.", date: "2024-08" }, { text: "Unplaced.", date: "2025-08" }).kind, "conflict");
  const section = (text, url, date) => ({
    id: "dam-1",
    label: "1st dam",
    text,
    missing: "",
    asOf: date,
    lines: [{ text, caps: false, kind: "lead", spans: [{ text, bold: false, italic: false }] }],
    source: { sourceUrl: url, fetchedAt: date, from: "sibling", citation: "sibling", date },
  });
  const own = buildOwnCatalog("By TAPIT (2001). Black-type winner of $557,300. Leading sire of many stakes winners.\n1st dam\nSTORMY SUNDAY, by Sir Cat. Winner at 2, $10,000.\n", {
    name: "Anonymity",
    sourceUrl: "https://example.com/own",
    fetchedAt,
    sale: { sale: "Own", hip: "1", date: "2024-08-01", price: "", buyer: "", consignor: "", inFoalTo: "", sourceUrl: "https://example.com/own", fetchedAt },
  });
  own.sections = own.sections.map((row) => row.id === "dam-1" ? section("1st dam STORMY SUNDAY, by Sir Cat. Winner at 2, $10,000.", "https://example.com/own", "2024-08-01") : row);
  const blocked = completeFromFamily(own, [{
    relation: "full_sibling",
    name: "Hansen",
    sire: "Tapit",
    dam: "Stormy Sunday",
    sourceUrl: "https://example.com/other",
    sourceDate: "2025-09-01",
    sale: "Other sale",
    hip: "2",
    foalingYear: 2009,
    sections: [section("1st dam STORMY SUNDAY, by Sir Cat. Unplaced.", "https://example.com/other", "2025-09-01")],
    bracket: [],
  }]);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.blockedReason, "conflict");
  assert.equal(blocked.chargeable, false);
  assert.equal(blocked.sections.length, 0);
  assert.equal(JSON.stringify(blocked.sections).includes("Unplaced"), false);
  assert.equal(blocked.official.some((link) => link.url === "https://example.com/other"), true);
  const html = reviewHtml(blocked);
  assert.match(html, /data-status="blocked"/);
  assert.match(html, /https:\/\/example.com\/other/);
  assert.equal(html.includes("Unplaced"), false);
});

test("a mare's breeding date is not her foal year", () => {
  const text = "Hip No. 12\nConsigned by Test Farm\nBAY MARE\nBelieved in foal to Constitution\nLast Service March 28, 2024\nFoaled May 3, 2012\nBy TAPIT (2001). Stakes winner.\n1st dam\nSTORMY SUNDAY, by Sir Cat. Winner.\n2nd dam\nTHINKING, by Somebody. Winner.\n";
  assert.equal(foalingYearOf(text), 2012);
  const header = headerFromPdfText(text);
  assert.equal(header.foalingYear, 2012);
  assert.equal(header.sex, "mare");
  const parsed = parseCatalogPage(text, "fasig", "https://example.com/mare");
  assert.equal(parsed.foalingDate, "2012-05-03");
});

test("a bare name that matches two horses is a chooser, and one horse is not", () => {
  const rows = [
    { id: "11111111-1111-4111-8111-111111111111", registered_name: "Texas Tea", sire: "Tapit", dam: "Stormy Sunday", foaling_year: 2014, breed: "TB", catalog_url: "https://example.com/a", sale_date: "2015-10-01" },
    { id: "22222222-2222-4222-8222-222222222222", registered_name: "Texas Tea", sire: "Tapit", dam: "Stormy Sunday", foaling_year: 2014, breed: "TB", catalog_url: "https://example.com/b", sale_date: "2016-09-01" },
    { id: "33333333-3333-4333-8333-333333333333", registered_name: "Texas Tea", sire: "Curlin", dam: "Other Dam", foaling_year: 2018, breed: "QH", catalog_url: "https://example.com/c", sale_date: "2019-09-01" },
  ];
  const choose = choicesFromRows(rows);
  assert.equal(choose.length, 2);
  assert.deepEqual(choose.map((horse) => horse.hipId), ["22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"]);
  assert.deepEqual(Object.keys(choose[0]).sort(), ["breed", "dam", "foalYear", "hipId", "name", "sire"]);
  assert.equal(choose[0].name, "Texas Tea");
  assert.equal(choose[0].sire, "Tapit");
  assert.equal(choose[0].dam, "Stormy Sunday");
  assert.equal(choose[0].foalYear, 2014);
  assert.equal(choose[0].breed, "TB");
  assert.equal(choose[1].breed, "QH");
  assert.equal(JSON.stringify(choose).includes("pedigree"), false);
  const one = choicesFromRows(rows, { sire: "Curlin", dam: "Other Dam", year: 2018 });
  assert.equal(one.length, 1);
  assert.equal(one[0].hipId, "33333333-3333-4333-8333-333333333333");
});

test("catalog search keeps one row per horse and still names sire, dam, and foal year", () => {
  const hit = (hip, year) => ({
    catalogPageId: hip,
    horseId: null,
    displayName: "Texas Tea",
    hip,
    sale: "October",
    saleDate: `${year + 1}-10-01`,
    sire: "Tapit",
    dam: "Stormy Sunday",
    foalingYear: year,
    matchReason: "name",
    source: "index",
    breed: "TB",
  });
  const grouped = groupCatalogHits([hit("1", 2014), hit("2", 2014), { ...hit("3", 2018), sire: "Curlin", dam: "Other Dam", displayName: "Texas Tea" }]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].hip, "1");
  assert.equal(grouped[0].sire, "Tapit");
  assert.equal(grouped[0].dam, "Stormy Sunday");
  assert.equal(grouped[0].foalingYear, 2014);
  assert.equal(grouped[1].sire, "Curlin");
  assert.equal(grouped[1].dam, "Other Dam");
  assert.equal(grouped[1].foalingYear, 2018);
});

test("a blocked page is not charged", () => {
  const blocked = blockCatalog(page(), "undated", [{ url: "https://example.com/anonymity", sale: "December Digital", hip: "659" }]);
  const published = publishCatalog(blocked);
  assert.equal(published.status, "blocked");
  assert.equal(published.chargeable, false);
  assert.equal(published.sections.length, 0);
  assert.equal(published.official[0].url, "https://example.com/anonymity");
});
