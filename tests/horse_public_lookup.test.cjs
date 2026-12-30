const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
process.env.FEATURE_HORSE_CAREER_SUMMARY = "on";

const {
  parseLookupJson,
  identityMatches,
  allowedCatalogUrl,
  extractJsonObject,
  lookupStatus,
} = require("../dist/lib/horsePublicLookupParse");
const { hipsFromKeenelandIndex } = require("../dist/lib/auction/hipCrawl");
const { hipsFromKeenelandBookText } = require("../dist/lib/auction/keenelandCatalogLoader");
const { catalogSubject } = require("../dist/lib/auction/catalogBuilt");
const { horseEligibleForBackfill } = require("../dist/lib/horsePublicBackfill");
const { applySummaryToStats, summaryView } = require("../dist/lib/horseCareerStore");
const { horsePublicLookupV2On, horseCareerSummaryOn } = require("../dist/lib/features");
const { keenelandHipPdf } = require("../dist/lib/auction/parse");

const cite = [{ label: "Keeneland", url: "https://secure.keeneland.com/sales/k326/pdfs/2746.pdf" }];

test("flags default on unless exactly off", () => {
  const lookup = process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2;
  const career = process.env.FEATURE_HORSE_CAREER_SUMMARY;
  delete process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2;
  delete process.env.FEATURE_HORSE_CAREER_SUMMARY;
  assert.equal(horsePublicLookupV2On(), true);
  assert.equal(horseCareerSummaryOn(), true);
  process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "off";
  process.env.FEATURE_HORSE_CAREER_SUMMARY = "off";
  assert.equal(horsePublicLookupV2On(), false);
  assert.equal(horseCareerSummaryOn(), false);
  process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = lookup;
  process.env.FEATURE_HORSE_CAREER_SUMMARY = career;
});

test("parser repairs JSON and keeps cited career totals", () => {
  const raw = '```json\n{"identity":{"name":"Shanghai Tariff","sire":"Shanghai Bobby","dam":"Star White","foalYear":2015,"citations":[{"label":"Keeneland","url":"https://secure.keeneland.com/sales/k326/pdfs/2746.pdf"}]},"career":{"starts":23,"wins":6,"seconds":6,"thirds":3,"earnings":426945,"citations":[{"label":"Keeneland","url":"https://secure.keeneland.com/sales/k326/pdfs/2746.pdf"}]},}\n```';
  const facts = parseLookupJson(raw, cite);
  assert.ok(facts);
  assert.equal(facts.career.starts, 23);
  assert.equal(facts.career.earningsCents, 42694500);
  assert.equal(facts.identity.sire, "Shanghai Bobby");
});

test("uncited facts stay null and catalog urls must be sale-house hosts", () => {
  const facts = parseLookupJson(JSON.stringify({
    identity: { name: "Shanghai Tariff", sire: "Shanghai Bobby", dam: "Star White" },
    career: { starts: 23, wins: 6 },
    catalog: { url: "https://example.com/not-a-sale.pdf", hip: "2746" },
  }));
  assert.equal(facts.career.starts, null);
  assert.equal(facts.catalog.url, null);
  assert.equal(allowedCatalogUrl("https://secure.keeneland.com/sales/k326/pdfs/2746.pdf"), "https://secure.keeneland.com/sales/k326/pdfs/2746.pdf");
  assert.equal(allowedCatalogUrl("https://www.equibase.com/profiles/Results.cfm?type=Horse"), null);
});

test("identity mismatch is not_found and season mismatch keeps totals", () => {
  const facts = parseLookupJson(JSON.stringify({
    identity: { name: "Other Horse", sire: "Shanghai Bobby", dam: "Star White", foalYear: 2015, citations: cite },
    career: { starts: 23, wins: 6, seconds: 6, thirds: 3, citations: cite },
    seasons: [{ year: 2018, starts: 2, wins: 0, seconds: 0, thirds: 0, citations: cite }],
  }), cite);
  assert.equal(identityMatches({ name: "Shanghai Tariff", sire: "Shanghai Bobby", dam: "Star White", year: 2015 }, facts), false);
  assert.equal(facts.seasonMismatch, true);
  assert.equal(facts.career.starts, 23);
  assert.equal(lookupStatus(facts, false).status, "not_found");
});

test("extractJsonObject recovers a wrapped object", () => {
  const found = extractJsonObject('note {"identity":{"name":"A"}} trailing');
  assert.equal(found.identity.name, "A");
});

test("unknown career stats stay null instead of 0", () => {
  const blank = applySummaryToStats(
    { starts: 0, wins: 0, places: 0, shows: 0, earnings_cents: 0, last_race: null },
    summaryView(undefined),
  );
  assert.equal(blank.starts, null);
  const known = applySummaryToStats(
    { starts: 0, wins: 0, places: 0, shows: 0, earnings_cents: 0, last_race: null },
    summaryView({ starts: 23, wins: 6, seconds: 6, thirds: 3, earnings_cents: 42694500, source_kind: "owner", source_label: "Owner-provided", citations: cite }),
  );
  assert.equal(known.starts, 23);
  assert.equal(known.wins, 6);
});

test("mixed-sale Keeneland index keeps mares", () => {
  const text = [
    "2746  m.  Shanghai Bobby  Star White",
    "2747  f.  Tapit  Take Charge Brandi",
  ].join("\n");
  const hips = hipsFromKeenelandIndex(text, {
    house: "keeneland",
    saleCode: "k326",
    saleName: "Keeneland November 2026 Breeding Stock Sale",
    saleDate: "2026-11-02",
    sourceUrl: "https://secure.keeneland.com/sales/k326/pdfs/Book4.pdf",
    catalogFor: (hip) => keenelandHipPdf("k326", hip),
  });
  assert.equal(hips.some((row) => row.hip === "2746" && row.sex === "mare" && row.sire === "Shanghai Bobby"), true);
});

test("Keeneland resolver URL is the official hip PDF", () => {
  assert.equal(keenelandHipPdf("k326", "2746"), "https://secure.keeneland.com/sales/k326/pdfs/2746.pdf");
});

test("Shanghai Tariff catalog fixture parses as this mare", () => {
  const text = require("node:fs").readFileSync("tests/fixtures/catalog/keeneland-k326-2746.txt", "utf8");
  const subject = catalogSubject(text);
  assert.ok(subject);
  assert.equal(subject.hip, "2746");
  assert.equal(subject.name, "Shanghai Tariff");
  assert.equal(subject.sire, "Shanghai Bobby");
  assert.equal(subject.dam, "Star White");
  assert.equal(subject.year, 2015);
  assert.equal(subject.sex, "mare");
  const hips = hipsFromKeenelandBookText(text, { code: "k326", name: "Keeneland November 2026 Breeding Stock Sale", date: "2026-11-02" });
  assert.equal(hips[0].hip, "2746");
  assert.match(text, /Saylorville S/);
  assert.match(text, /Spring Fever S/);
  assert.match(text, /Carousel S/);
  assert.match(text, /Satin and Lace/);
  assert.doesNotMatch(text, /Prairie Rose/);
  assert.doesNotMatch(text, /Dream Supreme/);
});

test("backfill skips Pending names and horses under 2", () => {
  assert.equal(horseEligibleForBackfill({ name: "Pending", foaled_year: 2018 }), false);
  assert.equal(horseEligibleForBackfill({ name: "Yearling", foaled_year: new Date().getUTCFullYear() }), false);
  assert.equal(horseEligibleForBackfill({ name: "Shanghai Tariff", foaled_year: 2015 }), true);
});
