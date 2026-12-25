const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const stakes = require("../dist/lib/claimPickStakes");
const score = require("../dist/lib/claimPickScore");
const enrich = require("../dist/lib/claimPickEnrich");
const picks = require("../dist/lib/claimPicks");

test("She's Lookin Lucky G3 Cardinal S. 2nd is Grade 3 Placed", () => {
  const fromText = stakes.aggregateStakesCredentials({
    ownBlackTypeText: "At 3: 2nd Cardinal S. [G3]",
    ownStakesWinner: false,
    ownStakesPlaced: false,
  });
  assert.equal(fromText.highestStakesGrade, "G3");
  assert.equal(fromText.stakesPlaced.g3, 1);
  assert.equal(fromText.stakesPlaced.total, 1);
  assert.equal(fromText.stakesWins.total, 0);
  assert.equal(fromText.stakesGradeRespectLabel, "Grade 3 Placed");
  assert.equal(fromText.ownStakesPlaced, true);
  assert.equal(fromText.ownStakesWinner, false);

  const fromStart = stakes.aggregateStakesCredentials({
    starts: [{ raceType: "Cardinal S.", raceName: "Cardinal S. [G3]", finishPosition: 2, raceDate: "2025-11-01", trackName: "Churchill Downs" }],
  });
  assert.equal(fromStart.highestStakesGrade, "G3");
  assert.equal(fromStart.stakesGradeRespectLabel, "Grade 3 Placed");
  assert.equal(fromStart.ownStakesPlaced, true);
});

test("stakes grade scale ranks G1 above G3 and Listed", () => {
  const g1 = stakes.aggregateStakesCredentials({ ownBlackTypeText: "Won the Breeders' Cup Distaff [G1]" });
  assert.equal(g1.highestStakesGrade, "G1");
  assert.equal(g1.stakesWins.g1, 1);
  assert.equal(g1.stakesGradeRespectLabel, "Grade 1 Winner");

  const listed = stakes.aggregateStakesCredentials({ ownBlackTypeText: "3rd Listed Honey Fox S." });
  assert.equal(listed.highestStakesGrade, "Listed");
  assert.equal(listed.stakesPlaced.listed, 1);
});

test("2027 stud fee wins, and 2026 is the fallback when 2027 is missing", () => {
  const rows = [
    { name: "Gun Runner", breed: "thoroughbred", seasonYear: 2026, feeCents: 25000000, feeCurrency: "USD", farm: "Three Chimneys", status: "published" },
    { name: "Gun Runner", breed: "thoroughbred", seasonYear: 2027, feeCents: 25000000, feeCurrency: "USD", farm: "Three Chimneys", status: "published" },
    { name: "Into Mischief", breed: "thoroughbred", seasonYear: 2026, feeCents: 25000000, feeCurrency: "USD", farm: "Spendthrift", status: "published" },
    { name: "Private Sire", breed: "thoroughbred", seasonYear: 2027, feeCents: 0, feeCurrency: "USD", farm: "Farm", status: "published" },
  ];
  const current = enrich.pickStudFee(rows, "Gun Runner");
  assert.equal(current.sireStudFeeYear, 2027);
  assert.equal(current.sireStudFeeCents, 25000000);
  assert.equal(current.sireStudFeeLabel, "$250,000");
  assert.equal(current.sireFarm, "Three Chimneys");

  const fallback = enrich.pickStudFee(rows, "Into Mischief");
  assert.equal(fallback.sireStudFeeYear, 2026);
  assert.equal(fallback.sireStudFeeCents, 25000000);

  const missing = enrich.pickStudFee(rows, "Unknown Sire");
  assert.equal(missing.sireStudFeeCents, null);
  assert.equal(missing.sireStudFeeYear, null);
  assert.equal(missing.sireStudFeeLabel, null);

  const zero = enrich.pickStudFee(rows, "Private Sire");
  assert.equal(zero.sireStudFeeCents, null);
});

test("missing factors are left out of the overall-score denominator", () => {
  const thin = score.buildClaimPickCard({
    horseName: "Thin Filly",
    sex: "filly",
    age: 4,
    claimingPrice: 20000,
    optionalClaiming: false,
    record: "11 sts: 3-5-3",
    earningsUsd: 100000,
    salePriceUsd: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    ownStakesWinner: false,
    ownStakesPlaced: false,
    damStakesWinner: null,
    damStakesPlaced: null,
    careerStarts: null,
    studFee: score.emptyStudFee(),
  });
  const siblings = thin.scoreBreakdown.factors.find((factor) => factor.key === "siblings");
  const fee = thin.scoreBreakdown.factors.find((factor) => factor.key === "stallionFee");
  const sales = thin.scoreBreakdown.factors.find((factor) => factor.key === "salesHistory");
  assert.equal(siblings.tier, "unavailable");
  assert.equal(siblings.displayValue, "Not on file");
  assert.equal(fee.tier, "unavailable");
  assert.equal(sales.tier, "unavailable");
  assert.equal(thin.scoreBreakdown.factorsTotalCount, 8);
  assert.equal(thin.factorsAvailableCount ?? thin.scoreBreakdown.factorsAvailableCount, thin.scoreBreakdown.factorsAvailableCount);
  assert.equal(thin.scoreBreakdown.factorsAvailableCount < 8, true);
  assert.equal(thin.scoreBreakdown.factorsAvailableCount >= 4, true);

  const available = thin.scoreBreakdown.factors.filter((factor) => factor.tier !== "unavailable");
  const earned = available.reduce((sum, factor) => sum + factor.score, 0);
  const possible = available.reduce((sum, factor) => sum + factor.maxWeight, 0);
  assert.equal(thin.overallScore, Math.round((earned / possible) * 100));

  const withFee = score.buildClaimPickCard({
    horseName: "Thin Filly",
    sex: "filly",
    age: 4,
    claimingPrice: 20000,
    optionalClaiming: false,
    record: "11 sts: 3-5-3",
    earningsUsd: 100000,
    salePriceUsd: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    ownStakesWinner: false,
    ownStakesPlaced: false,
    damStakesWinner: null,
    damStakesPlaced: null,
    careerStarts: null,
    studFee: { sireStudFeeCents: 8000000, sireStudFeeYear: 2027, sireStudFeeLabel: "$80,000", sireFarm: "Lane's End" },
  });
  assert.equal(withFee.scoreBreakdown.factorsAvailableCount, thin.scoreBreakdown.factorsAvailableCount + 1);
  assert.equal(withFee.sireStudFeeLabel, "$80,000");
});

test("overall score, grade, and valueTier stay aligned", () => {
  assert.equal(score.valueTierForOverallScore(85), 5);
  assert.equal(score.valueTierForOverallScore(84), 4);
  assert.equal(score.valueTierForOverallScore(70), 4);
  assert.equal(score.valueTierForOverallScore(55), 3);
  assert.equal(score.valueTierForOverallScore(40), 2);
  assert.equal(score.valueTierForOverallScore(39), 1);
  assert.equal(score.overallGradeFor(90), "elite");
  assert.equal(score.overallGradeFor(72), "strong");
  assert.equal(score.overallGradeFor(60), "solid");
  assert.equal(score.overallGradeFor(44), "fair");
  assert.equal(score.overallGradeFor(12), "caution");
});

test("commercial value stays null without earnings, age, sex, and a second signal", () => {
  const none = score.estimateCommercialValue({
    horseName: "No Data",
    sex: "filly",
    age: 4,
    claimingPrice: 20000,
    optionalClaiming: false,
    record: "11 sts: 3-5-3",
    earningsUsd: null,
    salePriceUsd: null,
    ownBlackType: true,
    ownBlackTypeText: "2nd Cardinal S. [G3]",
    ownStakesWinner: false,
    ownStakesPlaced: true,
    damStakesWinner: null,
    damStakesPlaced: null,
  }, stakes.aggregateStakesCredentials({ ownBlackTypeText: "2nd Cardinal S. [G3]" }), score.parseRaceRecord("11 sts: 3-5-3"));
  assert.equal(none, null);

  const thin = score.estimateCommercialValue({
    horseName: "Earnings Only",
    sex: "filly",
    age: 4,
    claimingPrice: 20000,
    optionalClaiming: false,
    record: "11 sts: 3-5-3",
    earningsUsd: 80000,
    salePriceUsd: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    ownStakesWinner: false,
    ownStakesPlaced: false,
    damStakesWinner: null,
    damStakesPlaced: null,
  }, stakes.aggregateStakesCredentials({ ownStakesWinner: false, ownStakesPlaced: false }), score.parseRaceRecord("11 sts: 3-5-3"));
  assert.equal(thin, null);

  const mare = score.buildClaimPickCard({
    horseName: "She's Lookin Lucky",
    sex: "mare",
    age: 5,
    claimingPrice: 20000,
    optionalClaiming: false,
    record: "28 sts: 3-9-5",
    earningsUsd: 244000,
    salePriceUsd: null,
    ownBlackType: true,
    ownBlackTypeText: "At 4: 2nd Cardinal S. [G3]",
    ownStakesWinner: false,
    ownStakesPlaced: true,
    damStakesWinner: null,
    damStakesPlaced: null,
    studFee: { sireStudFeeCents: 8000000, sireStudFeeYear: 2027, sireStudFeeLabel: "$80,000", sireFarm: "Lane's End" },
  });
  assert.ok(mare.commercialValueEstimate);
  assert.equal(mare.commercialValueEstimate.lowUsd < mare.commercialValueEstimate.midpointUsd, true);
  assert.equal(mare.commercialValueEstimate.highUsd > mare.commercialValueEstimate.midpointUsd, true);
  assert.equal(mare.commercialValueEstimate.basis.length >= 1, true);
  assert.match(mare.commercialValueEstimate.disclaimer, /Not an appraisal/);
  assert.equal(mare.stakesGradeRespectLabel, "Grade 3 Placed");
  assert.equal(mare.whatsGood.length <= 4, true);
  assert.equal(mare.whatsNotGood.length <= 4, true);
  assert.equal(mare.whatsGood.some((line) => /Grade 3/.test(line)), true);
});

test("buildClaimPick serializes black-type flags and the new card fields", () => {
  const entry = {
    horseKey: "lucky",
    horseName: "She's Lookin Lucky",
    sire: "Lookin At Lucky",
    dam: "Lucky Dam",
    damSire: "Dam Sire",
    sex: "mare",
    age: 5,
    trackName: "Churchill Downs",
    raceNumber: 6,
    raceDate: "2026-12-26",
    claimingPrice: 20000,
    claimingLabel: "CLAIM FOR $20,000",
    purse: 80000,
    raceConditions: "$20,000 Claiming",
    isOptionalClaiming: false,
    reEntered: false,
    reEnteredNote: null,
    notChecked: [],
    watchlistItem: null,
    ownBlackType: true,
    ownBlackTypeText: "At 4: 2nd Cardinal S. [G3]",
    ownStakesWinner: false,
    ownStakesPlaced: true,
    damStakesWinner: false,
    damStakesPlaced: true,
    damBlackTypeText: "Dam won a stakes",
    firstDamText: "Dam won a stakes",
    valueEntryId: null,
    scoutBriefId: null,
    status: null,
    reviewStatus: null,
    stayblzProfileUrl: null,
    formfavCode: "gallops",
    trainer: "Trainer",
    jockey: "Jockey",
    postTime: "1:00 PM",
    postTimeLocal: "1:00 PM",
    programNumber: "4",
    distance: "1M",
    surface: "Dirt",
    value: {
      record: "28 sts: 3-9-5",
      earningsUsd: 244000,
      earningsToTag: 12.2,
      saleToTag: null,
      salesHistory: { maxSalePriceUsd: null },
      ownBlackType: { confirmed: true, text: "At 4: 2nd Cardinal S. [G3]" },
      firstDam: { damBlackTypeConfirmed: true, damBlackTypeText: "Dam won a stakes" },
      race: { claimingPrice: 20000, optionalClaiming: false, purseAmount: 80000, conditions: "$20,000 Claiming" },
      sex: "mare",
      age: 5,
      isGelding: false,
      breedingFutureCategory: "breeding_future",
      standout: false,
      riskFlags: [],
      layoff: {},
    },
  };
  const pick = picks.buildClaimPick(entry, [], 1);
  assert.equal(pick.ownBlackType, true);
  assert.equal(pick.ownStakesWinner, false);
  assert.equal(pick.ownStakesPlaced, true);
  assert.equal(pick.damStakesWinner, false);
  assert.equal(pick.damStakesPlaced, true);
  assert.match(pick.ownBlackTypeText, /Cardinal/);
  assert.match(pick.damBlackTypeText, /Dam won a stakes/);
  assert.equal(pick.highestStakesGrade, "G3");
  assert.equal(pick.stakesGradeRespectLabel, "Grade 3 Placed");
  assert.equal(pick.siblingsAvailable, false);
  assert.equal(pick.siblingsNote, "Not on file");
  assert.equal(typeof pick.overallScore, "number");
  assert.equal(pick.overallScore >= 0 && pick.overallScore <= 100, true);
  assert.equal(pick.scoreBreakdown.factors.length, 8);
  assert.equal(pick.factorsTotalCount, 8);
  assert.equal(pick.valueTier, score.valueTierForOverallScore(pick.overallScore));
  assert.equal(pick.valueTierLabel, score.VALUE_TIER_FROM_SCORE[pick.valueTier]);
  assert.equal(Array.isArray(pick.whatsGood), true);
  assert.equal(Array.isArray(pick.whatsNotGood), true);
});
