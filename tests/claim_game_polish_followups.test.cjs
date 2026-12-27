const test = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const score = require("../dist/lib/claimPickScore.js");

test("starts vs outings: the scored card records the label its 'across N outings' prose uses", () => {
  const starts = Array.from({ length: 34 }, (_, index) => ({
    finishPosition: index < 5 ? 1 : index < 8 ? 2 : index < 13 ? 3 : 6,
  }));
  const card = score.buildClaimPickCard({
    horseName: "Chiringo",
    sex: "gelding",
    age: 6,
    claimingPrice: 10000,
    optionalClaiming: false,
    record: "32 sts: 5-3-5",
    earningsUsd: 411622,
    salePriceUsd: null,
    ownBlackType: null,
    ownBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    damStakesWinner: null,
    damStakesPlaced: null,
    careerStarts: starts,
  });
  assert.equal(card.recordLabel, "34 sts: 5-3-5");
  assert.ok(card.whatsGood.some((line) => /across 34 outings/.test(line)), card.whatsGood.join(" | "));
  assert.equal(card.cardVersion, score.CLAIM_PICK_CARD_VERSION);
});

test("starts vs outings: a record text with more starts than the stored starts list stays authoritative", () => {
  const card = score.buildClaimPickCard({
    horseName: "Sample",
    sex: "mare",
    age: 5,
    claimingPrice: 10000,
    optionalClaiming: false,
    record: "16 sts: 5-2-3",
    earningsUsd: 50000,
    salePriceUsd: null,
    ownBlackType: null,
    ownBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    damStakesWinner: null,
    damStakesPlaced: null,
    careerStarts: [{ finishPosition: 1 }],
  });
  assert.equal(card.recordLabel, "16 sts: 5-2-3");
});

test("0.1x rounding: backend tag multiples round half-up like the frontend", () => {
  assert.equal(score.formatTagMultiple(11.35), "11.4");
  assert.equal(score.formatTagMultiple(8.95), "9");
  assert.equal(score.formatTagMultiple(41.2), "41.2");
});
