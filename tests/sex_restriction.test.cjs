const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sexRestrictionOf, withSexRestriction, stampMeetingSexRestrictions } = require("../dist/lib/sexRestriction");

test("Equibase and PP codes normalize to the canonical labels", () => {
  assert.equal(sexRestrictionOf({ sex_restriction: "F&M" }), "Fillies & Mares");
  assert.equal(sexRestrictionOf({ sex_restriction: "F/M" }), "Fillies & Mares");
  assert.equal(sexRestrictionOf({ age_sex_restriction: "FM" }), "Fillies & Mares");
  assert.equal(sexRestrictionOf({ sexRestriction: "F" }), "Fillies");
  assert.equal(sexRestrictionOf({ sex_rest: "M" }), "Mares");
  assert.equal(sexRestrictionOf({ sex_restriction: "C&G" }), "Colts & Geldings");
  assert.equal(sexRestrictionOf({ sex_restriction: "C/G" }), "Colts & Geldings");
  assert.equal(sexRestrictionOf({ sex_restriction: "C" }), "Colts");
  assert.equal(sexRestrictionOf({ sex_restriction: "O" }), "Open");
  assert.equal(sexRestrictionOf({ restrictions: "OPEN" }), "Open");
});

test("conditions text normalizes Fillies, Mares, Colts, and Open", () => {
  assert.equal(sexRestrictionOf({ conditions: "Fillies and Mares" }), "Fillies & Mares");
  assert.equal(sexRestrictionOf({ conditions: "3yo+ F&M" }), "Fillies & Mares");
  assert.equal(sexRestrictionOf({ restrictions: "Fillies & Mares | 3 Year Olds And Up" }), "Fillies & Mares");
  assert.equal(sexRestrictionOf({ conditions: "Fillies only" }), "Fillies");
  assert.equal(sexRestrictionOf({ conditions: "2yo F" }), "Fillies");
  assert.equal(sexRestrictionOf({ race_conditions: "Mares only" }), "Mares");
  assert.equal(sexRestrictionOf({ conditions: "Colts and Geldings" }), "Colts & Geldings");
  assert.equal(sexRestrictionOf({ conditions: "Colts only" }), "Colts");
  assert.equal(sexRestrictionOf({ conditions: "Open | 3 Year Olds And Up" }), "Open");
  assert.equal(sexRestrictionOf({ conditions: "3 Year Olds And Up" }), "Open");
  assert.equal(sexRestrictionOf({ conditions: "NW2 L" }), "Open");
});

test("race names can name a restriction, and missing data stays null", () => {
  assert.equal(sexRestrictionOf({ name: "Davona Dale Fillies", raceClass: "STK" }), "Fillies");
  assert.equal(sexRestrictionOf({ raceName: "Kentucky Oaks" }), "Fillies");
  assert.equal(sexRestrictionOf({ name: "Maiden Claiming", raceClass: "MCL" }), null);
  assert.equal(sexRestrictionOf({ name: "Woodbine Opener", raceClass: "MDN" }), null);
  assert.equal(sexRestrictionOf({ conditions: "" }), null);
  assert.equal(sexRestrictionOf({}), null);
  assert.equal(sexRestrictionOf(null), null);
});

test("withSexRestriction keeps existing fields and stampMeetingSexRestrictions covers every race", () => {
  const race = withSexRestriction({ number: 1, name: "Allowance", conditions: "Fillies | 3 Year Olds", purse: 20000 });
  assert.equal(race.number, 1);
  assert.equal(race.purse, 20000);
  assert.equal(race.sexRestriction, "Fillies");
  const meetings = stampMeetingSexRestrictions([
    { slug: "parx", races: [{ name: "Claiming", conditions: "Open | 3 Year Olds And Up" }, { name: "Maiden", raceClass: "MDN" }] },
  ]);
  assert.equal(meetings[0].races[0].sexRestriction, "Open");
  assert.equal(meetings[0].races[1].sexRestriction, null);
});
