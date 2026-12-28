const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { formatUsRaceDistance, rewriteMeterDistances } = require("../dist/lib/usRaceDistance");
const { raceOverviewFromFacts, spokenDistance, cleanBriefingText } = require("../dist/lib/stayblzAiRaceNotes");

test("US thoroughbred meter distances become furlongs or miles", () => {
  assert.equal(formatUsRaceDistance("1006m"), "5 furlongs");
  assert.equal(formatUsRaceDistance("1106m"), "5.5 furlongs");
  assert.equal(formatUsRaceDistance("1207m"), "6 furlongs");
  assert.equal(formatUsRaceDistance("1308m"), "6.5 furlongs");
  assert.equal(formatUsRaceDistance("1308 meters"), "6.5 furlongs");
  assert.equal(formatUsRaceDistance("1408m"), "7 furlongs");
  assert.equal(formatUsRaceDistance("1509m"), "7.5 furlongs");
  assert.equal(formatUsRaceDistance("1609m"), "1 mile");
  assert.equal(formatUsRaceDistance("1673m"), "1 mile 70 yards");
  assert.equal(formatUsRaceDistance("1710m"), "1 1/16 miles");
  assert.equal(formatUsRaceDistance("1811m"), "1 1/8 miles");
  assert.equal(formatUsRaceDistance("1911m"), "1 3/16 miles");
  assert.equal(formatUsRaceDistance("2012m"), "1 1/4 miles");
  assert.equal(formatUsRaceDistance("2213m"), "1 3/8 miles");
  assert.equal(formatUsRaceDistance("2414m"), "1 1/2 miles");
  assert.equal(formatUsRaceDistance("1315m"), "6.5 furlongs");
  assert.equal(formatUsRaceDistance("1250m"), "6 furlongs");
});

test("Quarter Horse sprints render in yards", () => {
  const qh = { breed: "quarter_horse" };
  assert.equal(formatUsRaceDistance("320m", qh), "350 yards");
  assert.equal(formatUsRaceDistance("366m", qh), "400 yards");
  assert.equal(formatUsRaceDistance("402m", qh), "440 yards");
  assert.equal(formatUsRaceDistance("320m"), "350 yards");
});

test("headline and overview copy rewrite meter distances", () => {
  assert.equal(rewriteMeterDistances("Parx Claiming 1308m preview"), "Parx Claiming 6.5 furlongs preview");
  assert.equal(cleanBriefingText("Parx Claiming 1308 meters preview"), "Parx Claiming 6.5 furlongs preview");
  assert.equal(spokenDistance("1308m"), "6.5 furlongs");
});

test("Race Overview uses US distance, formatted money, and local post time", () => {
  const overview = raceOverviewFromFacts(
    {
      source: "formfav",
      trackName: "Parx Racing",
      raceDate: "2026-12-21",
      raceNumber: 4,
      raceName: "Claiming",
      surface: "dirt",
      distance: "1308m",
      purse: 18000,
      conditions: "claim 5000",
      status: "pending",
      runners: [],
      morningLineOnFile: false,
      pastPerformancesOnFile: true,
      postTime: "2026-12-21T17:05:00Z",
      claimingPrice: 5000,
      raceType: "Claiming",
      trackCondition: null,
      timezone: "America/New_York",
      trackBias: null,
      breed: "thoroughbred",
      country: "US",
    },
    "Parx Racing",
    "2026-12-21",
    4,
  );
  assert.match(overview, /6\.5 furlongs/);
  assert.match(overview, /\$18,000/);
  assert.match(overview, /\$5,000/);
  assert.match(overview, /12:05 PM/);
  assert.match(overview, /EST/);
  assert.equal(/\b1308\s*m(?:eters)?\b/i.test(overview), false);
  assert.equal(/\bmeters\b/i.test(overview), false);
  assert.equal(/\b17:05\b/.test(overview), false);
  assert.equal(/Purse 18000/.test(overview), false);
  assert.equal(/1308m claiming at Parx/.test(overview), false);
});
