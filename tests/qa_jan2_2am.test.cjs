const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";

const { racingAgeOn, presentRunnerAgeSex, foalYearFromRunner } = require("../dist/lib/raceRunnerAge");
const { dueFields, dueLabelAgainstToday } = require("../dist/lib/dueStatus");
const { historyTrackName, peakFigureFromAbout } = require("../dist/lib/historyTrack");
const { pickLifetimeRecord } = require("../dist/lib/lifetimeRecord");
const { evidenceRecordConfidence } = require("../dist/lib/evidenceConfidence");
const { filterUsTracks, filterUsDays, adminRacingCountry } = require("../dist/lib/adminRacingCountry");
const { ppFilesState, PP_FILES_EMPTY } = require("../dist/lib/ppFiles");
const { presentRaceCardAges } = require("../dist/lib/raceRunnerAge");

test("SB-130 racing age uses foaling year against the race date and keeps source sex", () => {
  assert.equal(racingAgeOn(2023, "2027-01-02"), 4);
  assert.equal(foalYearFromRunner({ age: 3, foalYear: 2023 }, "2026-06-01"), 2023);
  const runner = presentRunnerAgeSex({ name: "Belmont Filly", age: 3, sex: "Filly" }, "2027-01-02", 2023);
  assert.equal(runner.age, 4);
  assert.equal(runner.sex, "Filly");
  const card = presentRaceCardAges(
    { form: { date: "2027-01-02", runners: [{ name: "Nine", age: 3, sex: "F" }] } },
    "2027-01-02",
    new Map([["nine", 2023]]),
  );
  assert.equal(card.form.runners[0].age, 4);
  assert.equal(card.form.runners[0].sex, "F");
});

test("SB-130 PP preview returns a clear empty-state flag", () => {
  assert.equal(PP_FILES_EMPTY.empty, true);
  assert.equal(PP_FILES_EMPTY.connected, false);
  assert.match(PP_FILES_EMPTY.message, /not available/i);
  const withForm = ppFilesState([{ form: "1-2-3" }]);
  assert.equal(withForm.available, true);
  assert.equal(withForm.empty, false);
});

test("SB-131 maps a history slug and fills peak figure from About", () => {
  assert.equal(historyTrackName("los-alamitos"), "Los Alamitos");
  assert.equal(historyTrackName(null, "los-alamitos"), "Los Alamitos");
  assert.equal(peakFigureFromAbout("Fedra posted a peak figure of 88 in 2025."), 88);
});

test("SB-131 one lifetime record prefers the fullest start count", () => {
  const picked = pickLifetimeRecord([
    { starts: 1, wins: 0, places: 0, shows: 0, earnings: 0, source: "summary" },
    { starts: 18, wins: 4, places: 3, shows: 2, earnings: 33204, source: "profile" },
    { starts: 19, wins: 4, places: 3, shows: 2, earnings: 33542, source: "history" },
  ]);
  assert.equal(picked.starts, 19);
  assert.equal(picked.earnings, 33542);
});

test("SB-134 registry evidence confidence is not stuck at 0 when the filing is complete", () => {
  assert.equal(evidenceRecordConfidence({ match_confidence: 0, registry: "AQHA", registration_number: "123", owner_name_on_record: "Fedra Owner" }), 0.7);
  assert.equal(evidenceRecordConfidence({ match_confidence: 0.95 }), 0.95);
  assert.equal(evidenceRecordConfidence({ match_confidence: 0 }), 0);
});

test("SB-134 publish racing defaults to US tracks", () => {
  assert.equal(adminRacingCountry(undefined), "us");
  assert.equal(adminRacingCountry("all"), "all");
  const tracks = filterUsTracks(
    [
      { name: "Belmont Park", country: "US" },
      { name: "Ascot", country: "GB" },
      { name: "Curragh", country: "IE" },
    ],
    "us",
  );
  assert.deepEqual(tracks.map((row) => row.name), ["Belmont Park"]);
  const days = filterUsDays(
    [
      { id: "1", track: { name: "Santa Anita", country: "US" } },
      { id: "2", track: { name: "York", country: "GB" } },
    ],
    "us",
  );
  assert.equal(days.length, 1);
});

test("Nominations due status is computed against today", () => {
  const passed = dueFields("sustaining", "2026-12-03", "2027-01-02");
  assert.equal(passed.dueStatus, "passed");
  assert.equal(passed.passed, true);
  assert.equal(passed.daysUntil, -30);
  assert.equal(passed.dueLabel, "sustaining date has passed");
  assert.equal(dueLabelAgainstToday("Sustaining", "2027-02-01", "2027-01-02"), "Sustaining due in 30 days");
  const open = dueFields("Sustaining", "2027-02-01", "2027-01-02");
  assert.equal(open.dueStatus, "open");
  assert.equal(open.daysUntil, 30);
});
