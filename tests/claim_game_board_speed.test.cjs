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
const fill = require("../dist/lib/claimGameDamBlackTypeFill");
const pedigree = require("../dist/lib/claimPedigreeEnrich");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-speed@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-speed@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-speed@example.test", displayName: "Jay Admin", role: "admin", email: "jay-speed@example.test" });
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
  const started = Date.now();
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return { status: response.status, data: await response.json(), ms: Date.now() - started };
}

async function addEntry(race, horse, dam) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, 'gulfstream', $2, 'Gulfstream Park', 'Claiming $10,000', '$10,000', 'us', 'open')
     on conflict do nothing`,
    [soon, race],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, sire, dam, scratched)
     values ('gallops', $1, 'gulfstream', $2, $3, $4, 'filly', 'Speed Sire', $5, false)`,
    [soon, race, "gallops|" + horse.toLowerCase(), horse, dam],
  );
}

test("dam lookup keys drop country and sire suffixes", () => {
  assert.equal(fill.damNameKey("Be My Candy"), "be my candy");
  assert.equal(fill.damNameKey("Be My Candy (Candy Ride (ARG))"), "be my candy");
  assert.equal(fill.damNameKey("Countess Martine"), "countess martine");
  assert.equal(fill.damNameKey("Countess Martine (IRE)"), "countess martine");
  assert.equal(enrich.horseNameKey("Blessed Assurance (LA)"), "blessed assurance");
  assert.deepEqual(enrich.horseNameVariants("Blessed Assurance"), ["Blessed Assurance"]);
  assert.equal(enrich.horseNameVariants("Countess Martine (IRE)").includes("Countess Martine"), true);
  assert.equal(enrich.horseNameVariants("Be My Candy").length <= 2, true);
});

test("stored race history still matches a trailing country suffix without expanding every name", async () => {
  const horse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|suffix mare (la)', 'gallops', 'Suffix Mare (LA)', '2024-08-01') returning id",
  )).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2024-08-01', 'gallops', 'delta', 'Delta Downs', 'us', 8, 'Rosewater Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 2)", [race.id, horse.id]);
  const found = await enrich.storedRaceBlackType(["Suffix Mare"]);
  assert.match(String(enrich.raceBlackTypeFor(found, "Suffix Mare")?.text), /Rosewater Stakes/);
});

test("stored runner facts stay on a compact name list for a full board", async () => {
  const runners = Array.from({ length: 80 }, (_, index) => ({
    name: `Speed Horse ${index + 1}`,
    sire: "Speed Sire",
    dam: `Speed Dam ${index + 1}`,
  }));
  let queries = 0;
  const original = supabase.from;
  supabase.from = (table) => {
    queries += 1;
    return original(table);
  };
  try {
    const started = Date.now();
    await enrich.storedRunnerFacts(runners);
    const elapsed = Date.now() - started;
    assert.equal(queries < 220, true, `storedRunnerFacts opened ${queries} queries`);
    assert.equal(elapsed < 2000, true, `storedRunnerFacts took ${elapsed}ms`);
  } finally {
    supabase.from = original;
  }
});

test("parenthetical dam names collapse to one upcoming mare and one cached row", async () => {
  await addEntry(1, "Candy Foal", "Be My Candy");
  await addEntry(2, "Candy Sister", "Be My Candy (Candy Ride (ARG))");
  await addEntry(3, "Martine Foal", "Countess Martine");
  await addEntry(4, "Martine Sister", "Countess Martine (IRE)");
  const targets = await fill.upcomingDamTargets(14);
  const candy = targets.filter((row) => fill.damNameKey(row.dam) === "be my candy");
  const martine = targets.filter((row) => fill.damNameKey(row.dam) === "countess martine");
  assert.equal(candy.length, 1);
  assert.equal(martine.length, 1);
  assert.equal(candy[0].foals.length, 2);
  assert.equal(martine[0].foals.length, 2);

  await db.query(
    `insert into claim_game_pedigree_cache (name_key, horse_name, own_checked, own_black_type, own_black_type_text, source)
     values
       ('be my candy candy ride arg', 'Be My Candy (Candy Ride (ARG))', true, true, '1st Test Stakes', 'gemini'),
       ('countess martine ire', 'Countess Martine (IRE)', true, false, null, 'gemini')`,
  );
  pedigree.clearClaimPedigreeCache();
  const dry = await fill.fillClaimGameDamBlackType({ maxLookups: 10, dryRun: true });
  assert.equal(dry.planned.includes("Be My Candy"), false);
  assert.equal(dry.planned.includes("Be My Candy (Candy Ride (ARG))"), false);
  assert.equal(dry.planned.includes("Countess Martine"), false);
  assert.equal(dry.planned.includes("Countess Martine (IRE)"), false);
});

test("Claim Game board and picks answer from stored facts without a long rebuild", async () => {
  game.clearClaimBoardCache();
  for (let race = 5; race <= 16; race += 1) {
    await addEntry(race, `Board Horse ${race}`, `Board Dam ${race}`);
  }
  const board = await call("/api/claim-game/board?limit=20");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(board.ms < 2000, true, `cold board took ${board.ms}ms`);
  const warm = await call("/api/claim-game/board?limit=20");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  assert.equal(warm.ms < 2000, true, `warm board took ${warm.ms}ms`);
  const picks = await call("/api/claim-game/picks?limit=20");
  assert.equal(picks.status, 200, JSON.stringify(picks.data));
  assert.equal(picks.ms < 2000, true, `picks took ${picks.ms}ms`);
});
