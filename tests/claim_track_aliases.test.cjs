const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");
const tracks = require("../dist/lib/trackNames");
const hrn = require("../dist/lib/hrnRaceMoney");
const { utahToday } = require("../dist/lib/appTime");

const jay = "d4444444-4444-4444-8444-444444444444";
let database;
let db;
let today;
let soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = utahToday();
  soon = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-alias@example.test"]);
});

after(async () => {
  game.clearClaimBoardCache();
  if (database) await database.close();
});

beforeEach(async () => {
  game.clearClaimBoardCache();
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from entries_ahead_cards");
  await db.query("delete from racing_runners");
  await db.query("delete from racing_races");
  await db.query("delete from racing_days");
  await db.query("delete from racing_horses");
  await db.query("delete from racing_people");
  await db.query("delete from racing_tracks");
});

test("track aliases share one display name and one key", () => {
  const pairs = [
    ["Parx", "Parx Racing", "Parx Racing"],
    ["PRX", "Philadelphia Park", "Parx Racing"],
    ["Tampa Bay", "Tampa Bay Downs", "Tampa Bay Downs"],
    ["TAM", "Tampa Bay Downs", "Tampa Bay Downs"],
    ["Gulfstream", "Gulfstream Park", "Gulfstream Park"],
    ["GP", "Gulfstream Park", "Gulfstream Park"],
    ["Santa Anita", "Santa Anita Park", "Santa Anita Park"],
    ["SA", "Santa Anita Park", "Santa Anita Park"],
    ["Oaklawn", "Oaklawn Park", "Oaklawn Park"],
    ["Mahoning Valley", "Mahoning Valley Race Course", "Mahoning Valley"],
    ["Hollywood Gaming at Mahoning Valley Race Course", "MVR", "Mahoning Valley"],
    ["Turfway", "Turfway Park", "Turfway Park"],
    ["Laurel", "Laurel Park", "Laurel Park"],
    ["Penn National", "Hollywood Casino at Penn National", "Penn National"],
    ["Charles Town", "Hollywood Casino at Charles Town Races", "Charles Town"],
    ["Delta", "Delta Downs", "Delta Downs"],
    ["Sam Houston", "Sam Houston Race Park", "Sam Houston Race Park"],
    ["Sam Houston Park", "Sam Houston", "Sam Houston Race Park"],
    ["Fair Grounds", "Fair Grounds Race Course", "Fair Grounds"],
    ["Sunland", "Sunland Park", "Sunland Park"],
    ["Turf Paradise", "TUP", "Turf Paradise"],
    ["Aqueduct", "Belmont at the Big A", "Aqueduct"],
    ["Belmont", "Belmont Park", "Belmont Park"],
  ];
  for (const [left, right, display] of pairs) {
    const a = tracks.canonicalTrack(left);
    const b = tracks.canonicalTrack(right);
    assert.equal(a.key, b.key, `${left} vs ${right}`);
    assert.equal(a.name, display, left);
    assert.equal(b.name, display, right);
  }
  assert.notEqual(tracks.canonicalTrack("Aqueduct").key, tracks.canonicalTrack("Belmont Park").key);
  assert.notEqual(tracks.canonicalTrack("Parx Racing").key, tracks.canonicalTrack("Gulfstream Park").key);
  assert.equal(hrn.hrnSlug("Belmont at the Big A"), "belmont-park");
  assert.equal(hrn.hrnSlug("Parx"), "parx-racing");
  assert.equal(tracks.canonicalTrack("  Parx Racing  ").name, "Parx Racing");
  assert.equal(tracks.canonicalTrack(""), null);
});

test("alias rows merge in memory and keep the richest fields", () => {
  const date = game.addDays(utahToday(), 3);
  const merged = game.dedupeClaimEntries([
    {
      horseKey: "raw-parx",
      horseName: "Alyvia's Lil Girl",
      raceDate: date,
      trackName: "Parx",
      trackSlug: "parx",
      raceNumber: 3,
      sire: null,
      dam: null,
      damSire: null,
      jockey: "Jose Lezcano",
      trainer: null,
      owner: null,
      claimingPrice: 10000,
      purse: null,
      morningLine: "5/2",
      postPosition: null,
      raceType: "claiming",
      ownBlackType: false,
      ownBlackTypeText: null,
      isClaiming: true,
      source: "formfav",
    },
    {
      horseKey: "raw-ahead",
      horseName: "Alyvia's Lil Girl",
      raceDate: date,
      trackName: "Parx Racing",
      trackSlug: "parx-racing",
      raceNumber: null,
      sire: "Lil Sire",
      dam: "Lil Dam",
      damSire: "Lil Dam Sire",
      jockey: null,
      trainer: null,
      owner: "Lil Owner",
      claimingPrice: null,
      purse: 25000,
      morningLine: null,
      postPosition: 4,
      raceType: "Maiden Claiming",
      ownBlackType: true,
      ownBlackTypeText: "Listed stakes placed",
      isClaiming: true,
      source: "entries_ahead",
    },
    {
      horseKey: "other-race",
      horseName: "Alyvia's Lil Girl",
      raceDate: date,
      trackName: "PRX",
      trackSlug: "PRX",
      raceNumber: 8,
      claimingPrice: 8000,
      isClaiming: true,
      source: "racing",
    },
  ]);
  assert.equal(merged.length, 2);
  const race3 = merged.find((row) => row.raceNumber === 3);
  const race8 = merged.find((row) => row.raceNumber === 8);
  assert.ok(race3);
  assert.equal(race3.trackName, "Parx Racing");
  assert.equal(race3.sire, "Lil Sire");
  assert.equal(race3.dam, "Lil Dam");
  assert.equal(race3.damSire, "Lil Dam Sire");
  assert.equal(race3.owner, "Lil Owner");
  assert.equal(race3.jockey, "Jose Lezcano");
  assert.equal(race3.claimingPrice, 10000);
  assert.equal(race3.purse, 25000);
  assert.equal(race3.morningLine, "5/2");
  assert.equal(race3.postPosition, 4);
  assert.equal(race3.raceType, "Maiden Claiming");
  assert.equal(race3.ownBlackType, true);
  assert.equal(race3.ownBlackTypeText, "Listed stakes placed");
  assert.equal(race8.trackName, "Parx Racing");
  assert.equal(race8.claimingPrice, 8000);

  const selected = picks.selectClaimPicks(merged, [], utahToday(), 20);
  const names = [...selected.picks, ...selected.nearMisses].filter((row) => row.horseName === "Alyvia's Lil Girl");
  assert.equal(names.length, 2);
  assert.deepEqual(names.map((row) => row.raceNumber).sort(), [3, 8]);
  assert.equal(names.every((row) => row.trackName === "Parx Racing"), true);
});

function names(board) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...valued, ...rest].map((entry) => entry.horseName);
}

function findEntry(board, horseName, raceNumber) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...valued, ...rest].find((entry) => entry.horseName === horseName && (raceNumber == null || entry.raceNumber === raceNumber));
}

async function formCard(slug, track, number, claiming) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, claiming, country, status)
     values ('gallops', $1, $2, $3, $4, $5, 'us', 'pending')`,
    [soon, slug, number, track, claiming],
  );
}

async function formRunner(slug, number, horse, fields) {
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, scratched, program, barrier, jockey_name, details)
     values ('gallops', $1, $2, $3, $4, $5, $6, $7, false, $8, $9, $10, $11::jsonb)`,
    [soon, slug, number, `gallops|${horse}|${number}`, horse, fields.sex || "filly", fields.age || 4, fields.program || null, fields.barrier || null, fields.jockey || null, JSON.stringify(fields.details || {})],
  );
}

test("the board and top 20 collapse Parx aliases into one horse and one track", async () => {
  await formCard("parx", "Parx", 3, "$10,000");
  await formCard("parx", "Parx", 1, "$12,000");
  await formCard("parx", "Parx", 6, "$15,000");
  await formCard("tampa-bay", "Tampa Bay", 4, "$8,000");
  await formCard("tampa-bay", "Tampa Bay", 6, "$9,000");
  await formCard("gulfstream", "Gulfstream", 5, "$20,000");
  await formRunner("parx", 3, "Alyvia's Lil Girl", { program: 2, jockey: "Jose Lezcano", details: { morningLine: "5/2" } });
  await formRunner("parx", 3, "American Peaches", { program: 5, jockey: "Pat Peach" });
  await formRunner("parx", 1, "Split Decision", { program: 1 });
  await formRunner("parx", 6, "Same Name", { program: 3 });
  await formRunner("tampa-bay", 4, "Bay Runner", { program: 1, jockey: "Bay Jockey" });
  await formRunner("tampa-bay", 6, "Same Name", { program: 2 });
  await formRunner("gulfstream", 5, "Alias Star", { program: 4 });

  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'parx-racing', 'us', 'Parx Racing', $2::jsonb),
            ($1, 'gallops', 'tampa-bay-downs', 'us', 'Tampa Bay Downs', $3::jsonb)`,
    [
      soon,
      JSON.stringify([
        {
          raceClass: "Maiden Claiming",
          distance: "6 furlongs",
          purse: 25000,
          claimingPrice: 10000,
          runners: [
            {
              name: "Alyvia's Lil Girl",
              sire: "Lil Sire",
              dam: "Lil Dam",
              damSire: "Lil Dam Sire",
              owner: "Lil Owner",
              ownBlackType: true,
              ownBlackTypeText: "Listed stakes placed",
              damBlackType: true,
              damBlackTypeText: "Dam won a stakes",
            },
            { name: "American Peaches", sire: "Peach Sire", owner: "Peach Owner" },
          ],
        },
        {
          number: 2,
          raceClass: "Claiming",
          claimingPrice: 12000,
          runners: [{ name: "Split Decision", sire: "Split Sire" }],
        },
      ]),
      JSON.stringify([
        {
          raceClass: "Claiming",
          claimingPrice: 8000,
          runners: [{ name: "Bay Runner", sire: "Bay Sire", trainer: "Bay Trainer" }],
        },
      ]),
    ],
  );

  const trackId = (await db.query(
    "insert into racing_tracks (code, name, country, breed) values ('PRX', 'Parx', 'US', 'thoroughbred') returning id",
  )).rows[0].id;
  const gulfId = (await db.query(
    "insert into racing_tracks (code, name, country, breed) values ('GP', 'Gulfstream Park', 'US', 'thoroughbred') returning id",
  )).rows[0].id;
  const dayId = (await db.query(
    "insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now()) returning id",
    [trackId, soon],
  )).rows[0].id;
  const gulfDay = (await db.query(
    "insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now()) returning id",
    [gulfId, soon],
  )).rows[0].id;
  const raceId = (await db.query(
    "insert into racing_races (day_id, race_number, race_type, claiming_price, status) values ($1, 3, 'claiming', 10000, 'scheduled') returning id",
    [dayId],
  )).rows[0].id;
  const gulfRace = (await db.query(
    "insert into racing_races (day_id, race_number, race_type, claiming_price, status) values ($1, 5, 'claiming', 20000, 'scheduled') returning id",
    [gulfDay],
  )).rows[0].id;
  const horseId = (await db.query(
    "insert into racing_horses (name, country, sex) values ('Alyvia''s Lil Girl', 'US', 'filly') returning id",
  )).rows[0].id;
  const starId = (await db.query(
    "insert into racing_horses (name, country, sex) values ('Alias Star', 'US', 'filly') returning id",
  )).rows[0].id;
  const trainerId = (await db.query(
    "insert into racing_people (name, kind) values ('Robert Reid', 'trainer') returning id",
  )).rows[0].id;
  const starTrainer = (await db.query(
    "insert into racing_people (name, kind) values ('Star Trainer', 'trainer') returning id",
  )).rows[0].id;
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number, post_position, trainer_id, claiming_price) values ($1, $2, '2', 4, $3, 10000)",
    [raceId, horseId, trainerId],
  );
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number, trainer_id, claiming_price) values ($1, $2, '4', $3, 20000)",
    [gulfRace, starId, starTrainer],
  );

  const filters = game.filtersFromQuery({});
  assert.equal(filters.error, undefined);
  const board = await game.loadBoard(jay, filters);
  assert.deepEqual(board.tracks, ["Gulfstream Park", "Parx Racing", "Tampa Bay Downs"]);
  assert.equal(names(board).filter((name) => name === "Alyvia's Lil Girl").length, 1);
  assert.equal(names(board).filter((name) => name === "American Peaches").length, 1);
  assert.equal(names(board).filter((name) => name === "Bay Runner").length, 1);
  assert.equal(names(board).filter((name) => name === "Alias Star").length, 1);
  assert.equal(names(board).filter((name) => name === "Same Name").length, 2);
  assert.equal(names(board).filter((name) => name === "Split Decision").length, 2);

  const alyvia = findEntry(board, "Alyvia's Lil Girl");
  assert.equal(alyvia.trackName, "Parx Racing");
  assert.equal(alyvia.raceNumber, 3);
  assert.equal(alyvia.sire, "Lil Sire");
  assert.equal(alyvia.dam, "Lil Dam");
  assert.equal(alyvia.damSire, "Lil Dam Sire");
  assert.equal(alyvia.owner, "Lil Owner");
  assert.equal(alyvia.jockey, "Jose Lezcano");
  assert.equal(alyvia.trainer, "Robert Reid");
  assert.equal(alyvia.claimingPrice, 10000);
  assert.equal(alyvia.purse, 25000);
  assert.equal(alyvia.morningLine, "5/2");
  assert.equal(alyvia.postPosition, 4);
  assert.equal(alyvia.raceType, "Maiden Claiming");
  assert.equal(alyvia.ownBlackType, true);
  assert.equal(alyvia.ownBlackTypeText, "Listed stakes placed");
  assert.equal(alyvia.distance, "6 furlongs");
  assert.equal(findEntry(board, "American Peaches").sire, "Peach Sire");
  assert.equal(findEntry(board, "American Peaches").trackName, "Parx Racing");
  assert.equal(findEntry(board, "Bay Runner").trackName, "Tampa Bay Downs");
  assert.equal(findEntry(board, "Bay Runner").sire, "Bay Sire");
  assert.equal(findEntry(board, "Bay Runner").jockey, "Bay Jockey");
  assert.equal(findEntry(board, "Bay Runner").raceNumber, 4);
  assert.equal(findEntry(board, "Alias Star").trackName, "Gulfstream Park");
  assert.equal(findEntry(board, "Alias Star").trainer, "Star Trainer");
  assert.equal(findEntry(board, "Split Decision", 1).trackName, "Parx Racing");
  assert.equal(findEntry(board, "Split Decision", 2).trackName, "Parx Racing");
  const same = [...(board.valueTiers || []), ...(board.tiers || [])]
    .flatMap((tier) => tier.entries || [])
    .filter((entry) => entry.horseName === "Same Name")
    .map((entry) => entry.trackName)
    .sort();
  assert.deepEqual(same, ["Parx Racing", "Tampa Bay Downs"]);

  const parx = await game.loadBoard(jay, game.filtersFromQuery({ track: "Parx" }));
  assert.equal(names(parx).includes("Alyvia's Lil Girl"), true);
  assert.equal(names(parx).includes("Bay Runner"), false);
  assert.equal(names(parx).includes("Alias Star"), false);
  const code = await game.loadBoard(jay, game.filtersFromQuery({ track: "PRX" }));
  assert.equal(names(code).includes("Alyvia's Lil Girl"), true);
  assert.equal(code.tracks.includes("Parx"), false);
  assert.equal(code.tracks.includes("Parx Racing"), true);

  const selected = await picks.loadClaimPicks(jay, 20);
  const listed = [...selected.picks, ...selected.nearMisses];
  const count = (name) => listed.filter((row) => row.horseName === name);
  assert.equal(count("Alyvia's Lil Girl").length, 1);
  assert.equal(count("American Peaches").length, 1);
  assert.equal(count("Bay Runner").length, 1);
  assert.equal(count("Alias Star").length, 1);
  assert.equal(count("Split Decision").length, 2);
  assert.deepEqual(count("Split Decision").map((row) => row.raceNumber).sort(), [1, 2]);
  assert.equal(count("Alyvia's Lil Girl")[0].trackName, "Parx Racing");
  assert.equal(count("Same Name").length, 2);
});
