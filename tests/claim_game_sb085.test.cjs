const test = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const score = require("../dist/lib/claimPickScore.js");
const enrich = require("../dist/lib/claimPickEnrich.js");

test("SB-085: pickBestCareerRecord prefers the fuller lifetime record (Chiringo 34 starts over stale 24 starts)", () => {
  assert.equal(
    score.pickBestCareerRecord("24 starts: 5-3-3", "34 sts: 5-3-5"),
    "34 sts: 5-3-5",
  );
  assert.equal(
    score.pickBestCareerRecord("34 sts: 5-3-5", "24 starts: 5-3-3"),
    "34 sts: 5-3-5",
  );
  assert.equal(score.pickBestCareerRecord(null, undefined, "15 sts: 1-4-4"), "15 sts: 1-4-4");
});

test("SB-085: careerFactsFromProfile reads details.formfavCareer and picks the higher starts count", () => {
  const fromFormfavOnly = enrich.careerFactsFromProfile({
    career_prize: "$411,622",
    details: {
      formfavCareer: { starts: 34, wins: 5, places: 3, shows: 5 },
    },
  });
  assert.equal(fromFormfavOnly.record, "34 sts: 5-3-5");
  assert.equal(fromFormfavOnly.earningsUsd, 411622);

  const reconciled = enrich.careerFactsFromProfile({
    career_prize: "$411,622",
    details: {
      stayblzProfile: { career: { starts: 24, wins: 5, places: 3, shows: 3, earnings: 411622 } },
      formfavCareer: { starts: 34, wins: 5, places: 3, shows: 5 },
    },
  });
  assert.equal(reconciled.record, "34 sts: 5-3-5");
});

test("SB-085: scoreInputFor + buildClaimPickCard uses fuller profileCareer record for Chiringo ITM%", () => {
  const input = enrich.scoreInputFor({
    horseName: "Chiringo",
    sex: "gelding",
    age: 6,
    claimingPrice: 12500,
    earningsUsd: 411622,
    value: { record: "24 starts: 5-3-3", earningsUsd: 411622 },
    profileCareer: { record: "34 sts: 5-3-5", earningsUsd: 411622, salePriceUsd: null },
  });
  assert.equal(input.record, "34 sts: 5-3-5");
  const card = score.buildClaimPickCard(input);
  const itm = card.scoreBreakdown.factors.find((f) => f.key === "consistency_itm");
  assert.ok(itm, "consistency_itm factor should be present");
  assert.equal(itm.displayValue, "38.2% ITM");
});

test("SB-085: reconcileTagMultiples rewrites stale claiming tag multiples (Music Clarifcation & Sara's Shaman)", () => {
  const music = score.reconcileTagMultiples(
    "Auction sale $47,000 (9.4x $5,000 tag); career earnings $57,170 (11.4x $5,000 tag). KEESEP'23 $47K",
    8000,
  );
  assert.equal(
    music,
    "Auction sale $47,000 (5.9x $8,000 tag); career earnings $57,170 (7.1x $8,000 tag). KEESEP'23 $47K",
  );

  const sara = score.reconcileTagMultiples(
    "Career earnings $60,000 (2x $30,000 tag); auction sale $90,000 (3x $30,000 tag).",
    17500,
  );
  assert.equal(
    sara,
    "Career earnings $60,000 (3.4x $17,500 tag); auction sale $90,000 (5.1x $17,500 tag).",
  );

  // Matching tag is left untouched
  const same = score.reconcileTagMultiples("Auction sale $47,000 (5.9x $8,000 tag).", 8000);
  assert.equal(same, "Auction sale $47,000 (5.9x $8,000 tag).");

  // Missing/zero tag is left untouched
  assert.equal(score.reconcileTagMultiples("Auction sale $47,000 (9.4x $5,000 tag).", null), "Auction sale $47,000 (9.4x $5,000 tag).");
  assert.equal(score.reconcileTagMultiples(null, 8000), null);
});
