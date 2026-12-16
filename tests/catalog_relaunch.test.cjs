// Catalog accuracy for relaunch: unread emphasis stays plain, catalogs must agree, a newer book may only add.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { applyBlackType, blockCatalog, buildOwnCatalog, completeFromFamily, publishCatalog, reviewHtml } = require("../dist/lib/auction/catalogBuild");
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

test("a blocked page is not charged", () => {
  const blocked = blockCatalog(page(), "undated", [{ url: "https://example.com/anonymity", sale: "December Digital", hip: "659" }]);
  const published = publishCatalog(blocked);
  assert.equal(published.status, "blocked");
  assert.equal(published.chargeable, false);
  assert.equal(published.sections.length, 0);
  assert.equal(published.official[0].url, "https://example.com/anonymity");
});
