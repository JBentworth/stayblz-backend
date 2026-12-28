// Live Claim Game board scores, optional-claim filters, carried career facts, and $NNK sale parsing.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.CLAIM_BOARD_CACHE = "on";
process.env.USER_CACHE = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");
const cache = require("../dist/lib/userCache");
const comps = require("../dist/lib/claimSaleComps");
const value = require("../dist/lib/claimGameValue");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon, recent;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  recent = game.addDays(today, -6);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-live-score@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-live-score@example.test", "Jay", "Admin"]);
  admin = auth.createSession({
    id: jay,
    username: "jay-live-score@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-live-score@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  value.clearValueBoardCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}

function boardEntries(board) {
  const listed = board.entries || [];
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  const byName = new Map();
  for (const entry of [...listed, ...valued, ...rest]) {
    if (entry?.horseName && !byName.has(entry.horseName)) byName.set(entry.horseName, entry);
  }
  return [...byName.values()];
}

function findBoard(board, horseName) {
  return boardEntries(board).find((entry) => entry.horseName === horseName) || null;
}

async function seedBoard() {
  game.clearClaimBoardCache();
  picks.forgetClaimPicks(jay);
  cache.clearUserCache();
  value.clearValueBoardCache();
  await db.query("delete from claim_game_watchlist");
  await db.query("delete from claim_game_value_entries");
  await db.query("delete from claim_game_value_reports");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");

  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, conditions, claiming, country, status)
     values
       ('gallops', $1, 'gulfstream', 1, 'Gulfstream Park', 'Claiming $16,000', 'Fillies', '$16,000', 'us', 'open'),
       ('gallops', $1, 'gulfstream', 2, 'Gulfstream Park', 'Optional Claiming $20,000', 'Fillies', '$20,000', 'us', 'open')`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values
       ('gallops', $1, 'gulfstream', 1, 'gallops|chiringo', 'Chiringo', 'horse', 5, 'Sire A', 'Dam A', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|plain runner', 'Plain Runner', 'filly', 4, 'Sire E', 'Plain Dam', false),
       ('gallops', $1, 'gulfstream', 2, 'gallops|optional kid', 'Optional Kid', 'filly', 3, 'Sire B', 'Dam B', false)`,
    [soon],
  );

  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Career facts report') returning id",
    ["d".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (
       report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price,
       sire, dam, sex, age, record_text, earnings_usd, sales_history, why_value, own_black_type_confirmed, own_black_type_text
     ) values (
       $1, 'chiringo-old', 'Chiringo', '$10k-$24k', 1, 'Tampa Bay Downs', $2, 4, 12500,
       'Sire A', 'Dam A', 'horse', 5, '18 sts: 4-3-2', 411622, $3::jsonb,
       'Sold OBSMAR''22 $260K. Career earnings $411,622.', true, 'At 3: 1st Example Stakes'
     )`,
    [report, recent, JSON.stringify({ sales_pq: "OBSMAR'22 $260K", catalog_sales: null, max_sale_price_usd: null, sources: [] })],
  );
}

test("sale parser reads $NNK, $N.NM, commas, and mixed catalog lines", () => {
  assert.equal(comps.parseClaimSaleUsd("OBSMAR'22 $260K"), 260000);
  assert.equal(comps.parseClaimSaleUsd("KEESEP'18 $275K; FTKHRA'21 $180K"), 275000);
  assert.equal(comps.parseClaimSaleUsd("$1.25M"), 1250000);
  assert.equal(comps.parseClaimSaleUsd("$45,000"), 45000);
  assert.equal(comps.parseClaimSaleUsd("$85k"), 85000);
  assert.equal(comps.parseClaimMoney("$260K"), 260000);
  assert.equal(comps.parseClaimMoney("1.25M"), 1250000);
  assert.equal(comps.maxClaimSaleUsd({ salesPq: "OBSMAR'22 $260K" }), 260000);
});

test("board rows carry stayblzScore and honor minScore plus optional claiming filters", async () => {
  await seedBoard();
  const parsed = game.filtersFromQuery({ minScore: "40", optionalClaiming: "straight", limit: "15" });
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.minScore, 40);
  assert.equal(parsed.optionalClaiming, "exclude");
  assert.equal(game.filtersFromQuery({ optionalOnly: "1" }).optionalClaiming, "only");
  assert.equal(game.filtersFromQuery({ excludeOptional: "true" }).optionalClaiming, "exclude");
  assert.equal(game.filtersFromQuery({ optionalClaiming: "optional" }).optionalClaiming, "only");
  assert.equal(game.filtersFromQuery({ minScore: "101" }).code, "min_score_invalid");

  const board = await call("/api/claim-game/board?days=14&limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const rows = board.data.entries || [];
  assert.equal(rows.length >= 3, true, JSON.stringify(rows.map((row) => row.horseName)));
  for (const row of rows) {
    assert.equal(Number.isInteger(row.stayblzScore), true, JSON.stringify(row));
    assert.equal(row.stayblzScore >= 0 && row.stayblzScore <= 100, true);
    assert.equal(row.pickCard, undefined);
  }

  const scores = rows.map((row) => row.stayblzScore);
  const floor = Math.min(...scores);
  const ceil = Math.max(...scores);
  const minScore = Math.min(100, floor + (ceil > floor ? 1 : 0));
  const filtered = await call(`/api/claim-game/board?days=14&limit=15&offset=0&minScore=${minScore}`);
  assert.equal(filtered.status, 200, JSON.stringify(filtered.data));
  const expected = rows.filter((row) => row.stayblzScore >= minScore);
  assert.equal(filtered.data.total, expected.length);
  for (const row of filtered.data.entries || []) {
    assert.equal(row.stayblzScore >= minScore, true, JSON.stringify(row));
  }

  const straight = await call("/api/claim-game/board?days=14&limit=50&optionalClaiming=straight");
  assert.equal(straight.status, 200, JSON.stringify(straight.data));
  const straightNames = boardEntries(straight.data).map((entry) => entry.horseName);
  assert.equal(straightNames.includes("Optional Kid"), false, straightNames.join(", "));
  assert.equal(straightNames.includes("Chiringo"), true, straightNames.join(", "));

  const only = await call("/api/claim-game/board?days=14&limit=50&optionalOnly=1");
  const onlyNames = boardEntries(only.data).map((entry) => entry.horseName);
  assert.equal(onlyNames.includes("Optional Kid"), true, onlyNames.join(", "));
  assert.equal(onlyNames.includes("Chiringo"), false, onlyNames.join(", "));

  const excluded = await call("/api/claim-game/board?days=14&limit=50&excludeOptional=true");
  assert.equal(boardEntries(excluded.data).some((entry) => entry.horseName === "Optional Kid"), false);
});

test("recent career facts fill upcoming picks, board, and My Targets", async () => {
  await seedBoard();
  const board = await call("/api/claim-game/board?days=14&limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const chiringo = findBoard(board.data, "Chiringo");
  assert.ok(chiringo, JSON.stringify(board.data).slice(0, 800));
  assert.equal(chiringo.raceDate, soon);
  assert.equal(chiringo.claimingPrice, 16000);
  assert.equal(chiringo.salesHistory?.salesPq, "OBSMAR'22 $260K");
  assert.equal(chiringo.salesHistory?.maxSalePriceUsd, 260000);
  assert.equal(chiringo.value?.earningsUsd, 411622);
  assert.ok(chiringo.commercialValueEstimate, JSON.stringify(chiringo.commercialValueEstimate));

  const weekly = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
  const pick = (weekly.data.picks || []).find((row) => row.horseName === "Chiringo");
  assert.ok(pick, JSON.stringify(weekly.data).slice(0, 800));
  assert.equal(pick.salePriceUsd, 260000);
  assert.equal(pick.compCount > 0, true);
  assert.ok(pick.commercialValueEstimate, JSON.stringify(pick.commercialValueEstimate));
  assert.notEqual(pick.commercialValueEstimate, null);

  const watched = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: {
      horseName: "Chiringo",
      raceDate: soon,
      trackName: "Gulfstream Park",
      raceNumber: 1,
      claimingPrice: 16000,
    },
  });
  assert.equal(watched.status, 201, JSON.stringify(watched.data));
  const targets = await call("/api/claim-game/targets");
  assert.equal(targets.status, 200, JSON.stringify(targets.data));
  const target = (targets.data.items || []).find((row) => row.horseName === "Chiringo");
  assert.ok(target, JSON.stringify(targets.data));
  assert.equal(target.salePriceUsd, 260000);
  assert.ok(target.commercialValueEstimate, JSON.stringify(target.commercialValueEstimate));
});
