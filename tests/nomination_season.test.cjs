process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const seed = require("../src/data/nominationStakesSeed.json");
const { raceTiming, paymentBlock, trackSeasons, stakesNameKey } = require("../dist/lib/nominationSeason");
const { applyNominationSeed } = require("../dist/lib/nominationStakesSeed");
const { hubTrackDetail } = require("../dist/lib/nominationHub");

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
  assert.ok(past.stakes.every((stake) => stake.payable === false && (stake.closedLabel === "Season closed" || /^Ran /.test(stake.closedLabel))));
  assert.equal(past.stakes.some((stake) => stake.name === "Gary Waite Maiden Stakes" && stake.ranOn === "2026-07-18" && stake.closedLabel === "Ran Jul 2026"), true);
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

test("the track page lists every Wyoming Downs stake in both seasons, and three other tracks keep the same rules", () => {
  process.env.NOMINATION_STAKES_SEED = "on";
  const catalog = applyNominationSeed({
    races: [],
    deadlines: [],
    deadlinesByRace: new Map(),
    tracks: new Map(),
    regions: new Map(),
    regionIds: new Map(),
    payees: new Map(),
  });
  const wyd = hubTrackDetail("wyoming-downs", catalog, [], TODAY);
  assert.equal(wyd.defaultSeason, 2027);
  const past = wyd.seasons.find((season) => season.year === 2026);
  const next = wyd.seasons.find((season) => season.year === 2027);
  assert.equal(past.stakes.length, 13);
  assert.equal(next.stakes.length, 13);
  assert.ok(past.stakes.every((stake) => stake.payable === false && stake.closedLabel));
  assert.ok(next.stakes.every((stake) => stake.placeholder && stake.notice === "2027 dates not announced yet" && stake.deadlines.length === 0));
  for (const id of ["ruidoso-downs", "los-alamitos", "pocatello-downs"]) {
    const track = hubTrackDetail(id, catalog, [], TODAY);
    assert.ok(track && track.seasons.some((season) => season.year === track.defaultSeason), id);
    for (const stake of track.seasons.flatMap((season) => season.stakes)) {
      if (stake.placeholder) {
        assert.equal(stake.deadlines.length, 0, `${id} ${stake.name}`);
        assert.equal(stake.formUrl, null);
        assert.match(stake.notice, /dates not announced yet/);
        assert.equal(stake.payable, false);
      } else if (!stake.payable) {
        assert.ok(stake.closedLabel, `${id} ${stake.name}`);
      } else {
        assert.equal(stake.closedLabel, "");
      }
    }
  }
});

test("Louisiana Downs 2027 Mardi Gras Futurity stays in 2027 after its nomination deadlines close", () => {
  const today = "2026-12-28";
  const futurity = seed.races.find((race) => race.id === "e9f5b9e2-e2ad-37e4-500c-c274802fe2f8");
  assert.ok(futurity);
  const timing = raceTiming({ ...futurity, deadlines: futurity.deadlines }, futurity.deadlines, today);
  assert.equal(timing.seasonYear, 2027);
  assert.equal(timing.nominationsClosed, true);
  assert.equal(timing.payable, false);
  assert.equal(timing.closedLabel, "Nominations closed");

  process.env.NOMINATION_STAKES_SEED = "on";
  const catalog = applyNominationSeed({
    races: [],
    deadlines: [],
    deadlinesByRace: new Map(),
    tracks: new Map(),
    regions: new Map(),
    regionIds: new Map(),
    payees: new Map(),
  });
  const track = hubTrackDetail("louisiana-downs", catalog, [], today);
  assert.equal(track.defaultSeason, 2027);
  const next = track.seasons.find((season) => season.year === 2027);
  const past = track.seasons.find((season) => season.year === 2026);
  assert.ok(next);
  assert.ok(past);
  const card = next.stakes.find((stake) => stake.name === "Mardi Gras Futurity");
  assert.ok(card, JSON.stringify(next.stakes.map((stake) => stake.name)));
  assert.equal(card.placeholder, false);
  assert.equal(card.sourceRaceId, "e9f5b9e2-e2ad-37e4-500c-c274802fe2f8");
  assert.equal(card.notice, "");
  assert.equal(card.closedLabel, "Nominations closed");
  assert.equal(card.payable, false);
  assert.equal(card.trialsText, "Trials: March 6-7, 2027");
  assert.equal(card.finalsText, "Finals: March 27, 2027");
  assert.equal(card.estimate, null);
  assert.equal(next.stakes.some((stake) => stake.name === "Mardi Gras Futurity" && stake.placeholder), false);

  for (const [name, id, trials, finals] of [
    ["Mardi Gras Derby", "9ef5ba01-28f0-2247-4550-e9a5bf650e58", "Trials: March 4, 2027", "Finals: March 26, 2027"],
    ["Mardi Gras Oaks", "63874514-9626-ece2-c7cb-d9255b36c594", "Trials: March 4, 2027", "Finals: March 26, 2027"],
    ["Louisiana Downs Open Futurity (G3)", "b751b5e9-6e1d-ac8a-b4f6-a6f03783eb97", "Trials: March 5, 2027", "Finals: March 27, 2027"],
  ]) {
    const stake = next.stakes.find((row) => row.name === name);
    assert.ok(stake, name);
    assert.equal(stake.placeholder, false, name);
    assert.equal(stake.sourceRaceId, id, name);
    assert.equal(stake.trialsText, trials, name);
    assert.equal(stake.finalsText, finals, name);
    assert.equal(stake.payable, true, name);
  }

  const prior = past.stakes.find((stake) => stake.name === "Mardi Gras Futurity");
  assert.ok(prior);
  assert.equal(prior.placeholder, false);
  assert.equal(prior.sourceRaceId, "5e2a990a-4ff3-21ca-21ac-607ef1654f78");
  assert.equal(track.seasons.some((season) => season.year === 2025), false);

  const wyoming = hubTrackDetail("wyoming-downs", catalog, [], today);
  const wyomingNext = wyoming.seasons.find((season) => season.year === wyoming.defaultSeason);
  assert.equal(wyoming.defaultSeason, 2027);
  assert.ok(wyomingNext.stakes.every((stake) => stake.placeholder && stake.notice === "2027 dates not announced yet" && stake.trialsText == null && stake.finalsText == null));
});

test("tracks whose every deadline is already past are the ones the shop's first page used to hide", () => {
  const hidden = [];
  const slugs = [...new Set(seed.races.map((race) => race.track_slug))];
  for (const slug of slugs) {
    const rows = racesFor(slug);
    const future = rows.some((race) => (race.deadlines || []).some((row) => String(row.due_on || "") >= TODAY));
    if (!future) hidden.push(slug);
  }
  for (const slug of ["wyoming-downs", "canterbury-park", "weber-downs", "gillespie-county-fair", "emerald-downs", "sandys-racing", "sunray-park", "zia-park", "arapahoe-park", "fair-grounds-race-course", "grants-pass", "nd-horse-park"]) {
    assert.ok(hidden.includes(slug), slug);
  }
  assert.equal(hidden.includes("thunder-plains"), false);
});
