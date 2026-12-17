const { test } = require("node:test");
const assert = require("node:assert/strict");
const { dayBand, meetWindow } = require("../dist/lib/nominationMeets");

const today = "2026-12-17";

function meet(season, start, end) {
  return { season, start_date: start, end_date: end, source_url: "https://example.gov/dates", verified_at: "2026-12-17" };
}

test("day bands are early, mid, and late", () => {
  assert.equal(dayBand(1), "early");
  assert.equal(dayBand(10), "early");
  assert.equal(dayBand(11), "mid");
  assert.equal(dayBand(20), "mid");
  assert.equal(dayBand(21), "late");
  assert.equal(dayBand(31), "late");
});

test("a published 2027 meet stays confirmed", () => {
  const window = meetWindow([
    meet("2026", "2026-05-23", "2026-09-06"),
    meet("2027", "2027-04-15", "2027-07-11"),
  ], today);
  assert.equal(window.estimated, false);
  assert.equal(window.start_date, "2027-04-15");
  assert.equal(window.end_date, "2027-07-11");
});

test("the last one to three past seasons become an early, mid, or late 2027 estimate", () => {
  const window = meetWindow([
    meet("2023", "2023-01-02", "2023-02-02"),
    meet("2024", "2024-05-20", "2024-09-08"),
    meet("2025", "2025-05-23", "2025-09-04"),
    meet("2026", "2026-05-28", "2026-09-02"),
  ], today);
  assert.equal(window.estimated, true);
  assert.deepEqual(window.basis_years, [2024, 2025, 2026]);
  assert.equal(window.start_band, "late");
  assert.equal(window.start_month, 5);
  assert.equal(window.end_band, "early");
  assert.equal(window.end_month, 9);
});

test("no official meets leaves the window empty", () => {
  assert.equal(meetWindow([], today), null);
  assert.equal(meetWindow([meet("2027", "2027-13-01", "2027-08-01")], today), null);
});
