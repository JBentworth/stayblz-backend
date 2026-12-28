// Stale Claim Game disk snapshots and career-fact comps for live board horses.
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
const snapshotDir = mkdtempSync(join(tmpdir(), "claim-career-snapshot-"));
process.env.CLAIM_BOARD_SNAPSHOT_PATH = join(snapshotDir, "board.json");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");
const cache = require("../dist/lib/userCache");
const comps = require("../dist/lib/claimSaleComps");
const value = require("../dist/lib/claimGameValue");
const snapshot = require("../dist/lib/claimGameSnapshot");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon, recent;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 1);
  recent = game.addDays(today, -6);
  // Fixtures are dated Utah today, but a start with no post time stays on the board only through its
  // track's local racing day. From Eastern midnight (05:00 UTC in winter) until Utah midnight (07:00 UTC), Eastern
  // tracks are already on the next day, so pin the board clock to midday Utah time on that same date.
  game.setClaimGameNow(new Date(today + "T19:00:00Z"));
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-career-snapshot@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-career-snapshot@example.test", "Jay", "Admin"]);
  admin = auth.createSession({
    id: jay,
    username: "jay-career-snapshot@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-career-snapshot@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.setClaimGameNow(null);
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

function stalePickCard() {
  return {
    stayblzScore: 61,
    overallScore: 61,
    scoreBreakdown: { factorsTotalCount: 7, factors: [], factorsAvailableCount: 3 },
    commercialValueEstimate: null,
    sireStudFeeCents: null,
  };
}

async function seedCareerBoard() {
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
     values
       ('gallops', $1, 'oaklawn-park', 5, 'Oaklawn Park', 'Claiming $10,000', 'Horses', '$10,000', 'us', 'open'),
       ('gallops', $1, 'belmont-park', 7, 'Belmont Park', 'Claiming $50,000', 'Open', '$50,000', 'us', 'open'),
       ('gallops', $2, 'oaklawn-park', 6, 'Oaklawn Park', 'Claiming $12,500', 'Fillies', '$12,500', 'us', 'open'),
       ('gallops', $2, 'camarero-race-track', 4, 'Camarero Race Track', 'Claiming $8,000', 'Fillies', '$8,000', 'us', 'open')`,
    [game.addDays(today, 1), today],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values
       ('gallops', $1, 'oaklawn-park', 5, 'gallops|chiringo', 'Chiringo', 'horse', 6, 'Bolt D''Oro', 'Street Love', false),
       ('gallops', $1, 'belmont-park', 7, 'gallops|ocean atlantique', 'Ocean Atlantique', 'gelding', 9, 'American Pharoah', 'Tare Green', false),
       ('gallops', $2, 'oaklawn-park', 6, 'gallops|lylah renee', 'Lylah Renee', 'mare', 4, 'Demarchelier', 'Shelbi Renee', false),
       ('gallops', $2, 'camarero-race-track', 4, 'gallops|skull my love', 'Skull My Love', 'filly', 4, 'Tapiture', 'Love Tap', false)`,
    [game.addDays(today, 1), today],
  );

  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Career snapshot report') returning id",
    ["e".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (
       report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price,
       sire, dam, sex, age, record_text, earnings_usd, sales_history, why_value
     ) values
       ($1, 'chiringo-old', 'Chiringo', '$10k-$24k', 1, 'Oaklawn Park', $2, 10, 12500,
        'Bolt D''Oro', 'Street Love', 'entire horse', 6, '22 sts: 6-4-3', 411622, $3::jsonb,
        'Sold OBSMAR''22 $260K. Career earnings $411,622.'),
       ($1, 'ocean-old', 'Ocean Atlantique', '$10k-$24k', 2, 'Belmont Park', $2, 5, 12500,
        'American Pharoah', 'Tare Green', 'gelding', 9, '40 sts: 8-7-6', 755615, $4::jsonb,
        'Sold KEESEP''18 $275K; FTKHRA''21 $180K.'),
       ($1, 'lylah-old', 'Lylah Renee', '$10k-$24k', 3, 'Oaklawn Park', $2, 8, 12500,
        'Demarchelier', 'Shelbi Renee', 'mare', 4, '12 sts: 3-2-1', 66583, $5::jsonb,
        'Career earnings $66,583.'),
       ($1, 'skull-old', 'Skull My Love', '$10k-$24k', 4, 'Camarero', $2, 1, 20000,
        'Tapiture', 'Love Tap', 'filly', 4, '9 sts: 2-1-1', 23646, $5::jsonb,
        'Career earnings $23,646.'),
       ($1, 'demo-sib', 'Demo Kin', '$10k-$24k', 5, 'Oaklawn Park', $2, 3, 16000,
        'Demarchelier', 'Other Dam', 'filly', 3, '6 sts: 1-1-0', 18000, $6::jsonb,
        'Sold OBSAPR''24 $40K.'),
       ($1, 'tap-sib', 'Tap Kin', '$10k-$24k', 6, 'Camarero', $2, 2, 8000,
        'Tapiture', 'Tap Dam', 'filly', 3, '5 sts: 1-0-1', 9000, $7::jsonb,
        'Sold FTKOCT''23 $18K.')`,
    [
      report,
      recent,
      JSON.stringify({ sales_pq: "OBSMAR'22 $260K", catalog_sales: null, max_sale_price_usd: 260000, sources: [] }),
      JSON.stringify({ sales_pq: "KEESEP'18 $275K; FTKHRA'21 $180K", catalog_sales: null, max_sale_price_usd: 275000, sources: [] }),
      JSON.stringify({ sales_pq: null, catalog_sales: null, max_sale_price_usd: null, sources: [] }),
      JSON.stringify({ sales_pq: "OBSAPR'24 $40K", catalog_sales: null, max_sale_price_usd: 40000, sources: [] }),
      JSON.stringify({ sales_pq: "FTKOCT'23 $18K", catalog_sales: null, max_sale_price_usd: 18000, sources: [] }),
    ],
  );
}

function assertSaleHorse(row, horseName, salesText, minComps, earnings) {
  assert.ok(row, horseName + " missing");
  assert.equal(row.salesHistoryText, salesText, JSON.stringify(row));
  assert.equal(row.earningsUsd, earnings, JSON.stringify(row));
  assert.equal(row.compCount >= minComps, true, JSON.stringify(row.comps));
  assert.equal(Array.isArray(row.comps) && row.comps.length >= minComps, true, JSON.stringify(row.comps));
  assert.ok(row.commercialValueEstimate, JSON.stringify(row.commercialValueEstimate));
}

function assertEarningsHorse(row, horseName, earnings) {
  assert.ok(row, horseName + " missing");
  assert.equal(row.earningsUsd, earnings, JSON.stringify(row));
  assert.equal(row.salesHistoryText, null);
  assert.equal(row.compCount >= 1, true, JSON.stringify(row.comps));
  assert.ok(row.commercialValueEstimate, JSON.stringify(row.commercialValueEstimate));
}

test("sale parser keeps every sold price on a multi-sale catalog line", () => {
  assert.equal(comps.parseClaimSaleUsd("OBSMAR'22 $260K"), 260000);
  const ocean = comps.collectClaimSaleComps({
    salesPq: "KEESEP'18 $275K; FTKHRA'21 $180K",
    maxSalePriceUsd: 275000,
  });
  const prices = ocean.map((row) => row.priceUsd);
  assert.equal(prices.includes(275000), true, JSON.stringify(ocean));
  assert.equal(prices.includes(180000), true, JSON.stringify(ocean));
});

test("a pre-career-fact version 1 disk snapshot is restored and re-enriched on boot", async () => {
  await seedCareerBoard();
  writeFileSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH, JSON.stringify({
    version: 1,
    today,
    through: game.addDays(today, 14),
    savedAt: Date.now(),
    generation: 0,
    reportOnly: false,
    entries: [{
      horseKey: "gallops|chiringo",
      horseName: "Chiringo",
      raceDate: soon,
      trackName: "Oaklawn Park",
      raceNumber: 5,
      claimingPrice: 10000,
      pickCard: stalePickCard(),
      stayblzScore: 61,
      value: null,
    }],
  }));
  game.clearClaimBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  assert.equal(await game.restoreClaimBoardSnapshot(), true);

  const weekly = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
  const pick = (weekly.data.picks || []).find((row) => row.horseName === "Chiringo");
  assertSaleHorse(pick, "Chiringo", "OBSMAR'22 $260K", 1, 411622);
});

test("a version 2 snapshot missing career facts is re-enriched on restore", async () => {
  await seedCareerBoard();
  const warm = await call("/api/claim-game/board?days=14&limit=50");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  const saved = snapshot.readClaimBoardSnapshot() ?? JSON.parse(require("node:fs").readFileSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH, "utf8"));
  assert.equal(saved.version, 2);
  const stripped = {
    ...saved,
    version: 2,
    entries: saved.entries.map((entry) => ({
      ...entry,
      salesHistory: null,
      salesHistoryText: null,
      earningsUsd: null,
      salePriceUsd: null,
      comps: [],
      saleComps: [],
      compCount: 0,
      commercialValueEstimate: null,
      sireSaleComps: [],
      pickCard: entry.pickCard ? { ...entry.pickCard, commercialValueEstimate: null } : stalePickCard(),
      value: entry.value
        ? { ...entry.value, earningsUsd: null, salesHistory: { salesPq: null, catalogSales: null, maxSalePriceUsd: null } }
        : { earningsUsd: null, salesHistory: { salesPq: null, catalogSales: null, maxSalePriceUsd: null }, race: { purseAmount: entry.purse ?? null } },
    })),
  };
  writeFileSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH, JSON.stringify(stripped));
  game.clearClaimBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  assert.equal(await game.restoreClaimBoardSnapshot(), true);

  const board = await call("/api/claim-game/board?days=14&limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assertSaleHorse(findBoard(board.data, "Chiringo"), "Chiringo", "OBSMAR'22 $260K", 1, 411622);
  const ocean = findBoard(board.data, "Ocean Atlantique");
  assertSaleHorse(ocean, "Ocean Atlantique", "KEESEP'18 $275K; FTKHRA'21 $180K", 2, 755615);
});

test("Chiringo, Ocean Atlantique, Lylah Renee, and Skull My Love keep sales, earnings, and comps on picks, board, and watchlist", async () => {
  await seedCareerBoard();
  const board = await call("/api/claim-game/board?days=14&limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assertSaleHorse(findBoard(board.data, "Chiringo"), "Chiringo", "OBSMAR'22 $260K", 1, 411622);
  assertSaleHorse(findBoard(board.data, "Ocean Atlantique"), "Ocean Atlantique", "KEESEP'18 $275K; FTKHRA'21 $180K", 2, 755615);
  assertEarningsHorse(findBoard(board.data, "Lylah Renee"), "Lylah Renee", 66583);
  assertEarningsHorse(findBoard(board.data, "Skull My Love"), "Skull My Love", 23646);

  const weekly = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
  const pickRows = [...(weekly.data.picks || []), ...(weekly.data.nearMisses || [])];
  const pickOf = (name) => pickRows.find((row) => row.horseName === name) || null;
  assertSaleHorse(pickOf("Chiringo"), "Chiringo", "OBSMAR'22 $260K", 1, 411622);
  assertSaleHorse(pickOf("Ocean Atlantique"), "Ocean Atlantique", "KEESEP'18 $275K; FTKHRA'21 $180K", 2, 755615);
  assertEarningsHorse(pickOf("Lylah Renee"), "Lylah Renee", 66583);
  assertEarningsHorse(pickOf("Skull My Love"), "Skull My Love", 23646);

  for (const horse of [
    { horseName: "Chiringo", raceDate: soon, trackName: "Oaklawn Park", raceNumber: 5, claimingPrice: 10000 },
    { horseName: "Skull My Love", raceDate: today, trackName: "Camarero Race Track", raceNumber: 4, claimingPrice: 8000 },
  ]) {
    const watched = await call("/api/claim-game/watchlist", { method: "POST", body: horse });
    assert.equal(watched.status, 201, JSON.stringify(watched.data));
  }
  const targets = await call("/api/claim-game/watchlist");
  assert.equal(targets.status, 200, JSON.stringify(targets.data));
  const targetOf = (name) => (targets.data.items || []).find((row) => row.horseName === name) || null;
  assertSaleHorse(targetOf("Chiringo"), "Chiringo", "OBSMAR'22 $260K", 1, 411622);
  assertEarningsHorse(targetOf("Skull My Love"), "Skull My Love", 23646);
});
