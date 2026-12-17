const { test } = require("node:test");
const assert = require("node:assert/strict");
const { applyProgram, horseEligibilityLine, horsePaymentLine, programUrlFor } = require("../dist/lib/nominationProgram");

const track = { slug: "turf-paradise-azqra", name: "Turf Paradise AZQRA" };
const horse = {
  id: "horse",
  name: "Test Horse",
  breed: "quarter_horse",
  sex: "filly",
  foaledYear: 2024,
  sire: "",
  dam: "",
  stateBred: "AZ",
  stateConflict: false,
  inFoalTo: null,
  coverDate: null,
  inFoalConflict: false,
  coverConflict: false,
};

test("the AZQRA schedule fills a blank time-of-entry stake and leaves a stored distance", () => {
  const filled = applyProgram(track, { name: "Wayne Brasher Memorial", year: 2026, distance: "", eligibility_breed: null });
  assert.equal(filled.programUrl.includes("azqra.com"), true);
  assert.equal(filled.race.race_date_start, "2026-11-28");
  assert.equal(filled.race.distance, "300 yards");
  assert.equal(filled.race.eligibility_breed, "quarter_horse");
  assert.equal(filled.race.age_min, 3);
  const kept = applyProgram(track, { name: "Wayne Brasher Memorial", year: 2026, distance: "250 yards" });
  assert.equal(kept.race.distance, "250 yards");
  assert.equal(kept.race.race_date_start, "2026-11-28");
});

test("a race the schedule does not name keeps the program link and no invented date", () => {
  const row = applyProgram(track, { name: "AQRA Futurity", year: 2027, distance: "" });
  assert.equal(row.programUrl.includes("azqra.com"), true);
  assert.equal(row.race.race_date_start, undefined);
  assert.equal(row.race.distance, "");
  assert.equal(programUrlFor({ slug: "los-alamitos", name: "Los Alamitos" }), null);
});

test("a selected horse is eligible, not eligible, or still to be checked", () => {
  const open = { year: 2027, eligibilityBreed: "quarter_horse", eligibilitySexes: ["filly", "mare"], ageMin: 3, ageMax: null, stateBred: null, foalYearMin: null, foalYearMax: null, requiredSire: "", requiresSireNomination: false, nominatesUnborn: false, name: "Spring Fling" };
  assert.equal(horseEligibilityLine(horse, open), "Eligible");
  assert.equal(horseEligibilityLine({ ...horse, sex: "colt" }, open), "Not eligible: not a filly or mare");
  assert.equal(horseEligibilityLine({ ...horse, foaledYear: 2020 }, { ...open, ageMin: 3, ageMax: 3 }), "Not eligible: age 7, race is for 3-year-olds");
  assert.equal(horseEligibilityLine(horse, { ...open, stateBred: "AZ" }), "Eligible");
  assert.equal(horseEligibilityLine({ ...horse, stateBred: "TX" }, { ...open, stateBred: "AZ" }), "Not eligible: not AZ-bred");
  assert.equal(horseEligibilityLine({ ...horse, sex: "" }, open), "Check eligibility");
  assert.equal(horseEligibilityLine(horse, { ...open, eligibilityBreed: null }), "Check eligibility");
});

test("the payment line names what is paid and the next due date", () => {
  const rows = [
    { id: "nom", label: "Nomination", dueOn: "2026-10-01" },
    { id: "sus", label: "Sustaining", dueOn: "2027-01-15" },
  ];
  assert.equal(horsePaymentLine(rows, new Set()), "Nothing paid yet. Next: Nomination due Oct 1, 2026");
  assert.equal(horsePaymentLine(rows, new Set(["nom"])), "Paid: Nomination. Next: Sustaining due Jan 15, 2027");
  assert.equal(horsePaymentLine(rows, new Set(["nom", "sus"])), "Paid: Nomination, Sustaining");
  assert.equal(horsePaymentLine([], new Set()), "Nothing paid yet");
});
