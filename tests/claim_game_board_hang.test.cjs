// Signed-in /picks and /board must answer from a restored snapshot instead of
// waiting on a held rebuild or a hung career-row read.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync, unlinkSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.CLAIM_BOARD_CACHE = "on";
process.env.CLAIM_BOARD_SNAPSHOT = "on";
process.env.USER_CACHE = "on";
const snapshotDir = mkdtempSync(join(tmpdir(), "claim-board-hang-"));
process.env.CLAIM_BOARD_SNAPSHOT_PATH = join(snapshotDir, "board.json");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");
const cache = require("../dist/lib/userCache");
const value = require("../dist/lib/claimGameValue");
const snapshot = require("../dist/lib/claimGameSnapshot");
const comps = require("../dist/lib/claimSaleComps");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon, recent;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 1);
  recent = game.addDays(today, -6);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-board-hang@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-board-hang@example.test", "Jay", "Admin"]);
  admin = auth.createSession({
    id: jay,
    username: "jay-board-hang@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-board-hang@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.holdClaimBoardBuild(null);
  game.holdClaimCareerAttach(null);
  game.clearClaimBoardCache();
  cache.clearUserCache();
  value.clearValueBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
  rmSync(snapshotDir, { recursive: true, force: true });
  delete process.env.CLAIM_BOARD_CACHE;
  delete process.env.CLAIM_BOARD_SNAPSHOT;
  delete process.env.CLAIM_BOARD_SNAPSHOT_PATH;
  delete process.env.USER_CACHE;
});

async function call(path) {
  const started = Date.now();
  const response = await fetch(origin + path, {
    headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" },
  });
  return { status: response.status, data: await response.json(), ms: Date.now() - started };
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

async function seedHangBoard() {
  game.holdClaimBoardBuild(null);
  game.holdClaimCareerAttach(null);
  game.clearClaimBoardCache();
  picks.forgetClaimPicks(jay);
  cache.clearUserCache();
  value.clearValueBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  if (existsSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH)) unlinkSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH);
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
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values ('gallops', $1, 'oaklawn-park', 5, 'gallops|chiringo', 'Chiringo', 'horse', 6, 'Bolt D''Oro', 'Street Love', false)`,
    [soon],
  );
  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Hang restore report') returning id",
    ["f".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (
       report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price,
       sire, dam, sex, age, record_text, earnings_usd, sales_history, why_value
     ) values (
       $1, 'chiringo-old', 'Chiringo', '$10k-$24k', 1, 'Oaklawn Park', $2, 10, 12500,
       'Bolt D''Oro', 'Street Love', 'entire horse', 6, '22 sts: 6-4-3', 411622, $3::jsonb,
       'Sold OBSMAR''22 $260K. Career earnings $411,622.'
     )`,
    [report, recent, JSON.stringify({ sales_pq: "OBSMAR'22 $260K", catalog_sales: null, max_sale_price_usd: 260000, sources: [] })],
  );
}

async function writeVersion1Snapshot() {
  const warm = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  const path = process.env.CLAIM_BOARD_SNAPSHOT_PATH;
  const started = Date.now();
  while (!existsSync(path) && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const saved = snapshot.readClaimBoardSnapshot()
    ?? (existsSync(path) ? JSON.parse(require("node:fs").readFileSync(path, "utf8")) : null);
  assert.ok(saved && Array.isArray(saved.entries) && saved.entries.length > 0, "warm board did not save a snapshot");
  writeFileSync(path, JSON.stringify({ ...saved, version: 1 }));
  game.clearClaimBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
}

test("sire sale comps stay indexed so a full career scan is not repeated per horse", () => {
  const rows = [
    { horse_name: "Demo Kin", sire: "Demarchelier", sales_history: { sales_pq: "OBSAPR'24 $40K", max_sale_price_usd: 40000 } },
    { horse_name: "Lylah Renee", sire: "Demarchelier", sales_history: { sales_pq: null, max_sale_price_usd: null } },
    { horse_name: "Other", sire: "Tapiture", sales_history: { sales_pq: "FTKOCT'23 $18K", max_sale_price_usd: 18000 } },
  ];
  const first = comps.collectSireSaleComps("Demarchelier", "Lylah Renee", rows);
  const second = comps.collectSireSaleComps("Demarchelier", "Lylah Renee", rows);
  assert.equal(first.length >= 1, true, JSON.stringify(first));
  assert.equal(first[0].priceUsd, 40000);
  assert.deepEqual(second, first);
});

test("a version 1 snapshot answers signed-in picks and board while rebuild is held", async () => {
  await seedHangBoard();
  await writeVersion1Snapshot();

  let release;
  game.holdClaimBoardBuild(new Promise((resolve) => { release = resolve; }));
  try {
    const started = Date.now();
    const [board, weekly] = await Promise.all([
      call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest"),
      call("/api/claim-game/picks?limit=20&allowedSexes=colt_horse%2Cfilly_mare&window=today"),
    ]);
    const elapsed = Date.now() - started;
    assert.equal(board.status, 200, JSON.stringify(board.data));
    assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
    assert.equal(elapsed < 2000, true, `held rebuild blocked picks/board for ${elapsed}ms`);
    assert.equal(board.ms < 2000, true, `board took ${board.ms}ms`);
    assert.equal(weekly.ms < 2000, true, `picks took ${weekly.ms}ms`);
    assert.equal(boardEntries(board.data).some((row) => row.horseName === "Chiringo"), true);
  } finally {
    release();
    game.holdClaimBoardBuild(null);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

test("a hung career-row read still lets picks and board answer from the restored snapshot", async () => {
  await seedHangBoard();
  await writeVersion1Snapshot();
  let release;
  game.holdClaimCareerAttach(new Promise((resolve) => { release = resolve; }));
  try {
    const started = Date.now();
    const [board, weekly] = await Promise.all([
      call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest"),
      call("/api/claim-game/picks?limit=20&window=week"),
    ]);
    const elapsed = Date.now() - started;
    assert.equal(board.status, 200, JSON.stringify(board.data));
    assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
    assert.equal(elapsed < 7000, true, `hung career read blocked picks/board for ${elapsed}ms`);
    assert.equal(boardEntries(board.data).some((row) => row.horseName === "Chiringo"), true);
  } finally {
    release();
    game.holdClaimCareerAttach(null);
  }
});

test("warm signed-in picks and board stay under two seconds", async () => {
  await seedHangBoard();
  const warmBoard = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  const warmPicks = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(warmBoard.status, 200, JSON.stringify(warmBoard.data));
  assert.equal(warmPicks.status, 200, JSON.stringify(warmPicks.data));

  const board = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  const weekly = await call("/api/claim-game/picks?limit=20&allowedSexes=colt_horse%2Cfilly_mare&window=today");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
  assert.equal(board.ms < 2000, true, `warm board took ${board.ms}ms`);
  assert.equal(weekly.ms < 2000, true, `warm picks took ${weekly.ms}ms`);
});
