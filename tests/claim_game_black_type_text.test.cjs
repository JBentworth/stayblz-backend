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
const enrich = require("../dist/lib/entriesEnrich");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  const today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 3);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-black@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-black@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-black@example.test", displayName: "Jay Admin", role: "admin", email: "jay-black@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return { status: response.status, data: await response.json() };
}

function findEntry(board, horseName) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...(board.entries || []), ...valued, ...rest].find((entry) => entry.horseName === horseName);
}

test("black type credentials come from stored win and place text, not from a stakes race name", async () => {
  assert.equal(enrich.blackTypeCredential("At 3: 1st Mike Lee S."), "At 3: 1st Mike Lee S.");
  assert.equal(enrich.blackTypeCredential("At 4: 3rd Example S."), "At 4: 3rd Example S.");
  assert.equal(enrich.blackTypeCredential("Won the Test Stakes"), "Won the Test Stakes");
  assert.equal(enrich.blackTypeCredential("Stakes placed on file."), "Stakes placed on file.");
  assert.equal(enrich.blackTypeCredential("Acorn S. [G1]"), "Acorn S. [G1]");
  assert.equal(enrich.blackTypeCredential("King Creole Stakes"), null);
  assert.equal(enrich.blackTypeCredential("Entered in the Test Stakes"), null);
  assert.equal(enrich.blackTypeCredential("No black type listed on PedigreeQuery"), null);
  assert.equal(enrich.blackTypeCredential("1st Midnite Novice Stakes"), null);
  assert.equal(enrich.blackTypeCredential("1st Handicap Stakes"), null);
  assert.equal(enrich.blackTypeCredential("1st AWC Season 14 Maiden Stakes"), null);
  assert.equal(enrich.blackTypeRace({ raceName: "Autumn Days Stakes", raceClass: "Stakes", country: "us" }), "yes");
  assert.equal(enrich.blackTypeRace({ raceName: "Midnite Novice Stakes", raceClass: "Class 3", track: "Wolverhampton (AW)" }), "no");
  assert.equal(enrich.blackTypeRace({ raceName: "Fillies' Stakes", raceClass: "Class 2", track: "Wolverhampton (AW)" }), "no");
  assert.equal(enrich.blackTypeRace({ raceName: "Fillies' Stakes", raceClass: "Listed", track: "Wolverhampton (AW)" }), "yes");
  assert.equal(enrich.blackTypeRace({ raceName: "Novices' Steeplechase (Grade 2)", raceClass: "Grade 2", track: "Punchestown" }), "yes");
  assert.equal(enrich.blackTypeRace({ raceName: "Open Stakes", raceClass: "Stakes" }), "unknown");

  const house = (await db.query("insert into auction_houses (name, slug, breed) values ('Test House', 'test-house-black', 'TB') returning id")).rows[0].id;
  const sale = (await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, source) values ($1, 'TB', 'black-26', 'Black Type Sale', 2026, 'test') returning id",
    [house],
  )).rows[0].id;
  await db.query(
    `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sex, sire, dam, damsire, name_key, dam_key, family_black_type, dam_produce)
     values
       ($1, 'TB', '1', 1, 'Placed Runner', 'colt', 'Place Sire', 'Place Dam', 'Place Damsire', 'placed runner', 'place dam', $2::jsonb, $3::jsonb),
       ($1, 'TB', '2', 2, 'Winner Runner', 'filly', 'Win Sire', 'Win Dam', 'Win Damsire', 'winner runner', 'win dam', $4::jsonb, $5::jsonb),
       ($1, 'TB', '3', 3, 'Named Only', 'gelding', 'Name Sire', 'Name Dam', 'Name Damsire', 'named only', 'name dam', $6::jsonb, $7::jsonb)`,
    [
      sale,
      JSON.stringify([{ horse: "Place Dam", stakes: ["2nd Test S. [G1]"] }]),
      JSON.stringify({ name: "Place Dam", progeny: [{ horse: "Placed Runner", stakes: ["3rd Example S."] }] }),
      JSON.stringify(["Won the Test Stakes"]),
      JSON.stringify({ name: "Win Dam", progeny: [{ horse: "Winner Runner", stakes: ["Acorn S. [G1]"] }] }),
      JSON.stringify(["King Creole Stakes"]),
      JSON.stringify({ name: "Name Dam", progeny: [{ horse: "Named Only", stakes: ["Entered in the Test Stakes"] }] }),
    ],
  );

  async function card(number, horse, raceClass) {
    await db.query(
      `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
       values ('gallops', $1, 'gulfstream', $2, 'Gulfstream Park', $3, $4, 'us', 'open')`,
      [soon, number, raceClass, raceClass.startsWith("Claiming") ? "$10,000" : null],
    );
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, sire, dam, scratched)
       values ('gallops', $1, 'gulfstream', $2, $3, $4, 'colt', $5, $6, false)`,
      [soon, number, "gallops|" + horse.toLowerCase(), horse, horse === "Placed Runner" ? "Place Sire" : horse === "Winner Runner" ? "Win Sire" : "Name Sire", horse === "Placed Runner" ? "Place Dam" : horse === "Winner Runner" ? "Win Dam" : "Name Dam"],
    );
  }
  await card(1, "Placed Runner", "Claiming $10,000");
  await card(2, "Winner Runner", "Claiming $10,000");
  await card(3, "Named Only", "King Creole Stakes");

  const board = await call("/api/claim-game/board?limit=20");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const placed = findEntry(board.data, "Placed Runner");
  const winner = findEntry(board.data, "Winner Runner");
  const named = findEntry(board.data, "Named Only");
  assert.equal(placed.ownBlackType, true);
  assert.equal(placed.ownBlackTypeText, "3rd Example S.");
  assert.equal(placed.damBlackType, true);
  assert.match(String(placed.damBlackTypeText), /2nd Test S\. \[G1\]/);
  assert.equal(winner.ownBlackType, true);
  assert.equal(winner.ownBlackTypeText, "Acorn S. [G1]");
  assert.equal(winner.damBlackType, true);
  assert.equal(winner.damBlackTypeText, "Won the Test Stakes");
  assert.equal(named.ownBlackType, false);
  assert.equal(named.ownBlackTypeText, null);
  assert.equal(named.damBlackType, false);
  assert.equal(named.damBlackTypeText, null);
  assert.equal(placed.ownStakesPlaced, true);
  assert.equal(placed.ownStakesWinner, false);
  assert.equal(winner.ownStakesWinner, true);
  assert.equal(winner.damStakesWinner, true);
  assert.equal(named.ownStakesWinner, null);
  assert.equal(named.ownStakesPlaced, null);
  const stored = await db.query("select own_stakes_winner, own_stakes_placed, own_black_type_text from claim_game_horse_black_type where horse_key = 'placed runner'");
  assert.equal(stored.rows[0].own_stakes_placed, true);
  assert.equal(stored.rows[0].own_black_type_text, "3rd Example S.");

  const own = await call("/api/claim-game/board?signal=own&limit=20");
  const ownNames = (own.data.entries || []).map((row) => row.horseName);
  assert.equal(ownNames.includes("Placed Runner"), true);
  assert.equal(ownNames.includes("Winner Runner"), true);
  assert.equal(ownNames.includes("Named Only"), false);
  const dam = await call("/api/claim-game/board?signal=dam&limit=20");
  const damNames = (dam.data.entries || []).map((row) => row.horseName);
  assert.equal(damNames.includes("Placed Runner"), true);
  assert.equal(damNames.includes("Named Only"), false);
});

test("an unknown stored black-type row does not hide a stakes result already on file", async () => {
  game.clearClaimBoardCache();
  await db.query(
    `insert into claim_game_horse_black_type (horse_key, horse_name, own_stakes_winner, own_stakes_placed, dam_stakes_winner, dam_stakes_placed)
     values ('placed runner', 'Placed Runner', null, null, null, null)
     on conflict (horse_key) do update set
       own_stakes_winner = null, own_stakes_placed = null, dam_stakes_winner = null, dam_stakes_placed = null,
       own_black_type_text = null, dam_black_type_text = null`,
  );
  const board = await call("/api/claim-game/board?limit=20");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const placed = findEntry(board.data, "Placed Runner");
  assert.equal(placed.ownBlackType, true);
  assert.equal(placed.ownBlackTypeText, "3rd Example S.");
  assert.equal(placed.damBlackType, true);
  const own = await call("/api/claim-game/board?signal=own&limit=20");
  assert.equal((own.data.entries || []).some((row) => row.horseName === "Placed Runner"), true);
});

test("stored stakes finishes count as black type, and a stakes entry alone does not", async () => {
  game.clearClaimBoardCache();
  const winner = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|history winner', 'gallops', 'History Winner', '2026-11-21') returning id",
  )).rows[0];
  const placed = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|history placed', 'gallops', 'History Placed', '2026-11-28') returning id",
  )).rows[0];
  const entered = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|stakes entry', 'gallops', 'Stakes Entry', '2026-12-01') returning id",
  )).rows[0];
  const dam = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|stakes mare', 'gallops', 'Stakes Mare', '2024-08-01') returning id",
  )).rows[0];
  const winRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-21', 'gallops', 'belmont', 'Belmont Park', 'us', 8, 'Autumn Days Stakes', 'Stakes', '1200m', 9) returning id",
  )).rows[0];
  const placeRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-28', 'gallops', 'belmont', 'Belmont Park', 'us', 7, 'Jockey Club Oaks', 'Stakes', '2000m', 11) returning id",
  )).rows[0];
  const entryRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-12-01', 'gallops', 'belmont', 'Belmont Park', 'us', 4, 'Remsen Stakes', 'Stakes', '1800m', 8) returning id",
  )).rows[0];
  const damRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2024-08-01', 'gallops', 'saratoga', 'Saratoga', 'us', 9, 'Test Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1), ($3, $4, 3), ($5, $6, null), ($7, $8, 1)", [
    winRace.id, winner.id, placeRace.id, placed.id, entryRace.id, entered.id, damRace.id, dam.id,
  ]);

  async function card(number, horse, damName) {
    await db.query(
      `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
       values ('gallops', $1, 'gulfstream', $2, 'Gulfstream Park', 'Claiming $10,000', '$10,000', 'us', 'open')`,
      [soon, number],
    );
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, sire, dam, scratched)
       values ('gallops', $1, 'gulfstream', $2, $3, $4, 'filly', 'Race Sire', $5, false)`,
      [soon, number, "gallops|" + horse.toLowerCase(), horse, damName],
    );
  }
  await card(4, "History Winner", "Plain Mare");
  await card(5, "History Placed", "Plain Mare");
  await card(6, "Stakes Entry", "Plain Mare");
  await card(7, "Dam Child", "Stakes Mare");

  const board = await call("/api/claim-game/board?limit=20");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const won = findEntry(board.data, "History Winner");
  const show = findEntry(board.data, "History Placed");
  const onlyEntered = findEntry(board.data, "Stakes Entry");
  const child = findEntry(board.data, "Dam Child");
  assert.equal(won.ownBlackType, true);
  assert.match(String(show.ownBlackTypeText), /3rd Jockey Club Oaks/);
  assert.match(String(show.ownBlackTypeText), /Stakes/);
  assert.equal(onlyEntered.ownBlackType, false);
  assert.equal(onlyEntered.ownBlackTypeText, null);
  assert.equal(child.damBlackType, true);
  assert.match(String(child.damBlackTypeText), /1st Test Stakes/);

  const own = await call("/api/claim-game/board?signal=own&limit=20");
  const ownNames = (own.data.entries || []).map((row) => row.horseName);
  assert.equal(ownNames.includes("History Winner"), true);
  assert.equal(ownNames.includes("History Placed"), true);
  assert.equal(ownNames.includes("Stakes Entry"), false);
  const dams = await call("/api/claim-game/board?signal=dam&limit=20");
  assert.equal((dams.data.entries || []).some((row) => row.horseName === "Dam Child"), true);
});

test("novice, handicap, maiden, and virtual stakes finishes are not black type", async () => {
  game.clearClaimBoardCache();
  const novice = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|novice winner', 'gallops', 'Novice Winner', '2026-11-21') returning id",
  )).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-21', 'gallops', 'gulfstream', 'Gulfstream Park', 'us', 3, 'Novice Stakes', 'Stakes', '1200m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1)", [race.id, novice.id]);
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, 'gulfstream', 8, 'Gulfstream Park', 'Claiming $10,000', '$10,000', 'us', 'open')`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, sire, dam, scratched)
     values ('gallops', $1, 'gulfstream', 8, 'gallops|novice winner', 'Novice Winner', 'colt', 'Race Sire', 'Plain Mare', false)`,
    [soon],
  );
  const board = await call("/api/claim-game/board?limit=20");
  const entry = findEntry(board.data, "Novice Winner");
  assert.equal(entry.ownBlackType, false);
  assert.equal(entry.ownBlackTypeText, null);
});

test("Own black type keeps the stored stakes description, including a country suffix", async () => {
  game.clearClaimBoardCache();
  const horse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|blessed assurance (la)', 'gallops', 'Blessed Assurance (LA)', '2025-12-23') returning id",
  )).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2025-12-23', 'gallops', 'delta', 'Delta Downs', 'us', 8, 'Rosewater Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 2)", [race.id, horse.id]);
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, 'delta', 9, 'Delta Downs', 'Claiming $10,000', '$10,000', 'us', 'open')`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, sire, dam, scratched)
     values ('gallops', $1, 'delta', 9, 'gallops|blessed assurance', 'Blessed Assurance', 'mare', 'Race Sire', 'Plain Mare', false)`,
    [soon],
  );
  await db.query(
    `insert into claim_game_horse_black_type (horse_key, horse_name, own_stakes_winner, own_stakes_placed, own_black_type_text)
     values ('blessed assurance', 'Blessed Assurance', false, true, null)
     on conflict (horse_key) do update set own_stakes_placed = true, own_black_type_text = null`,
  );
  const board = await call("/api/claim-game/board?limit=50");
  const entry = findEntry(board.data, "Blessed Assurance");
  assert.equal(entry.ownBlackType, true);
  assert.match(String(entry.ownBlackTypeText), /Rosewater Stakes/);
  assert.equal(entry.matchReasons.includes("Own black type"), true);
});
