// Warm Claim Game reads stay on the snapshot, picks fall back to stale,
// filters stop at the budget, and card payloads keep one dam line and one auction row.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, unlinkSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.CLAIM_BOARD_CACHE = "on";
process.env.CLAIM_BOARD_SNAPSHOT = "on";
process.env.USER_CACHE = "on";
process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
const snapshotDir = mkdtempSync(join(tmpdir(), "claim-warm-budget-"));
process.env.CLAIM_BOARD_SNAPSHOT_PATH = join(snapshotDir, "board.json");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");
const format = require("../dist/lib/claimGameFormat");
const cache = require("../dist/lib/userCache");
const snapshot = require("../dist/lib/claimGameSnapshot");
const trainers = require("../dist/lib/claimGameTrackTrainers");
const value = require("../dist/lib/claimGameValue");

const jay = "e5555555-5555-4555-8555-555555555555";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 1);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-warm-budget@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [
    jay, "jay-warm-budget@example.test", "Jay", "Admin",
  ]);
  admin = auth.createSession({
    id: jay,
    username: "jay-warm-budget@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-warm-budget@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.holdClaimBoardPresent(null);
  game.holdClaimBoardBuild(null);
  game.setClaimFilterBudgetForTest(null);
  game.clearClaimBoardCache();
  picks.clearClaimPicksMemory();
  trainers.holdTrackTrainers(null);
  trainers.clearTrackTrainerCache();
  cache.clearUserCache();
  snapshot.clearClaimBoardSnapshotMemory();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
  rmSync(snapshotDir, { recursive: true, force: true });
});

async function call(path) {
  const started = Date.now();
  const response = await fetch(origin + path, {
    headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" },
  });
  return { status: response.status, data: await response.json(), ms: Date.now() - started };
}

function boardEntries(board) {
  return [...(board.entries || []), ...((board.valueTiers || []).flatMap((tier) => tier.entries || []))];
}

async function seedBoard(count = 2) {
  game.clearClaimBoardCache();
  value.clearValueBoardCache();
  picks.clearClaimPicksMemory();
  cache.clearUserCache();
  snapshot.clearClaimBoardSnapshotMemory();
  try { unlinkSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH); } catch {}
  try { unlinkSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH.replace(/\.json$/, "-picks.json")); } catch {}
  await db.query("delete from claim_game_watchlist");
  await db.query("delete from claim_game_value_entries");
  await db.query("delete from claim_game_value_reports");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, conditions, claiming, country, status)
     values ('gallops', $1, 'oaklawn-park', 5, 'Oaklawn Park', 'Claiming $10,000', 'Horses', '$10,000', 'us', 'open')`,
    [soon],
  );
  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Warm budget report') returning id",
    ["c".repeat(64)],
  )).rows[0].id;
  for (let index = 0; index < count; index += 1) {
    const name = index === 0 ? "Promise Me Amelody" : index === 1 ? "Raging Current" : "Budget Horse " + index;
    const key = name.toLowerCase().replace(/\s+/g, "-");
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
       values ('gallops', $1, 'oaklawn-park', 5, $2, $3, 'filly', 4, 'Bolt D''Oro', 'Acqua Fresh', false)`,
      [soon, "gallops|" + key, name],
    );
    await db.query(
      `insert into claim_game_value_entries (
         report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price,
         sire, dam, sex, age, record_text, earnings_usd, sales_history, why_value, first_dam
       ) values (
         $1, $2, $3, '$10k-$24k', $4, 'Oaklawn Park', $5, 5, 10000,
         'Bolt D''Oro', 'Acqua Fresh', 'filly', 4, '12 sts: 3-2-1', 411622, $6::jsonb,
         'Sold SARAUG''24 $230K.', $7::jsonb
       )`,
      [
        report, key, name, index + 1, soon,
        JSON.stringify({
          sales_pq: "SARAUG'24 $230K",
          catalog_sales: "{'sale': 'New York Bred Yearlings', 'hip': '373', 'date': '2024-08-11', 'price': 'not shown', 'source': 'https://example.test/373'}",
          max_sale_price_usd: 230000,
        }),
        JSON.stringify({
          dam_name: "Acqua Fresh",
          dam_black_type_confirmed: true,
          dam_black_type_text: "At 3: 1st GP Seleccion(Uru-G1)",
        }),
      ],
    );
  }
  const counted = await db.query("select count(*)::int as n from claim_game_value_entries");
  if (counted.rows[0].n !== count) throw new Error("seeded " + counted.rows[0].n + " value rows, expected " + count);
}

test("auction rows keep one sale per source and the first-dam line is labeled once", () => {
  const promise = {
    salesPq: "SARAUG'24 $230K",
    catalogSales: "{'sale': 'New York Bred Yearlings', 'hip': '373', 'date': '2024-08-11', 'price': 'not shown'}",
    maxSalePriceUsd: 230000,
  };
  const raging = {
    salesPq: "OBSAPR'25 $190K",
    catalogSales: "{'sale': 'Keeneland k424', 'hip': '211', 'date': 'January 2024', 'price': 'not shown'}",
    maxSalePriceUsd: 190000,
  };
  const promiseRows = format.auctionSaleRows(promise);
  assert.equal(promiseRows.length, 1);
  assert.equal(promiseRows[0].hip, "373");
  assert.equal(promiseRows[0].price, "$230K");
  assert.equal(promiseRows[0].name, "New York Bred Yearlings");
  assert.equal(format.salesHistoryTextFor(promise), promiseRows[0].text);
  assert.equal(format.salesHistoryTextFor(promise).includes(";"), false);
  const ragingRows = format.auctionSaleRows(raging);
  assert.equal(ragingRows.length, 2);
  assert.equal(ragingRows.some((row) => row.hip === "211" && /Keeneland/.test(row.name || "")), true);
  assert.equal(ragingRows.some((row) => row.price === "$190K" && /OBSAPR'25/.test(row.name || row.text)), true);
  assert.equal(new Set(ragingRows.map((row) => row.text)).size, 2);
  assert.equal(format.salesHistoryTextFor(raging).split(";").length, 2);
  const sharedHip = format.auctionSaleRows({
    salesPq: "Fasig-Tipton July 2024 · Hip 12 · $120,000; Barretts January 2025 · Hip 12 · $50,000",
  });
  assert.equal(sharedHip.length, 2);
  assert.equal(format.salesHistoryTextFor({
    salesPq: "Fasig-Tipton July 2024 · Hip 12 · $120,000; Barretts January 2025 · Hip 12 · $50,000",
  }).split(";").length, 2);
  const sameMonth = format.auctionSaleRows({
    salesPq: "Keeneland September 2024 · Hip 12; Keeneland September 2024 · Hip 99",
  });
  assert.equal(sameMonth.length, 2);
  assert.equal(format.salesHistoryTextFor({
    salesPq: "Keeneland September 2024 · Hip 12; Keeneland September 2024 · Hip 99",
  }).split(";").length, 2);
  assert.equal(format.firstDamLine("At 3: 1st GP Seleccion", "Acqua Fresh"), "First dam (Acqua Fresh): At 3: 1st GP Seleccion");
});

test("warm board is not slower than the cold snapshot read", async () => {
  await seedBoard(80);
  game.clearClaimBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  const cold = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(cold.status, 200, JSON.stringify(cold.data));
  const warm = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  assert.equal(warm.ms <= Math.max(cold.ms, 800), true, `warm ${warm.ms}ms cold ${cold.ms}ms`);
  assert.equal(warm.ms < 800 || warm.ms <= cold.ms, true, `warm board took ${warm.ms}ms`);
  console.log(`[claim-game] latency cold=${cold.ms}ms warm=${warm.ms}ms horses=80`);
});

test("picks serve the previous snapshot instead of 503 when rebuild is held", async () => {
  await seedBoard(2);
  const warm = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  await new Promise((resolve) => setTimeout(resolve, 40));
  picks.clearClaimPicksMemory();
  game.clearClaimBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  let release;
  game.holdClaimBoardBuild(new Promise((resolve) => { release = resolve; }));
  try {
    const stale = await call("/api/claim-game/picks?limit=20&window=week");
    assert.equal(stale.status, 200, JSON.stringify(stale.data));
    assert.notEqual(stale.data.code, "claim_game_unavailable");
    assert.equal(Array.isArray(stale.data.picks), true);
  } finally {
    release();
    game.holdClaimBoardBuild(null);
  }
});

test("a filter that hits the budget returns partial data", async () => {
  await seedBoard(40);
  const warm = await call("/api/claim-game/board?days=14&limit=15");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  game.clearClaimBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  game.setClaimFilterBudgetForTest(0);
  try {
    const filtered = await call("/api/claim-game/board?days=14&limit=15&signal=dam");
    assert.equal(filtered.status, 200, JSON.stringify(filtered.data));
    assert.equal(filtered.ms < 2500, true, `filter took ${filtered.ms}ms`);
    assert.equal(filtered.data.partial, true);
  } finally {
    game.setClaimFilterBudgetForTest(null);
  }
});

test("track-trainers returns within the budget when the rebuild is held", async () => {
  trainers.clearTrackTrainerCache();
  let release;
  trainers.holdTrackTrainers(new Promise((resolve) => { release = resolve; }));
  try {
    const listed = await call("/api/claim-game/track-trainers?track=Gulfstream%20Park");
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    assert.equal(listed.ms < 3500, true, `track trainers took ${listed.ms}ms`);
    assert.equal(listed.data.stale === true || listed.data.unavailable === true, true);
  } finally {
    release();
    trainers.holdTrackTrainers(null);
  }
});

test("dam-filtered cards show the first-dam line once and one auction row per sale", async () => {
  await seedBoard(2);
  process.env.CLAIM_BOARD_SNAPSHOT = "off";
  let board;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    game.clearClaimBoardCache();
    board = await call("/api/claim-game/board?days=14&limit=50&signal=dam");
    if (boardEntries(board.data).some((row) => row.horseName === "Promise Me Amelody")) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  process.env.CLAIM_BOARD_SNAPSHOT = "on";
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const horse = boardEntries(board.data).find((row) => row.horseName === "Promise Me Amelody");
  assert.ok(horse, JSON.stringify(board.data.entries));
  assert.match(String(horse.firstDamLine || ""), /First dam \(Acqua Fresh\)/);
  assert.match(String(horse.firstDamText || ""), /1st GP Seleccion/);
  assert.match(String(horse.damBlackTypeText || ""), /1st GP Seleccion/);
  assert.equal(String(horse.firstDamText || "").includes("First dam"), false);
  assert.match(String(horse.salesHistoryText || ""), /\$230K/);
  assert.match(String(horse.salesHistory?.salesPq || ""), /SARAUG'24/);
  assert.match(String(horse.salesHistory?.catalogSales || ""), /Hip 373/);
  assert.equal(String(horse.blackTypeNotes || "").includes("1st GP Seleccion"), false);
  assert.equal(Array.isArray(horse.auctionRows), true);
  assert.equal(horse.auctionRows.length, 1);
  assert.equal(horse.auctionRows[0].price, "$230K");
  assert.equal(horse.auctionRows[0].hip, "373");
  assert.equal(String(horse.salesHistoryText || "").includes(";"), false);
  assert.match(String(horse.salesHistoryText || ""), /\$230K/);
});
