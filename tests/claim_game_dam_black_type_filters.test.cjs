const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.USER_CACHE = "on";
process.env.CLAIM_BOARD_CACHE = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const pedigree = require("../dist/lib/claimPedigreeEnrich");
const cache = require("../dist/lib/userCache");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 3);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-dam-filter@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-dam-filter@example.test", "Jay", "Admin"]);
  admin = auth.createSession({
    id: jay,
    username: "jay-dam-filter@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-dam-filter@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
  delete process.env.USER_CACHE;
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
  const entries = [];
  for (const entry of [...listed, ...valued, ...rest]) {
    if (!entry?.horseName || seen.has(entry.horseName)) continue;
    seen.add(entry.horseName);
    entries.push(entry);
  }
  return entries;
}

function boardNames(board) {
  return boardEntries(board).map((entry) => entry.horseName);
}

function assertCountsMatch(board, label) {
  assert.equal(board.total, board.count, `${label} total/count`);
  assert.equal(board.total, board.totalCount, `${label} total/totalCount`);
  assert.equal(board.total, board.totalEntries, `${label} total/totalEntries`);
}

function assertFlagsMatchReasons(entry) {
  const reasons = entry.matchReasons || [];
  assert.equal(reasons.includes("Own black type"), entry.ownBlackType === true, `${entry.horseName} own flag/reason`);
  assert.equal(reasons.includes("1st-dam black type"), entry.damBlackType === true, `${entry.horseName} dam flag/reason`);
}

async function seedBoard() {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  pedigree.clearClaimPedigreeCache();
  await db.query("delete from formfav_starts");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_races");
  await db.query("delete from formfav_horses");
  await db.query("delete from claim_game_pedigree_cache");
  await db.query("delete from claim_game_horse_black_type");

  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, conditions, claiming, country, status)
     values
       ('gallops', $1, 'gulfstream', 1, 'Gulfstream Park', 'Claiming $10,000', 'Fillies & Mares | 3 Year Olds And Up', '$10,000', 'us', 'open'),
       ('gallops', $1, 'gulfstream', 2, 'Gulfstream Park', 'Allowance', 'Fillies & Mares | 3 Year Olds And Up', null, 'us', 'open'),
       ('gallops', $1, 'gulfstream', 3, 'Gulfstream Park', 'Claiming $8,000', 'Open | 3 Year Olds And Up', '$8,000', 'us', 'open')`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values
       ('gallops', $1, 'gulfstream', 1, 'gallops|cache dam filly', 'Cache Dam Filly', 'filly', 3, 'Cache Sire', 'Cache Stakes Dam', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|history dam mare', 'History Dam Mare', 'mare', 6, 'History Sire', 'History Stakes Dam (IRE)', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|own only filly', 'Own Only Filly', 'filly', 4, 'Own Sire', 'Plain Own Dam', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|plain claiming filly', 'Plain Claiming Filly', 'filly', 4, 'Plain Sire', 'Plain Dam', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|dam black gelding', 'Dam Black Gelding', 'gelding', 5, 'Geld Sire', 'Gelding Stakes Dam', false),
       ('gallops', $1, 'gulfstream', 2, 'gallops|allowance dam filly', 'Allowance Dam Filly', 'filly', 3, 'Allow Sire', 'Allow Stakes Dam', false),
       ('gallops', $1, 'gulfstream', 3, 'gallops|open dam mare', 'Open Dam Mare', 'mare', 5, 'Open Sire', 'Open Stakes Dam', false)`,
    [soon],
  );

  await db.query(
    `insert into claim_game_pedigree_cache (name_key, horse_name, sex, own_checked, own_black_type, own_black_type_text, source)
     values
       ('cache stakes dam', 'Cache Stakes Dam', 'mare', true, true, '1st Cache Stakes', 'gemini'),
       ('allow stakes dam', 'Allow Stakes Dam', 'mare', true, true, '2nd Allowance Oaks Stakes', 'gemini'),
       ('open stakes dam', 'Open Stakes Dam', 'mare', true, true, '1st Open Distaff Stakes', 'gemini'),
       ('gelding stakes dam', 'Gelding Stakes Dam', 'mare', true, true, '3rd Geld Stakes', 'gemini')`,
  );

  const historyDam = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|history stakes dam (ire)', 'gallops', 'History Stakes Dam (IRE)', '2019-08-01') returning id",
  )).rows[0];
  const ownHorse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|own only filly', 'gallops', 'Own Only Filly', '2026-11-21') returning id",
  )).rows[0];
  const damRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2019-08-01', 'gallops', 'saratoga', 'Saratoga', 'us', 9, 'Test Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  const ownRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-21', 'gallops', 'gulfstream', 'Gulfstream Park', 'us', 8, 'Autumn Days Stakes', 'Stakes', '1200m', 9) returning id",
  )).rows[0];
  await db.query(
    "insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 2), ($3, $4, 1)",
    [damRace.id, historyDam.id, ownRace.id, ownHorse.id],
  );
}

test("a dam cache row's own black type is first-dam black type for her foals", () => {
  pedigree.clearClaimPedigreeCache();
  pedigree.rememberHorsePedigree("Cache Stakes Dam", {
    sex: "mare",
    sire: "Cache Sire",
    dam: null,
    damSire: null,
    ownBlackType: true,
    ownBlackTypeText: "1st Cache Stakes",
    damBlackType: false,
    damBlackTypeText: null,
  });
  const fact = pedigree.pedigreeFactFor("Cache Dam Filly", "Cache Stakes Dam");
  assert.equal(fact?.damBlackType, true);
  assert.equal(fact?.damBlackTypeText, "1st Cache Stakes");
});

test("mares and fillies with 1st-dam black type match across any, claiming, and non-claiming counts", async () => {
  await seedBoard();

  const anyRace = await call("/api/claim-game/board?days=14&limit=50&sex=Mares%20%26%20Fillies&signal=dam_black_type");
  assert.equal(anyRace.status, 200, JSON.stringify(anyRace.data));
  assert.notEqual(anyRace.data.code, "claim_game_unavailable");
  assertCountsMatch(anyRace.data, "any");
  const anyNames = boardNames(anyRace.data);
  assert.equal(anyNames.includes("Cache Dam Filly"), true, anyNames.join(", "));
  assert.equal(anyNames.includes("History Dam Mare"), true, anyNames.join(", "));
  assert.equal(anyNames.includes("Allowance Dam Filly"), true, anyNames.join(", "));
  assert.equal(anyNames.includes("Open Dam Mare"), true, anyNames.join(", "));
  assert.equal(anyNames.includes("Own Only Filly"), false, anyNames.join(", "));
  assert.equal(anyNames.includes("Plain Claiming Filly"), false, anyNames.join(", "));
  assert.equal(anyNames.includes("Dam Black Gelding"), false, anyNames.join(", "));
  assert.equal(anyRace.data.total > 0, true, "mares and fillies with 1st-dam black type must not be zero");
  for (const entry of boardEntries(anyRace.data)) {
    assert.equal(entry.damBlackType, true, entry.horseName);
    assertFlagsMatchReasons(entry);
  }

  const claiming = await call("/api/claim-game/board?days=14&limit=50&sex=fm&claimingOnly=1&signal=1st-dam%20black%20type");
  assert.equal(claiming.status, 200, JSON.stringify(claiming.data));
  assertCountsMatch(claiming.data, "claiming");
  const claimingNames = boardNames(claiming.data);
  assert.equal(claimingNames.includes("Cache Dam Filly"), true, claimingNames.join(", "));
  assert.equal(claimingNames.includes("History Dam Mare"), true, claimingNames.join(", "));
  assert.equal(claimingNames.includes("Open Dam Mare"), true, claimingNames.join(", "));
  assert.equal(claimingNames.includes("Allowance Dam Filly"), false, claimingNames.join(", "));
  assert.equal(claiming.data.total > 0, true);

  const nonClaiming = await call("/api/claim-game/board?days=14&limit=50&sex=Mares%20%26%20Fillies&nonClaiming=1&signals=dam");
  assert.equal(nonClaiming.status, 200, JSON.stringify(nonClaiming.data));
  assertCountsMatch(nonClaiming.data, "non-claiming");
  const nonClaimingNames = boardNames(nonClaiming.data);
  assert.deepEqual(nonClaimingNames, ["Allowance Dam Filly"]);
  assert.equal(nonClaiming.data.total, 1);
  assert.equal(anyRace.data.total, claiming.data.total + nonClaiming.data.total);
});

test("own black type and 1st-dam black type stay OR when both signals are selected", async () => {
  await seedBoard();
  const combined = await call("/api/claim-game/board?days=14&limit=50&claimingOnly=1&sex=Mares%20%26%20Fillies&signals=own_black_type,dam_black_type");
  assert.equal(combined.status, 200, JSON.stringify(combined.data));
  assertCountsMatch(combined.data, "combined");
  const names = boardNames(combined.data);
  assert.equal(names.includes("Own Only Filly"), true, names.join(", "));
  assert.equal(names.includes("Cache Dam Filly"), true, names.join(", "));
  assert.equal(names.includes("History Dam Mare"), true, names.join(", "));
  assert.equal(names.includes("Plain Claiming Filly"), false, names.join(", "));
  assert.equal(names.includes("Dam Black Gelding"), false, names.join(", "));
  for (const entry of boardEntries(combined.data)) {
    assert.equal(entry.ownBlackType === true || entry.damBlackType === true, true, entry.horseName);
    assertFlagsMatchReasons(entry);
  }
});

test("status, filter counts, and filtered boards stay fast and available under concurrent reads", async () => {
  await seedBoard();
  const warmBoard = await call("/api/claim-game/board?days=14&limit=15");
  assert.equal(warmBoard.status, 200, JSON.stringify(warmBoard.data));

  cache.clearUserCache();
  const status = await call("/api/claim-game/status");
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.available, true);
  assert.equal(status.ms < 200, true, `status took ${status.ms}ms`);

  const paths = [
    "/api/claim-game/board?days=14&limit=1&summaryOnly=1&sex=fm&signal=dam",
    "/api/claim-game/board?days=14&limit=1&summaryOnly=1&sex=fm&claimingOnly=1&signal=dam",
    "/api/claim-game/board?days=14&limit=1&summaryOnly=1&sex=fm&nonClaiming=1&signal=dam",
    "/api/claim-game/board?days=14&limit=15&sex=fm&signal=dam_black_type",
    "/api/claim-game/status",
  ];
  const concurrent = await Promise.all(paths.flatMap((path) => [call(path), call(path), call(path)]));
  for (const result of concurrent) {
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.notEqual(result.data.code, "claim_game_unavailable");
    assert.equal(result.ms < 2000, true, `concurrent Claim Game read took ${result.ms}ms`);
  }
  const counts = concurrent.filter((result) => result.data.total != null);
  assert.equal(counts.some((result) => result.data.total > 0), true);
});
