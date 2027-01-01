const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const stakes = require("../dist/lib/claimPickStakes");
const score = require("../dist/lib/claimPickScore");
const enrich = require("../dist/lib/claimPickEnrich");
const picks = require("../dist/lib/claimPicks");
const publicScore = require("../dist/lib/publicHorseStayblzScore");

function baseInput(overrides = {}) {
  return {
    horseName: "Test Horse",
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
    ...overrides,
  };
}

test("a stakes 3rd is placed, not a Black-Type Winner", () => {
  const placed = stakes.aggregateStakesCredentials({
    ownBlackTypeText: "3rd Hot Springs Stakes",
    ownStakesWinner: false,
    ownStakesPlaced: true,
  });
  assert.equal(placed.stakesWins.total, 0);
  assert.equal(placed.stakesPlaced.total, 1);
  assert.equal(placed.stakesGradeRespectLabel, "Black-Type Placed");
  const fromStart = stakes.aggregateStakesCredentials({
    starts: [{ raceName: "Hot Springs Stakes", raceType: "Stakes", finishPosition: 3, raceDate: "2026-01-18", trackName: "Oaklawn Park" }],
  });
  assert.equal(fromStart.stakesGradeRespectLabel, "Black-Type Placed");
  assert.equal(fromStart.ownStakesWinner, false);
  assert.equal(fromStart.ownStakesPlaced, true);
});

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

test("three sex tracks use the approved weights", () => {
  assert.equal(score.scoreTrackFor("filly"), "fillies_mares");
  assert.equal(score.scoreTrackFor("mare"), "fillies_mares");
  assert.equal(score.scoreTrackFor("colt"), "intact_males");
  assert.equal(score.scoreTrackFor("horse"), "intact_males");
  assert.equal(score.scoreTrackFor("ridgling"), "intact_males");
  assert.equal(score.scoreTrackFor("gelding"), "geldings");
  assert.equal(score.scoreTrackFor(null), "geldings");
  assert.equal(score.scoreTrackFor("not verified"), "geldings");

  const filly = score.buildClaimPickCard(baseInput({ sex: "filly" }));
  const male = score.buildClaimPickCard(baseInput({ sex: "colt" }));
  const gelding = score.buildClaimPickCard(baseInput({ sex: "gelding" }));
  assert.equal(filly.scoreTrack, "fillies_mares");
  assert.equal(male.scoreTrack, "intact_males");
  assert.equal(gelding.scoreTrack, "geldings");
  assert.equal(filly.scoreBreakdown.factors.find((factor) => factor.key === "earnings_per_start").weight, 22);
  assert.equal(male.scoreBreakdown.factors.find((factor) => factor.key === "earnings_per_start").weight, 26);
  assert.equal(gelding.scoreBreakdown.factors.find((factor) => factor.key === "earnings_per_start").weight, 30);
  assert.equal(filly.scoreBreakdown.factors.find((factor) => factor.key === "form_soundness").weight, 14);
  assert.equal(gelding.scoreBreakdown.factors.find((factor) => factor.key === "form_soundness").weight, 22);
  assert.equal(filly.scoreBreakdown.factors.reduce((sum, factor) => sum + factor.weight, 0), 100);
  assert.equal(male.scoreBreakdown.factors.reduce((sum, factor) => sum + factor.weight, 0), 100);
  assert.equal(gelding.scoreBreakdown.factors.reduce((sum, factor) => sum + factor.weight, 0), 100);
});

test("small-sample shrinkage pulls a one-start outlier toward 0.45", () => {
  const raw = 1;
  const one = score.shrinkTowardNeutral(raw, 1, 3);
  const many = score.shrinkTowardNeutral(raw, 12, 3);
  assert.equal(one, (1 * 1 + 3 * 0.45) / 4);
  assert.equal(many > one, true);
  assert.equal(one < 1, true);

  const thin = score.buildClaimPickCard(baseInput({
    record: "1 sts: 1-0-0",
    earningsUsd: 20000,
    claimingPrice: 20000,
    ownStakesWinner: false,
    ownStakesPlaced: false,
  }));
  const thick = score.buildClaimPickCard(baseInput({
    record: "12 sts: 6-3-2",
    earningsUsd: 240000,
    claimingPrice: 20000,
    ownStakesWinner: false,
    ownStakesPlaced: false,
  }));
  const thinEps = thin.scoreBreakdown.factors.find((factor) => factor.key === "earnings_per_start");
  const thickEps = thick.scoreBreakdown.factors.find((factor) => factor.key === "earnings_per_start");
  assert.equal(thinEps.available, true);
  assert.equal(thinEps.ratio < thickEps.ratio, true);
  assert.equal(thinEps.ratio, score.shrinkTowardNeutral(1, 1, 3));
});

test("missing factors stay in the denominator at the neutral 0.45 baseline", () => {
  const thin = score.buildClaimPickCard(baseInput({
    salePriceUsd: null,
    damStakesWinner: null,
    damStakesPlaced: null,
    studFee: score.emptyStudFee(),
  }));
  const sales = thin.scoreBreakdown.factors.find((factor) => factor.key === "sales_history");
  const fee = thin.scoreBreakdown.factors.find((factor) => factor.key === "sire_appeal");
  const family = thin.scoreBreakdown.factors.find((factor) => factor.key === "female_family");
  assert.equal(sales.available, false);
  assert.equal(fee.available, false);
  assert.equal(family.available, false);
  assert.equal(sales.ratio, 0.45);
  assert.equal(sales.note, "Not on file (neutral baseline)");
  assert.equal(thin.scoreBreakdown.factorsTotalCount, 7);
  assert.equal(thin.scoreBreakdown.factors.length, 7);
  assert.equal(thin.dataCoveragePct < 100, true);

  const weighted = thin.scoreBreakdown.factors.reduce((sum, factor) => sum + factor.weight * (factor.available ? factor.ratio : 0.45), 0);
  assert.equal(thin.stayblzScore, Math.round(weighted));
  assert.equal(thin.overallScore, thin.stayblzScore);

  const withFee = score.buildClaimPickCard(baseInput({
    studFee: { sireStudFeeCents: 8000000, sireStudFeeYear: 2027, sireStudFeeLabel: "$80,000", sireFarm: "Lane's End" },
  }));
  assert.equal(withFee.scoreBreakdown.factorsAvailableCount, thin.scoreBreakdown.factorsAvailableCount + 1);
  assert.equal(withFee.dataCoveragePct, thin.dataCoveragePct + 10);
  assert.equal(withFee.sireStudFeeLabel, "$80,000");
});

test("a thin-data horse like About to Set Sail cannot inflate to 85 or Elite", () => {
  const thin = score.buildClaimPickCard({
    horseName: "About to Set Sail",
    sex: "gelding",
    age: null,
    claimingPrice: 16000,
    optionalClaiming: false,
    record: "8 sts: 3-2-1",
    earningsUsd: 90000,
    salePriceUsd: null,
    ownBlackType: null,
    ownBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    damStakesWinner: null,
    damStakesPlaced: null,
    careerStarts: null,
    studFee: score.emptyStudFee(),
  });
  const available = thin.scoreBreakdown.factors.filter((factor) => factor.available);
  const earned = available.reduce((sum, factor) => sum + factor.weight * factor.ratio, 0);
  const possible = available.reduce((sum, factor) => sum + factor.weight, 0);
  const inflated = possible > 0 ? Math.round((earned / possible) * 100) : 0;
  assert.equal(thin.dataConfidence, "low");
  assert.equal(thin.dataCoveragePct < 55, true);
  assert.equal(thin.stayblzScore < 85, true);
  assert.equal(thin.valueTier <= 3, true);
  assert.notEqual(thin.valueTierLabel, "Elite");
  assert.notEqual(thin.overallGrade, "elite");
  assert.equal(inflated >= thin.stayblzScore, true);
});

test("low confidence caps valueTier at Solid even when the numeric score is 70+", () => {
  assert.equal(score.cappedValueTier(88, "low"), 3);
  assert.equal(score.cappedValueTier(72, "low"), 3);
  assert.equal(score.cappedValueTier(72, "medium"), 4);
  assert.equal(score.cappedValueTier(88, "high"), 5);
  assert.equal(score.dataConfidenceFor(80, true), "high");
  assert.equal(score.dataConfidenceFor(79, true), "medium");
  assert.equal(score.dataConfidenceFor(54, true), "low");
  assert.equal(score.dataConfidenceFor(90, false), "medium");
  assert.equal(score.dataConfidenceFor(60, false), "low");
});

test("unified 85/70/55/40 tiers and Stayblz Score phrases", () => {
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
  assert.equal(score.VALUE_TIER_FROM_SCORE[5], "Elite");
  assert.equal(score.VALUE_TIER_FROM_SCORE[4], "Strong");
  assert.equal(score.VALUE_TIER_FROM_SCORE[3], "Solid");
  assert.equal(score.VALUE_TIER_FROM_SCORE[2], "Playable");
  assert.equal(score.VALUE_TIER_FROM_SCORE[1], "Caution");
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

  const saleOnly = score.estimateCommercialValue({
    horseName: "Sale Comp",
    sex: "filly",
    age: 3,
    claimingPrice: 20000,
    optionalClaiming: false,
    record: null,
    earningsUsd: null,
    salePriceUsd: 45000,
    ownBlackType: false,
    ownBlackTypeText: null,
    ownStakesWinner: false,
    ownStakesPlaced: false,
    damStakesWinner: null,
    damStakesPlaced: null,
  }, stakes.aggregateStakesCredentials({ ownStakesWinner: false, ownStakesPlaced: false }), null);
  assert.ok(saleOnly);
  assert.match(saleOnly.basis.join(" "), /Prior sale/);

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

test("buildClaimPick serializes black-type flags and the Stayblz Score card fields", () => {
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
  assert.equal(typeof pick.stayblzScore, "number");
  assert.equal(pick.stayblzScore, pick.overallScore);
  assert.equal(pick.overallScore >= 0 && pick.overallScore <= 100, true);
  assert.equal(pick.scoreBreakdown.factors.length, 7);
  assert.equal(pick.factorsTotalCount, 7);
  assert.equal(pick.scoreTrack, "fillies_mares");
  assert.equal(["high", "medium", "low"].includes(pick.dataConfidence), true);
  assert.equal(pick.valueTierLabel, score.VALUE_TIER_FROM_SCORE[pick.valueTier]);
  assert.match(pick.valueTierPhrase, /^Stayblz Score \d+ · /);
  assert.equal(Array.isArray(pick.whatsGood), true);
  assert.equal(Array.isArray(pick.whatsNotGood), true);
});

test("career stakes starts fill missing own black type", () => {
  const entry = {
    ownBlackType: false,
    ownBlackTypeText: "",
    ownStakesWinner: false,
    ownStakesPlaced: false,
  };
  enrich.confirmOwnBlackTypeFromStarts(entry, [
    { raceName: "Allowance", raceType: "Allowance", finishPosition: 1, raceDate: "2026-02-01", trackName: "Oaklawn Park" },
    { raceName: "Hot Springs Stakes", raceType: "Stakes", finishPosition: 3, raceDate: "2026-01-18", trackName: "Oaklawn Park" },
  ]);
  assert.equal(entry.ownBlackType, true);
  assert.equal(entry.ownStakesWinner, false);
  assert.equal(entry.ownStakesPlaced, true);
  assert.match(entry.ownBlackTypeText, /Hot Springs Stakes/);
  assert.doesNotMatch(entry.ownBlackTypeText, /Allowance/);
});

test("public horse profile Stayblz Score payload uses stored facts only", () => {
  const payload = publicScore.stayblzScoreFromPublicFacts({
    horseName: "History Star",
    sex: "gelding",
    age: 5,
    starts: 4,
    wins: 1,
    places: 1,
    shows: 0,
    earningsUsd: 42000,
    history: {
      code: "gallops",
      name: "History Star",
      races: [
        { date: "2026-12-26", status: "entered", claimingPrice: 16000, finishPosition: null, raceNumber: 5, track: "Aqueduct", race: "Claiming", raceClass: "Claiming", raceType: "Claiming", speedFigure: null, rating: null },
        { date: "2026-11-20", status: "finished", claimingPrice: 16000, finishPosition: 1, raceNumber: 7, track: "Aqueduct", race: "Claiming", raceClass: "Claiming", raceType: "Claiming", speedFigure: 78, rating: 78 },
        { date: "2026-10-01", status: "finished", claimingPrice: 20000, finishPosition: 2, raceNumber: 1, track: "Aqueduct", race: "Claiming", raceClass: "Claiming", raceType: "Claiming", speedFigure: 74, rating: 74 },
      ],
      careerStats: { starts: 4, wins: 1, places: 1, shows: 0, earnings: 42000, source: "career_starts" },
      profile: { workouts: [{ date: "2026-12-10" }], sales: null, family: { dam: { blackType: [] }, siblings: [] }, sex: "gelding", age: 5, sire: "Sire" },
    },
  });
  assert.equal(typeof payload.stayblzScore, "number");
  assert.equal(payload.stayblzScore, payload.overallScore);
  assert.equal(payload.scoreBreakdown.factorsTotalCount, 7);
  assert.equal(payload.scoreTrack, "geldings");
  assert.match(payload.valueTierPhrase, /^Stayblz Score \d+ · /);
  const sales = payload.scoreBreakdown.factors.find((factor) => factor.key === "sales_history");
  assert.equal(sales.available, false);
  assert.equal(sales.note, "Not on file (neutral baseline)");
});
