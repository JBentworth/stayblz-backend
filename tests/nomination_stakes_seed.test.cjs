// The stakes seed is the official-form list. It must load, and one track + race + year is one row.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const seed = require("../src/data/nominationStakesSeed.json");
const hub = require("../src/data/nominationHubTracks.json");
const { applyNominationSeed, nominationRaceKey, stakesSeedCounts } = require("../dist/lib/nominationStakesSeed");

const NEW_TRACKS = ["gillespie-county-fair", "grants-pass", "nd-horse-park", "pocatello-downs", "sandys-racing", "sunray-park", "thunder-plains"];

test("the stakes seed has one row per track, race name, and year", () => {
  const counts = stakesSeedCounts();
  assert.equal(counts.races, 372);
  assert.equal(counts.deadlines, 1820);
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
    assert.equal(on.races.length, 372);
    assert.equal(on.deadlines.length, 1820);
    const sample = on.races.find((row) => row.name === "Canterbury Park QH Derby");
    assert.ok(sample);
    assert.equal(sample.seed, true);
    assert.equal(on.tracks.get(sample.track_id).slug, "canterbury-park");
  } finally {
    if (previous === undefined) delete process.env.NOMINATION_STAKES_SEED;
    else process.env.NOMINATION_STAKES_SEED = previous;
  }
});
