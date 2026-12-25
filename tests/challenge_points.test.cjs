const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { parseRules, configFromRow, roundMoney } = require("../dist/lib/challenge/config");
const { computeRacePoints, isEligibleForPoints } = require("../dist/lib/challenge/points");
const { poolFromInflows, awardForRank, splitAward, projectedPayoutForRank } = require("../dist/lib/challenge/payouts");
const { daysRemaining, quarterBounds } = require("../dist/lib/challenge/quarters");
const { divisionForHorse } = require("../dist/lib/challenge/divisions");

const rules = parseRules(null);
const config = configFromRow({
  max_stallion_slots: 50,
  purse_pool_split: 70,
  admin_reserve_split: 30,
  owner_payout_pct: 80,
  breeder_payout_pct: 10,
  stallion_payout_pct: 10,
  trainer_payout_pct: 0,
  jockey_payout_pct: 0,
  rules,
});

const paid = { status: "eligible", qtrSustainingPaid: true, sustainingPaidOn: "2027-01-01" };

test("point formula: base finish points times class multiplier plus capped field bonus", () => {
  const winAllowance = computeRacePoints(
    { finishPosition: 1, fieldSize: 10, raceClass: "Allowance", isDisqualified: false },
    rules,
    paid,
    "2027-01-09",
  );
  // 10 * 1.25 + min(5.0, 9 * 0.5) = 12.5 + 4.5 = 17.0
  assert.equal(winAllowance.basePoints, 10);
  assert.equal(winAllowance.classMultiplier, 1.25);
  assert.equal(winAllowance.fieldBonus, 4.5);
  assert.equal(winAllowance.pointsAwarded, 17);

  const fifthClaiming = computeRacePoints(
    { finishPosition: 5, fieldSize: 8, raceClass: "Claiming", isDisqualified: false },
    rules,
    paid,
    "2027-01-09",
  );
  // 1 * 1.0 + 3 * 0.5 = 2.5
  assert.equal(fifthClaiming.pointsAwarded, 2.5);

  const bigField = computeRacePoints(
    { finishPosition: 1, fieldSize: 14, raceClass: "Maiden", isDisqualified: false },
    rules,
    paid,
    "2027-01-09",
  );
  assert.equal(bigField.fieldBonus, 5);
  assert.equal(bigField.pointsAwarded, 15);

  const stakesPlace = computeRacePoints(
    { finishPosition: 2, fieldSize: 10, raceClass: "Stakes", isDisqualified: false },
    rules,
    paid,
    "2027-01-09",
  );
  // 7 * 1.5 + 4.0 = 14.5
  assert.equal(stakesPlace.pointsAwarded, 14.5);
});

test("eligibility guardrail stores 0 points when unpaid, ineligible, paid late, or disqualified", () => {
  const race = { finishPosition: 1, fieldSize: 10, raceClass: "Allowance", isDisqualified: false };
  assert.equal(isEligibleForPoints(paid, "2027-01-09"), true);

  const unpaid = computeRacePoints(race, rules, { ...paid, qtrSustainingPaid: false, sustainingPaidOn: null }, "2027-01-09");
  assert.equal(unpaid.rawPoints, 17);
  assert.equal(unpaid.pointsAwarded, 0);
  assert.equal(unpaid.reason, "sustaining_unpaid");

  const pending = computeRacePoints(race, rules, { ...paid, status: "pending_reg" }, "2027-01-09");
  assert.equal(pending.pointsAwarded, 0);

  const latePay = computeRacePoints(race, rules, { ...paid, sustainingPaidOn: "2027-01-10" }, "2027-01-09");
  assert.equal(latePay.pointsAwarded, 0);
  assert.equal(latePay.reason, "sustaining_paid_after_race");

  const dq = computeRacePoints({ ...race, isDisqualified: true }, rules, paid, "2027-01-09");
  assert.equal(dq.pointsAwarded, 0);
  assert.equal(dq.reason, "disqualified");
});

test("payout math uses the 70% pool, top-10 weights, and stakeholder splits from config", () => {
  const { bonusPool, adminReserve } = poolFromInflows(100000, config);
  assert.equal(bonusPool, 70000);
  assert.equal(adminReserve, 30000);

  const divisionPool = 17500; // 25% of 70,000
  const first = awardForRank(divisionPool, 1, rules.payoutWeights);
  assert.equal(first.weightPct, 35);
  assert.equal(first.totalAward, 6125);

  const tenth = awardForRank(divisionPool, 10, rules.payoutWeights);
  assert.equal(tenth.weightPct, 2.5);
  assert.equal(tenth.totalAward, 437.5);

  const shares = splitAward(6125, config);
  assert.equal(shares.ownerShare, 4900);
  assert.equal(shares.breederShare, 612.5);
  assert.equal(shares.stallionShare, 612.5);
  assert.equal(shares.trainerShare, 0);
  assert.equal(shares.jockeyShare, 0);
  assert.equal(roundMoney(shares.ownerShare + shares.breederShare + shares.stallionShare + shares.trainerShare + shares.jockeyShare), 6125);

  assert.equal(projectedPayoutForRank(70000, "2YO_CG", 1, config), 6125);
  assert.equal(projectedPayoutForRank(70000, "2YO_CG", 11, config), 0);
});

test("quarter helpers and divisions follow the racing year", () => {
  assert.deepEqual(quarterBounds("2027-Q1"), { start: "2027-01-01", end: "2027-03-31" });
  assert.equal(daysRemaining("2027-Q1", "2027-03-31"), 0);
  assert.equal(daysRemaining("2027-Q1", "2027-03-21"), 10);
  assert.equal(daysRemaining("2027-Q1", "2026-12-24"), 97);
  assert.equal(divisionForHorse({ foalYear: 2025, sex: "colt", quarterId: "2027-Q1" }), "2YO_CG");
  assert.equal(divisionForHorse({ foalYear: 2025, sex: "filly", quarterId: "2027-Q1" }), "2YO_F");
  assert.equal(divisionForHorse({ foalYear: 2024, sex: "filly", quarterId: "2027-Q1" }), "3YO_OPEN");
  assert.equal(divisionForHorse({ foalYear: 2022, sex: "gelding", quarterId: "2027-Q1" }), "OLDER_3PLUS");
});
