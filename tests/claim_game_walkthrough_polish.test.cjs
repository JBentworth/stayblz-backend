const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.CLAIM_BOARD_CACHE = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const polish = require("../dist/lib/claimGamePolish");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-polish@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-polish@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-polish@example.test", displayName: "Jay Admin", role: "admin", email: "jay-polish@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.clearClaimBoardCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
  delete process.env.CLAIM_BOARD_CACHE;
});

async function call(path) {
  const started = Date.now();
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return { status: response.status, data: await response.json(), ms: Date.now() - started };
}

function boardEntries(board) {
  const listed = board.entries || [];
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  const seen = new Set();
  return [...listed, ...valued, ...rest].filter((entry) => {
    const key = `${entry.horseName}|${entry.raceDate}|${entry.raceNumber}|${entry.trackName}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function card(slug, date, number, fields) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, conditions, claiming, country, status, start_time, timezone)
     values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, 'us', 'open', $9, $10)`,
    [date, slug, number, fields.track, fields.name || null, fields.raceClass || null, fields.conditions || null, fields.claiming || null, fields.start || null, fields.timezone || "America/New_York"],
  );
}

async function entry(slug, date, number, horse) {
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, $9, false)`,
    [date, slug, number, "gallops|" + horse.name.toLowerCase(), horse.name, horse.sex || null, horse.age ?? 4, horse.sire || null, horse.dam || null],
  );
}

test("polish helpers collapse names, race text, encoding, and sex/age", () => {
  assert.equal(polish.claimHorseToken("Cafe La Paix"), polish.claimHorseToken("Cafe La Paix (FR)"));
  assert.equal(polish.sireNameKey("Warriors Reward"), polish.sireNameKey("Warrior's Reward"));
  assert.equal(polish.sireNameKey("Wootton Bassett"), polish.sireNameKey("Wootton Bassett (GB)"));
  assert.equal(polish.canonicalSireName(["Warriors Reward", "Warrior's Reward"]), "Warrior's Reward");
  assert.equal(polish.canonicalSireName(["Wootton Bassett (GB)", "Wootton Bassett"]), "Wootton Bassett");
  assert.equal(polish.sanitizeClaimText("DAM \u008095,600 … ArqBre'19: \u0080120,000"), "DAM €95,600 … ArqBre'19: €120,000");
  assert.equal(polish.collapseRaceText("CLAIMING / CLAIMING"), "CLAIMING");
  assert.equal(polish.collapseRaceText("NW2L HANDICAP NW2L HANDICAP"), "NW2L HANDICAP");
  assert.equal(polish.stableHorseSex("mare", 4), "filly");
  assert.equal(polish.stableHorseSex("filly", 4), "filly");
  assert.equal(polish.horseSexAgeLabel("mare", 4), "Filly — 4yo");
  assert.equal(polish.horseSexAgeLabel("filly", 4), "Filly — 4yo");
  assert.equal(polish.horseSexAgeLabel("filly", 5), "Mare — 5yo");
});

test("duplicate runners and sire spellings collapse on the Claim Game board", async () => {
  game.clearClaimBoardCache();
  await card("laurel", soon, 7, { track: "Laurel Park", raceClass: "Claiming $12,000", claiming: "$12,000", start: soon + "T19:00:00Z" });
  await entry("laurel", soon, 7, { name: "Cafe La Paix", sex: "mare", age: 5, sire: "Wootton Bassett", dam: "Paix Dam" });
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'laurel', 'us', 'Laurel Park', $2::jsonb)`,
    [soon, JSON.stringify([{
      number: 7,
      raceClass: "CLAIMING / CLAIMING",
      conditions: "CLAIMING / CLAIMING",
      claimingPrice: 12000,
      runners: [
        { name: "Cafe La Paix (FR)", sex: "filly", age: 5, sire: "Wootton Bassett (GB)", dam: "Paix Dam", trainer: "Rich Trainer" },
        { name: "Reward Runner", sex: "gelding", age: 6, sire: "Warrior's Reward", dam: "Reward Dam" },
        { name: "Reward Mate", sex: "horse", age: 5, sire: "Warriors Reward", dam: "Mate Dam" },
      ],
    }])],
  );
  await card("laurel", soon, 8, { track: "Laurel Park", raceClass: "Claiming $8,000", claiming: "$8,000" });
  await entry("laurel", soon, 8, { name: "Reward Mate", sex: "horse", age: 5, sire: "Warriors Reward", dam: "Mate Dam" });

  const board = await call("/api/claim-game/board?limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const cafe = boardEntries(board.data).filter((row) => polish.claimHorseToken(row.horseName) === "cafe la paix");
  assert.equal(cafe.length, 1, JSON.stringify(cafe.map((row) => row.horseName)));
  assert.equal(cafe[0].horseName, "Cafe La Paix");
  assert.equal(cafe[0].trainer, "Rich Trainer");
  assert.equal(cafe[0].sire, "Wootton Bassett");
  assert.doesNotMatch(String(cafe[0].raceType || ""), /CLAIMING\s*\/\s*CLAIMING/i);
  assert.doesNotMatch(String(cafe[0].raceConditions || ""), /CLAIMING\s*\/\s*CLAIMING/i);

  const sires = board.data.availableSires.filter((name) => polish.sireNameKey(name) === "wootton bassett" || polish.sireNameKey(name) === "warriors reward");
  assert.equal(sires.filter((name) => polish.sireNameKey(name) === "wootton bassett").length, 1);
  assert.equal(sires.filter((name) => polish.sireNameKey(name) === "warriors reward").length, 1);
  assert.equal(board.data.availableSires.includes("Warrior's Reward"), true);
  assert.equal(board.data.availableSires.includes("Warriors Reward"), false);
  assert.equal(board.data.availableSires.includes("Wootton Bassett (GB)"), false);

  const byPlain = await call("/api/claim-game/board?sire=Warriors%20Reward&limit=50");
  const byApostrophe = await call("/api/claim-game/board?sire=Warrior%27s%20Reward&limit=50");
  const bySuffix = await call("/api/claim-game/board?sire=Wootton%20Bassett%20(GB)&limit=50");
  assert.equal(boardEntries(byPlain.data).some((row) => row.horseName === "Reward Runner"), true);
  assert.equal(boardEntries(byPlain.data).some((row) => row.horseName === "Reward Mate"), true);
  assert.equal(boardEntries(byApostrophe.data).some((row) => row.horseName === "Reward Runner"), true);
  assert.equal(boardEntries(bySuffix.data).some((row) => polish.claimHorseToken(row.horseName) === "cafe la paix"), true);
});

test("flagged black-type cards keep stored flags and fill stakes text when it is on file", async () => {
  game.clearClaimBoardCache();
  await card("penn", soon, 3, { track: "Penn National", raceClass: "Claiming $7,500", claiming: "$7,500" });
  await entry("penn", soon, 3, { name: "Kigali", sex: "gelding", age: 6, sire: "Black Sire", dam: "Kigali Dam" });
  await entry("penn", soon, 3, { name: "Prom Knight", sex: "horse", age: 5, sire: "Dam Sire", dam: "Prom Queen" });
  await entry("penn", soon, 3, { name: "False Flag", sex: "colt", age: 3, sire: "Plain Sire", dam: "Plain Dam" });

  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'penn', 'us', 'Penn National', $2::jsonb)`,
    [soon, JSON.stringify([{
      number: 3,
      raceClass: "Claiming $7,500",
      claimingPrice: 7500,
      runners: [
        { name: "Kigali", ownBlackType: true, own_black_type: true },
        { name: "Prom Knight", dam: "Prom Queen", damBlackType: true, dam_black_type: true },
        { name: "False Flag", ownBlackType: true, damBlackType: true },
      ],
    }])],
  );

  const horse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|kigali', 'gallops', 'Kigali', '2025-11-01') returning id",
  )).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2025-11-01', 'gallops', 'penn', 'Penn National', 'us', 8, 'Autumn Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1)", [race.id, horse.id]);

  const dam = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|prom queen', 'gallops', 'Prom Queen', '2019-08-01') returning id",
  )).rows[0];
  const damRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2019-08-01', 'gallops', 'penn', 'Penn National', 'us', 6, 'Queen Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 2)", [damRace.id, dam.id]);

  const board = await call("/api/claim-game/board?limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const kigali = boardEntries(board.data).find((row) => row.horseName === "Kigali");
  const knight = boardEntries(board.data).find((row) => row.horseName === "Prom Knight");
  const flagged = boardEntries(board.data).find((row) => row.horseName === "False Flag");
  assert.equal(kigali.ownBlackType, true);
  assert.match(String(kigali.ownBlackTypeText), /Autumn Stakes/);
  assert.equal(knight.damBlackType, true);
  assert.match(String(knight.damBlackTypeText || knight.firstDamText), /Queen Stakes/);
  assert.equal(flagged.ownBlackType, true);
  assert.equal(flagged.damBlackType, true);
  assert.equal(flagged.ownBlackTypeText, null);
});

test("garbled sale text, duplicate race lines, and sex/age stay stable", async () => {
  game.clearClaimBoardCache();
  await card("fair", soon, 4, { track: "Fair Grounds", raceClass: "CLAIMING / CLAIMING", conditions: "CLAIMING / CLAIMING", claiming: "$10,000" });
  await entry("fair", soon, 4, { name: "Lylah Renee", sex: "mare", age: 4, sire: "Sale Sire", dam: "Sale Dam" });
  await db.query(
    `insert into claim_game_value_reports (source_key, title) values ($1, 'Polish report')`,
    ["d".repeat(64)],
  );
  const report = (await db.query("select id from claim_game_value_reports where title = 'Polish report'")).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price, sire, dam, sex, age, pedigree_line, own_black_type_text, first_dam)
     values ($1, 'lylah-renee', 'Lylah Renee', '$10k-$24k', 1, 'Fair Grounds', $2, 4, 10000, 'Sale Sire', 'Sale Dam', 'filly', 4, $3, $4, $5::jsonb)`,
    [
      report,
      soon,
      "Sale Dam DAM \u008095,600",
      "Won the Test Stakes",
      JSON.stringify({ dam_name: "Sale Dam", dam_black_type_confirmed: true, dam_black_type_text: "Dam won the Queen Stakes", catalog_dam_notes: "DAM \u008095,600 ArqBre'19: \u0080120,000" }),
    ],
  );

  const first = await call("/api/claim-game/board?search=Lylah%20Renee&limit=20");
  const second = await call("/api/claim-game/board?search=Lylah%20Renee&limit=20");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const a = boardEntries(first.data).find((row) => row.horseName === "Lylah Renee");
  const b = boardEntries(second.data).find((row) => row.horseName === "Lylah Renee");
  assert.equal(a.sex, "filly");
  assert.equal(b.sex, "filly");
  assert.equal(a.sexLabel, "Filly");
  assert.equal(a.sexAgeLabel, "Filly — 4yo");
  assert.equal(b.sexAgeLabel, a.sexAgeLabel);
  assert.doesNotMatch(String(a.raceType || ""), /CLAIMING\s*\/\s*CLAIMING/i);
  assert.match(String(a.pedigree || a.ownBlackTypeText || ""), /€|Test Stakes/);
  const blob = JSON.stringify(a);
  assert.equal(blob.includes("\u0080"), false);
  assert.equal(blob.includes("€") || /Test Stakes/.test(blob), true);
});

test("a refreshed Claim Game board still answers from the last good cache", async () => {
  game.clearClaimBoardCache();
  await card("delta", soon, 2, { track: "Delta Downs", raceClass: "Claiming $6,000", claiming: "$6,000" });
  await entry("delta", soon, 2, { name: "Cache Horse", sex: "filly", age: 3, sire: "Cache Sire", dam: "Cache Dam" });

  const warm = await call("/api/claim-game/board?limit=20");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  assert.equal(boardEntries(warm.data).some((row) => row.horseName === "Cache Horse"), true);

  game.refreshClaimBoardCache();
  let delayed = 0;
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table === "formfav_cards" || table === "formfav_entries") {
      const originalSelect = query.select.bind(query);
      query.select = (...args) => {
        delayed += 1;
        return originalSelect(...args);
      };
    }
    return query;
  };
  try {
    const reload = await call("/api/claim-game/board?tab=entries&limit=15&offset=0");
    const page = await call("/api/claim-game/board?limit=15&offset=15");
    assert.equal(reload.status, 200, JSON.stringify(reload.data));
    assert.equal(page.status, 200, JSON.stringify(page.data));
    assert.equal(reload.ms < 2000, true, "stale board reload took " + reload.ms + "ms");
    assert.equal(page.ms < 2000, true, "stale board page took " + page.ms + "ms");
    assert.equal(boardEntries(reload.data).some((row) => row.horseName === "Cache Horse"), true);
  } finally {
    supabase.from = originalFrom;
  }
});
