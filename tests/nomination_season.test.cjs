const { test } = require("node:test");
const assert = require("node:assert/strict");
const seed = require("../src/data/nominationStakesSeed.json");
const { raceTiming, paymentBlock, trackSeasons, stakesNameKey } = require("../dist/lib/nominationSeason");

const TODAY = "2026-12-17";

function racesFor(slug) {
  return seed.races
    .filter((race) => race.track_slug === slug)
    .map((race) => ({ ...race, deadlines: race.deadlines }));
}

test("Wyoming Downs 2026 is a closed season and 2027 is a placeholder, not invented fees", () => {
  const board = trackSeasons(racesFor("wyoming-downs"), TODAY);
  assert.equal(board.defaultYear, 2027);
  const past = board.seasons.find((season) => season.year === 2026);
  const next = board.seasons.find((season) => season.year === 2027);
  assert.equal(past.stakes.length, 13);
  assert.equal(past.closed, true);
  assert.ok(past.stakes.every((stake) => stake.payable === false && stake.closedLabel === "Season closed"));
  assert.equal(past.stakes.filter((stake) => /307|Distance Challenge|Gary Waite|Governor|Carden|Ron Cook|Derby|Hartack|Galloway/.test(stake.name)).length, 13);
  assert.equal(next.stakes.length, 13);
  assert.ok(next.stakes.every((stake) => stake.placeholder && stake.notice === "2027 dates not announced yet" && stake.deadlines.length === 0 && stake.formUrl == null && stake.payable === false));
});

test("a track with an official 2027 form keeps that row and does not invent the missing names", () => {
  const board = trackSeasons(racesFor("los-alamitos"), TODAY);
  const next = board.seasons.find((season) => season.year === 2027);
  const official = next.stakes.find((stake) => stake.name === "Ed Burke Memorial Futurity (G1)");
  assert.ok(official);
  assert.equal(official.placeholder, false);
  assert.ok(official.formUrl.startsWith("https://"));
  const keys = new Set(next.stakes.map((stake) => stakesNameKey(stake.name)));
  assert.equal(keys.size, next.stakes.length);
});

test("payment is refused after the deadline or after the race has run", () => {
  const race = { name: "Derby", year: 2026, race_date_start: null, race_date_end: null };
  const deadlines = [{ due_on: "2026-06-01" }];
  assert.equal(paymentBlock(race, deadlines, "2026-06-01", TODAY).code, "deadline_passed");
  const ran = { ...race, race_date_end: "2026-08-15" };
  assert.equal(paymentBlock(ran, [{ due_on: "2027-06-01" }], "2027-06-01", TODAY).code, "race_ran");
  assert.match(paymentBlock(ran, [{ due_on: "2027-06-01" }], "2027-06-01", TODAY).message, /Aug 2026/);
  const open = raceTiming({ year: 2027 }, [{ due_on: "2027-03-01" }], TODAY);
  assert.equal(open.payable, true);
  assert.equal(open.closedLabel, "");
  assert.equal(raceTiming({ year: 2026, race_date_start: "2026-08-02" }, [{ due_on: "2026-06-01" }], TODAY).closedLabel, "Ran Aug 2026");
});

test("tracks whose every deadline is already past are the ones the shop's first page used to hide", () => {
  const hidden = [];
  const slugs = [...new Set(seed.races.map((race) => race.track_slug))];
  for (const slug of slugs) {
    const rows = racesFor(slug);
    const future = rows.some((race) => (race.deadlines || []).some((row) => String(row.due_on || "") >= TODAY));
    if (!future) hidden.push(slug);
  }
  for (const slug of ["wyoming-downs", "canterbury-park", "weber-downs", "gillespie-county-fair", "thunder-plains", "emerald-downs", "sandys-racing", "sunray-park", "zia-park", "arapahoe-park", "fair-grounds-race-course", "grants-pass", "nd-horse-park"]) {
    assert.ok(hidden.includes(slug), slug);
  }
});
