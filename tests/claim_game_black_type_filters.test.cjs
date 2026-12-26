const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const pedigree = require("../dist/lib/claimPedigreeEnrich");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 3);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-bt-filter@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-bt-filter@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-bt-filter@example.test", displayName: "Jay Admin", role: "admin", email: "jay-bt-filter@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.clearClaimBoardCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return { status: response.status, data: await response.json() };
}

function boardNames(board) {
  const listed = board.entries || [];
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...new Set([...listed, ...valued, ...rest].map((entry) => entry.horseName))];
}

function findEntry(board, horseName) {
  const listed = board.entries || [];
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...listed, ...valued, ...rest].find((entry) => entry.horseName === horseName);
}

function blankEntry(fields) {
  return {
    horseKey: fields.horseName.toLowerCase(),
    horseName: fields.horseName,
    dam: fields.dam ?? null,
    ownBlackType: fields.ownBlackType === true,
    ownBlackTypeText: fields.ownBlackTypeText ?? null,
    damBlackType: fields.damBlackType === true,
    damBlackTypeText: fields.damBlackTypeText ?? null,
    ownStakesWinner: fields.ownStakesWinner ?? null,
    ownStakesPlaced: fields.ownStakesPlaced ?? null,
    damStakesWinner: fields.damStakesWinner ?? null,
    damStakesPlaced: fields.damStakesPlaced ?? null,
    firstDamText: fields.firstDamText ?? null,
    value: null,
    blackTypeNotes: null,
    sex: fields.sex ?? null,
    age: fields.age ?? null,
    raceConditions: fields.raceConditions ?? null,
    raceType: fields.raceType ?? null,
    isClaiming: fields.isClaiming === true,
    claimingPrice: fields.claimingPrice ?? null,
    raceDate: fields.raceDate ?? soon,
  };
}

test("settleBlackType keeps boolean own and dam flags when credential text is absent", () => {
  const flagged = blankEntry({
    horseName: "Flagged Filly",
    dam: "Flagged Dam",
    ownBlackType: true,
    damBlackType: true,
    ownStakesWinner: true,
    damStakesPlaced: true,
  });
  game.settleBlackType(flagged);
  assert.equal(flagged.ownBlackType, true);
  assert.equal(flagged.damBlackType, true);
  assert.equal(flagged.ownStakesWinner, true);
  assert.equal(flagged.damStakesPlaced, true);
  assert.equal(flagged.ownBlackTypeText, null);
  assert.equal(flagged.damBlackTypeText, null);

  const placed = blankEntry({
    horseName: "Placed Only",
    dam: "Plain Dam",
    ownBlackType: false,
    ownStakesPlaced: true,
  });
  game.settleBlackType(placed);
  assert.equal(placed.ownBlackType, true);
  assert.equal(placed.ownStakesPlaced, true);

  const plain = blankEntry({ horseName: "Plain Runner", dam: "Plain Dam" });
  game.settleBlackType(plain);
  assert.equal(plain.ownBlackType, false);
  assert.equal(plain.damBlackType, false);
});

test("fillMissingBlackTypeText enriches runners and dams from stored races and pedigree even when flags were unset", async () => {
  const horse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|history filly', 'gallops', 'History Filly', '2026-11-21') returning id",
  )).rows[0];
  const dam = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|stakes dam', 'gallops', 'Stakes Dam', '2019-08-01') returning id",
  )).rows[0];
  const winRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-21', 'gallops', 'gulfstream', 'Gulfstream Park', 'us', 8, 'Autumn Days Stakes', 'Stakes', '1200m', 9) returning id",
  )).rows[0];
  const damRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2019-08-01', 'gallops', 'saratoga', 'Saratoga', 'us', 9, 'Test Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1), ($3, $4, 2)", [
    winRace.id, horse.id, damRace.id, dam.id,
  ]);
  await db.query(
    `insert into claim_game_pedigree_cache (name_key, horse_name, dam, own_checked, dam_checked, own_black_type, dam_black_type, own_black_type_text, dam_black_type_text, source)
     values ('cached filly', 'Cached Filly', 'Cached Dam', true, true, true, true, null, null, 'test')`,
  );
  pedigree.clearClaimPedigreeCache();

  const history = blankEntry({ horseName: "History Filly", dam: "Stakes Dam" });
  const cached = blankEntry({ horseName: "Cached Filly", dam: "Cached Dam" });
  await game.fillMissingBlackTypeText([history, cached]);

  assert.equal(history.ownBlackType, true);
  assert.match(String(history.ownBlackTypeText), /Autumn Days Stakes/);
  assert.equal(history.damBlackType, true);
  assert.match(String(history.damBlackTypeText), /Test Stakes/);
  assert.equal(cached.ownBlackType, true);
  assert.equal(cached.damBlackType, true);
});

test("board filters parse claiming, mares and fillies, and black-type signals from the query", () => {
  const parsed = game.filtersFromQuery({
    claimingOnly: "true",
    sex: "Mares & Fillies",
    signals: ["own_black_type", "dam_black_type"],
    days: "14",
    limit: "50",
  });
  assert.equal("error" in parsed, false);
  assert.equal(parsed.claimingOnly, true);
  assert.equal(parsed.sex, "Mares & Fillies");
  assert.deepEqual(parsed.signals, ["own_black_type", "dam_black_type"]);

  const comma = game.filtersFromQuery({
    claimingOnly: "1",
    sex: "filly_mare",
    signal: "own_black_type,dam_black_type",
  });
  assert.equal(comma.claimingOnly, true);
  assert.deepEqual(comma.signals, ["own_black_type", "dam_black_type"]);
});

test("claiming mares and fillies match own black type or 1st-dam black type", async () => {
  game.clearClaimBoardCache();
  pedigree.clearClaimPedigreeCache();

  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, conditions, claiming, country, status)
     values
       ('gallops', $1, 'gulfstream', 1, 'Gulfstream Park', 'Claiming $10,000', 'Fillies & Mares | 3 Year Olds And Up', '$10,000', 'us', 'open'),
       ('gallops', $1, 'gulfstream', 2, 'Gulfstream Park', 'Allowance', 'Fillies & Mares | 3 Year Olds And Up', null, 'us', 'open')`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values
       ('gallops', $1, 'gulfstream', 1, 'gallops|own black filly', 'Own Black Filly', 'filly', 3, 'Own Sire', 'Own Dam', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|dam black mare', 'Dam Black Mare', 'mare', 6, 'Dam Sire', 'Dam Black Dam', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|plain claiming filly', 'Plain Claiming Filly', null, 4, 'Plain Sire', 'Plain Dam', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|black gelding', 'Black Gelding', 'gelding', 5, 'Geld Sire', 'Geld Dam', false),
       ('gallops', $1, 'gulfstream', 2, 'gallops|allowance filly', 'Allowance Filly', 'filly', 3, 'Allow Sire', 'Allow Dam', false)`,
    [soon],
  );

  const ownHorse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|own black filly', 'gallops', 'Own Black Filly', '2026-11-21') returning id",
  )).rows[0];
  const damHorse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|dam black dam', 'gallops', 'Dam Black Dam', '2019-08-01') returning id",
  )).rows[0];
  const geldHorse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|black gelding', 'gallops', 'Black Gelding', '2026-11-21') returning id",
  )).rows[0];
  const allowHorse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|allowance filly', 'gallops', 'Allowance Filly', '2026-11-21') returning id",
  )).rows[0];
  const ownRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-21', 'gallops', 'gulfstream', 'Gulfstream Park', 'us', 8, 'Autumn Days Stakes', 'Stakes', '1200m', 9) returning id",
  )).rows[0];
  const damRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2019-08-01', 'gallops', 'saratoga', 'Saratoga', 'us', 9, 'Test Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  await db.query(
    "insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1), ($3, $4, 2), ($1, $5, 3), ($1, $6, 1)",
    [ownRace.id, ownHorse.id, damRace.id, damHorse.id, geldHorse.id, allowHorse.id],
  );

  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'penn', 'us', 'Penn National', $2::jsonb)`,
    [soon, JSON.stringify([{
      number: 4,
      raceClass: "Claiming $7,500",
      claimingPrice: 7500,
      conditions: "Fillies & Mares",
      runners: [
        { name: "Boolean Flag Filly", sex: "filly", age: 4, dam: "Boolean Dam", ownBlackType: true, damBlackType: true },
      ],
    }])],
  );

  const board = await call("/api/claim-game/board?claimingOnly=true&sex=Mares%20%26%20Fillies&signals=own_black_type,dam_black_type&limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const names = boardNames(board.data);
  assert.equal(names.includes("Own Black Filly"), true, names.join(", "));
  assert.equal(names.includes("Dam Black Mare"), true, names.join(", "));
  assert.equal(names.includes("Boolean Flag Filly"), true, names.join(", "));
  assert.equal(names.includes("Plain Claiming Filly"), false, names.join(", "));
  assert.equal(names.includes("Black Gelding"), false, names.join(", "));
  assert.equal(names.includes("Allowance Filly"), false, names.join(", "));

  const inferred = findEntry((await call("/api/claim-game/board?limit=50")).data, "Plain Claiming Filly");
  assert.equal(inferred.sex, "filly");
  const flagged = findEntry((await call("/api/claim-game/board?limit=50")).data, "Boolean Flag Filly");
  assert.equal(flagged.ownBlackType, true);
  assert.equal(flagged.damBlackType, true);
});
