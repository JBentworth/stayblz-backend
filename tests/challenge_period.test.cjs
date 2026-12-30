const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { parseChallengePeriod, ytdPeriodId } = require("../dist/lib/challenge/period");
const { raceClassFromStayblz, looksDisqualified, matchNominatedHorse, trackCodeFor } = require("../dist/lib/challenge/stayblz");
const { resolveSyncSource } = require("../dist/lib/challenge/sync");

test("YTD period parsing accepts period=ytd and quarter=YYYY-YTD", () => {
  const fromPeriod = parseChallengePeriod({ period: "ytd" }, "2027-Q1");
  assert.equal(fromPeriod.kind, "ytd");
  assert.equal(fromPeriod.id, "2027-YTD");
  assert.deepEqual(fromPeriod.quarters, ["2027-Q1", "2027-Q2", "2027-Q3", "2027-Q4"]);

  const named = parseChallengePeriod({ quarter: "2026-YTD" }, "2027-Q1");
  assert.equal(named.id, ytdPeriodId(2026));
  assert.equal(named.year, 2026);

  const quarter = parseChallengePeriod({ quarter: "2027-Q2" }, "2027-Q1");
  assert.equal(quarter.kind, "quarter");
  assert.equal(quarter.id, "2027-Q2");
});

test("Stayblz race class, DQ, track code, and horse matching", () => {
  assert.equal(raceClassFromStayblz({ raceType: "maiden" }), "Maiden");
  assert.equal(raceClassFromStayblz({ raceType: "stakes", grade: 2 }), "Grade 2");
  assert.equal(raceClassFromStayblz({ raceClass: "Allowance Optional Claiming" }), "Allowance Optional Claiming");
  assert.equal(looksDisqualified("DQ for interference"), true);
  assert.equal(looksDisqualified("won driving"), false);
  assert.equal(trackCodeFor("la", "Los Alamitos"), "LA");
  assert.equal(resolveSyncSource(undefined), "merged");
  assert.equal(resolveSyncSource("stayblz"), "stayblz");
  assert.equal(resolveSyncSource("fixture"), "fixture");

  const nominated = [
    {
      horseId: "h1",
      horseName: "Corona Cartel 1",
      foalYear: 2025,
      sireName: "Corona Cartel",
      registrationNumber: "QH2020001",
      equibaseHorseId: "QH-HORSE-001",
      formfavKey: "gallops|corona cartel 1",
    },
  ];
  assert.equal(matchNominatedHorse(nominated, { horseId: "h1" }).horseId, "h1");
  assert.equal(matchNominatedHorse(nominated, { registrationNumber: "qh2020001" }).horseId, "h1");
  assert.equal(matchNominatedHorse(nominated, { equibaseHorseId: "QH-HORSE-001" }).horseId, "h1");
  assert.equal(matchNominatedHorse(nominated, { horseName: "Corona Cartel 1", sireName: "Corona Cartel", foalYear: 2025 }).horseId, "h1");
  assert.equal(matchNominatedHorse(nominated, { horseName: "Unknown" }), null);
});
