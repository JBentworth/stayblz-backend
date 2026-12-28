// Follicle / Deslorelin timing engine (src/lib/reproTiming.ts).
const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.NODE_ENV = "test";
const { recommendTiming, milestoneReminders, pregnancyDates, dominantFollicleMm } = require("../dist/lib/reproTiming");

test("dominant follicle is the largest measured ovary", () => {
  assert.equal(dominantFollicleMm({ leftFollicleMm: 28, rightFollicleMm: 36 }), 36);
  assert.equal(dominantFollicleMm({ follicleMm: 40, leftFollicleMm: 22 }), 40);
  assert.equal(dominantFollicleMm({}), null);
});

test("Deslorelin is recommended at 35 mm with edema grade 2-3", () => {
  const rec = recommendTiming({
    leftFollicleMm: 36,
    rightFollicleMm: 22,
    uterineEdemaGrade: 3,
    breedingMethod: "cooled_ai",
    inductionPreference: "deslorelin",
  });
  assert.equal(rec.deslorelin.administerNow, true);
  assert.deepEqual(rec.deslorelin.expectedOvulationHours, [36, 42]);
  assert.match(rec.breedingWindow.summary, /24–36 hours after Deslorelin/);
  assert.equal(rec.nextCheckHours, 24);
});

test("Deslorelin is not recommended when the follicle is still growing", () => {
  const rec = recommendTiming({
    follicleMm: 32,
    uterineEdemaGrade: 2,
    breedingMethod: "live_cover",
    inductionPreference: "deslorelin",
  });
  assert.equal(rec.deslorelin.administerNow, false);
  assert.match(rec.deslorelin.reason, /35 mm/);
});

test("live cover natural window opens at 35 mm", () => {
  const rec = recommendTiming({
    follicleMm: 38,
    uterineEdemaGrade: 2,
    breedingMethod: "live_cover",
    inductionPreference: "natural",
  });
  assert.equal(rec.naturalWindow.open, true);
  assert.equal(rec.naturalWindow.coverEveryHours, 48);
  assert.equal(rec.deslorelin.administerNow, false);
});

test("frozen AI uses a tight ovulation window and shorter recheck", () => {
  const rec = recommendTiming({
    follicleMm: 40,
    uterineEdemaGrade: 2,
    breedingMethod: "frozen_ai",
    inductionPreference: "deslorelin",
  });
  assert.equal(rec.deslorelin.administerNow, true);
  assert.deepEqual(rec.breedingWindow.hoursAroundOvulation, [-12, 6]);
  assert.equal(rec.nextCheckHours, 24);
  const waiting = recommendTiming({
    follicleMm: 37,
    uterineEdemaGrade: 1,
    breedingMethod: "frozen_ai",
    inductionPreference: "deslorelin",
  });
  assert.equal(waiting.nextCheckHours, 12);
});

test("ovulation milestones include flush, 14-day, and pregnancy milestones include 25/45/foal watch", () => {
  const ov = milestoneReminders("ovulation", new Date("2026-04-01T12:00:00Z"), "Daisy");
  assert.deepEqual(
    ov.map((row) => row.reminderType),
    ["mare_check", "flush_day", "preg_check_14"],
  );
  const preg = milestoneReminders("pregnancy", new Date("2026-04-15T12:00:00Z"), "Daisy");
  assert.deepEqual(
    preg.map((row) => row.reminderType),
    ["preg_check_25", "preg_check_45", "foal_watch"],
  );
  const dates = pregnancyDates("2026-04-01");
  assert.equal(dates.expectedFoalingDate, "2027-03-07");
  assert.equal(dates.foalWatchStartDate, "2027-02-15");
});
