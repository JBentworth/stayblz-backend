// The stakes seed is the official-form list. It must load, and one track + race + year is one row.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const seed = require("../src/data/nominationStakesSeed.json");
const hub = require("../src/data/nominationHubTracks.json");
const { applyNominationSeed, nominationRaceKey, stakesSeedCounts } = require("../dist/lib/nominationStakesSeed");

const NEW_TRACKS = ["gillespie-county-fair", "grants-pass", "nd-horse-park", "pocatello-downs", "sandys-racing", "sunray-park", "thunder-plains"];

test("the stakes seed has one row per track, race name, and year", () => {
  const counts = stakesSeedCounts();
  assert.equal(counts.races, 378);
  assert.equal(counts.deadlines, 1861);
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
    assert.equal(on.races.length, 378);
    assert.equal(on.deadlines.length, 1861);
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

test("the 2026-12-28 official stakes updates are in the seed", () => {
  const derby = seed.races.find((race) => race.track_slug === "sweetwater-downs" && race.name === "Wyoming Bred Derby (SWD)" && race.year === 2027);
  assert.ok(derby);
  assert.equal(derby.status, "published");
  assert.equal(derby.payee_key, "payee-95");
  assert.equal(derby.purse_added_cents, 7500000);
  assert.equal(derby.trials_text, "Trials: Friday, September 10, 2027");
  assert.equal(derby.finals_text, "Finals: Saturday, September 25, 2027");
  assert.equal(derby.deadlines.length, 8);
  assert.equal(derby.deadlines[0].due_on, "2027-01-15");
  assert.equal(derby.deadlines[0].amount_cents, 15000);

  const futurity = seed.races.find((race) => race.track_slug === "sweetwater-downs" && race.name === "Wyoming Bred Futurity (SWD)" && race.year === 2027);
  assert.ok(futurity);
  assert.equal(futurity.purse_added_cents, 10000000);
  assert.equal(futurity.distance, "350 yards");
  assert.equal(futurity.finals_text, "Finals: Saturday, October 2, 2027");

  const maturity = seed.races.find((race) => race.track_slug === "sweetwater-downs" && race.name === "Wyoming Bred Maturity (SWD)" && race.year === 2027);
  assert.ok(maturity);
  assert.equal(maturity.finals_text, "Finals: Sunday, September 26, 2027");
  assert.equal(maturity.age_min, 4);
  assert.equal(maturity.purse_added_cents, 5000000);

  const stallion = seed.races.find((race) => race.track_slug === "thunder-plains" && race.name === "2027 Wyoming Stallion Breeder's Stallion Nomination" && race.year === 2027);
  assert.ok(stallion);
  assert.equal(stallion.payee_key, "payee-95");
  assert.deepEqual(stallion.deadlines.map((row) => [row.due_on, row.amount_cents, row.condition]), [
    ["2027-01-15", 50000, "always"],
    ["2027-02-15", 100000, "late_only"],
  ]);

  const mardiGrasDerby = seed.races.find((race) => race.id === "9ef5ba01-28f0-2247-4550-e9a5bf650e58");
  assert.equal(mardiGrasDerby.trials_text, "Trials: March 4, 2027");
  assert.equal(mardiGrasDerby.finals_text, "Finals: March 26, 2027");
  const mardiGrasFuturity = seed.races.find((race) => race.id === "e9f5b9e2-e2ad-37e4-500c-c274802fe2f8");
  assert.equal(mardiGrasFuturity.trials_text, "Trials: March 6-7, 2027");
  assert.equal(mardiGrasFuturity.finals_text, "Finals: March 27, 2027");
  const mardiGrasOaks = seed.races.find((race) => race.id === "63874514-9626-ece2-c7cb-d9255b36c594");
  assert.equal(mardiGrasOaks.trials_text, "Trials: March 4, 2027");
  assert.equal(mardiGrasOaks.finals_text, "Finals: March 26, 2027");
  const openFuturity = seed.races.find((race) => race.id === "b751b5e9-6e1d-ac8a-b4f6-a6f03783eb97");
  assert.equal(openFuturity.trials_text, "Trials: March 5, 2027");
  assert.equal(openFuturity.finals_text, "Finals: March 27, 2027");

  const swdFuturity = seed.races.find((race) => race.id === "fec9bedf-d2b6-aefc-4dda-a647cb082a92");
  assert.equal(swdFuturity.form_url, "https://8dc97ed7-8da5-420e-90d7-ec27dd842b99.filesusr.com/ugd/845f2a_9c15f0c9ca9c43cd8529ee9e730a4935.pdf");
  const swdDerby = seed.races.find((race) => race.id === "4c6af68a-db6f-db50-b1f4-aba49c4ed4b1");
  assert.equal(swdDerby.form_url, "https://8dc97ed7-8da5-420e-90d7-ec27dd842b99.filesusr.com/ugd/845f2a_e3835099981f48e4996a812967f92b68.pdf");
});
