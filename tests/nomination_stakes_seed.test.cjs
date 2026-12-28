// The stakes seed is the official-form list. It must load, and one track + race + year is one row.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const seed = require("../src/data/nominationStakesSeed.json");
const hub = require("../src/data/nominationHubTracks.json");
const { applyNominationSeed, nominationRaceKey, stakesSeedCounts } = require("../dist/lib/nominationStakesSeed");

const NEW_TRACKS = ["gillespie-county-fair", "grants-pass", "nd-horse-park", "pocatello-downs", "sandys-racing", "sunray-park", "thunder-plains"];

test("the stakes seed has one row per track, race name, and year", () => {
  const counts = stakesSeedCounts();
  assert.equal(counts.races, 374);
  assert.equal(counts.deadlines, 1835);
  assert.equal(counts.payees, 113);
  assert.deepEqual(counts.duplicates, []);
  const keys = new Set();
  for (const race of seed.races) {
    const key = nominationRaceKey(race.track_slug, race.name, race.year);
    assert.equal(keys.has(key), false, key);
    keys.add(key);
    assert.equal(JSON.stringify(race).includes("TBD"), false);
    assert.equal(JSON.stringify(race).toLowerCase().includes('"odds"'), false);
    for (const deadline of race.deadlines) {
      assert.notEqual(deadline.amount_cents, 0);
      assert.ok(deadline.source_url.startsWith("https://") || deadline.source_url === "");
    }
  }
  for (const id of NEW_TRACKS) {
    const track = hub.find((row) => row.id === id);
    assert.ok(track, id);
    assert.equal(track.photo, null);
    assert.equal(track.contacts.length, 0);
  }
});

test("the seed is added to a catalog only when the test switch is on", () => {
  const empty = () => ({
    races: [],
    deadlines: [],
    deadlinesByRace: new Map(),
    tracks: new Map(),
    regions: new Map([["texas", { id: "region-texas", slug: "texas", name: "Texas", sort: 3 }]]),
    regionIds: new Map(),
    payees: new Map(),
  });
  const off = empty();
  applyNominationSeed(off);
  assert.equal(off.races.length, 0);
  const previous = process.env.NOMINATION_STAKES_SEED;
  process.env.NOMINATION_STAKES_SEED = "on";
  try {
    const on = empty();
    applyNominationSeed(on);
    assert.equal(on.races.length, 374);
    assert.equal(on.deadlines.length, 1835);
    const sample = on.races.find((row) => row.name === "Canterbury Park QH Derby");
    assert.ok(sample);
    assert.equal(sample.seed, true);
    assert.equal(on.tracks.get(sample.track_id).slug, "canterbury-park");
  } finally {
    if (previous === undefined) delete process.env.NOMINATION_STAKES_SEED;
    else process.env.NOMINATION_STAKES_SEED = previous;
  }
});

test("the 2026-12-21 official stakes updates are in the seed and the unconfirmed Evangeline deadline is not", () => {
  const edBurke = seed.races.find((race) => race.track_slug === "los-alamitos" && race.name === "2028 Ed Burke Memorial Futurity" && race.year === 2028);
  assert.ok(edBurke);
  assert.equal(edBurke.grade, "G1");
  assert.equal(edBurke.form_url, "https://pcqhra.com/pcqhra/wp-content/uploads/2026/12/2028-Nom-Form-EBF.pdf");
  assert.equal(edBurke.deadlines[0].due_on, "2027-01-15");
  assert.equal(edBurke.deadlines[0].amount_cents, 10000);

  const idaho = seed.races.find((race) => race.track_slug === "pocatello-downs" && race.name === "2027 Idaho Cup Program Nomination" && race.year === 2027);
  assert.ok(idaho);
  assert.equal(idaho.form_url, "https://iqhracing.com/wp-content/uploads/2027_Idaho_Cup_SERIES.pdf");
  assert.deepEqual(idaho.deadlines.map((row) => [row.due_on, row.amount_cents, row.label]), [
    ["2027-03-01", 20000, "2026 foals $200"],
    ["2027-03-01", 40000, "2025 foals $400"],
    ["2027-03-01", 100000, "2024 foals $1,000"],
    ["2027-03-01", 250000, "2023 & older $2,500"],
  ]);

  const altoona = seed.races.find((race) => race.id === "d2a820d7-b862-3995-f824-cf4a0058c371");
  assert.equal(altoona.trials_text, "Friday, September 10, 2027");
  assert.equal(altoona.finals_text, "Friday, October 1, 2027");
  const valley = seed.races.find((race) => race.id === "7eba1f49-3eab-d411-a52f-2f8b8d4d6cd0");
  assert.equal(valley.trials_text, "Sunday, September 12, 2027");
  assert.equal(valley.finals_text, "Friday, October 1, 2027");

  const evangeline = seed.races.find((race) => race.id === "336841c0-408d-d82a-ee9d-4fbce794aa40");
  const deadline3 = evangeline.deadlines.find((row) => row.seq === 3);
  assert.equal(deadline3.label, "");
  assert.equal(deadline3.amount_cents, null);
  assert.equal(deadline3.due_on, "2027-12-15");
});
