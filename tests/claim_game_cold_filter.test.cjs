// Jan 2 Claim Game follow-up: cold snapshot reads, filtered board budget,
// track-trainer fallback, and dam/sale card dedupe.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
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
const snapshotDir = mkdtempSync(join(tmpdir(), "claim-cold-filter-"));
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

const jay = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 1);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-cold-filter@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [
    jay,
    "jay-cold-filter@example.test",
    "Jay",
    "Admin",
  ]);
  admin = auth.createSession({
    id: jay,
    username: "jay-cold-filter@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-cold-filter@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.holdClaimBoardPresent(null);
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
  delete process.env.CLAIM_BOARD_CACHE;
  delete process.env.CLAIM_BOARD_SNAPSHOT;
  delete process.env.CLAIM_BOARD_SNAPSHOT_PATH;
  delete process.env.USER_CACHE;
  delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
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
  const seen = new Set();
  const out = [];
  for (const entry of [...listed, ...valued]) {
    if (!entry?.horseName || seen.has(entry.horseName)) continue;
    seen.add(entry.horseName);
    out.push(entry);
  }
  return out;
}

async function seedBoard() {
  game.holdClaimBoardPresent(null);
  game.clearClaimBoardCache();
  picks.clearClaimPicksMemory();
  cache.clearUserCache();
  snapshot.clearClaimBoardSnapshotMemory();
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
     values
       ('gallops', $1, 'oaklawn-park', 5, 'gallops|raging-current', 'Raging Current', 'filly', 4, 'Bolt D''Oro', 'Acqua Fresh', false),
       ('gallops', $1, 'oaklawn-park', 5, 'gallops|bourbon-tiger', 'Bourbon Tiger', 'horse', 5, 'Bourbon Courage', 'Tiger Belle', false)`,
    [soon],
  );
  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Cold filter report') returning id",
    ["b".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (
       report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price,
       sire, dam, sex, age, record_text, earnings_usd, sales_history, why_value, first_dam, risk_flags
     ) values
     ($1, 'raging-current', 'Raging Current', '$10k-$24k', 1, 'Oaklawn Park', $2, 5, 10000,
      'Bolt D''Oro', 'Acqua Fresh', 'filly', 4, '12 sts: 3-2-1', 411622, $3::jsonb,
      'Sold OBSAPR''25 $190K.', $4::jsonb, $5::jsonb),
     ($1, 'bourbon-tiger', 'Bourbon Tiger', '$10k-$24k', 2, 'Oaklawn Park', $2, 5, 10000,
      'Bourbon Courage', 'Tiger Belle', 'horse', 5, '12 sts: 2-1-1', 42000, $6::jsonb,
      'No auction sale on file.', $7::jsonb, $8::jsonb)`,
    [
      report,
      soon,
      JSON.stringify({
        sales_pq: "OBSAPR'25 $190K",
        catalog_sales: "OBSAPR'25 $190K",
        max_sale_price_usd: 190000,
        sources: [],
      }),
      JSON.stringify({
        dam_name: "Acqua Fresh",
        dam_black_type_confirmed: true,
        dam_black_type_text: "At 3: 1st GP Seleccion(Uru-G1); 2nd GP Polla de Potrancas(Uru-LG1)",
      }),
      JSON.stringify(["OPTIONAL CLAIMING: Confirm claim eligibility"]),
      JSON.stringify({ sales_pq: null, catalog_sales: null, max_sale_price_usd: null, sources: [] }),
      JSON.stringify({ dam_name: "Tiger Belle", dam_black_type_confirmed: false, dam_black_type_text: null }),
      JSON.stringify([]),
    ],
  );
}

async function warmAndPersist() {
  await seedBoard();
  const warm = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  const warmPicks = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(warmPicks.status, 200, JSON.stringify(warmPicks.data));
  await new Promise((resolve) => setTimeout(resolve, 50));
  game.clearClaimBoardCache();
  picks.clearClaimPicksMemory();
  cache.clearUserCache();
  snapshot.clearClaimBoardSnapshotMemory();
}

test("cold-start with empty in-memory cache serves the persisted snapshot", async () => {
  await warmAndPersist();
  const board = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.notEqual(board.data.code, "request_timeout");
  assert.equal(board.ms < 3000, true, `cold board took ${board.ms}ms`);
  assert.equal(boardEntries(board.data).some((row) => row.horseName === "Raging Current"), true);

  const listed = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.notEqual(listed.data.code, "claim_game_unavailable");
  assert.equal(listed.ms < 3000, true, `cold picks took ${listed.ms}ms`);
});

test("filtered board query completes within budget using the snapshot", async () => {
  await warmAndPersist();
  const dam = await call("/api/claim-game/board?days=14&limit=15&offset=0&signal=dam");
  assert.equal(dam.status, 200, JSON.stringify(dam.data));
  assert.equal(dam.ms < 3000, true, `dam filter took ${dam.ms}ms`);
  assert.equal(boardEntries(dam.data).some((row) => row.horseName === "Raging Current"), true);
  if (dam.data.stale !== true) assert.equal(dam.data.available, true);

  const optional = await call("/api/claim-game/board?days=14&limit=15&offset=0&optionalClaiming=only");
  assert.equal(optional.status, 200, JSON.stringify(optional.data));
  assert.equal(optional.ms < 3000, true, `optional filter took ${optional.ms}ms`);

  const scored = await call("/api/claim-game/board?days=14&limit=15&offset=0&minScore=60&sex=fm,ce");
  assert.equal(scored.status, 200, JSON.stringify(scored.data));
  assert.equal(scored.ms < 3000, true, `minScore filter took ${scored.ms}ms`);
  assert.notEqual(scored.data.code, "request_timeout");
});

test("track-trainers failure returns a non-503 fallback", async () => {
  trainers.clearTrackTrainerCache();
  let release;
  trainers.holdTrackTrainers(new Promise((resolve) => { release = resolve; }));
  try {
    const listed = await call("/api/claim-game/track-trainers?track=Belmont%20Park");
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    assert.equal(listed.ms < 3000, true, `track trainers took ${listed.ms}ms`);
    assert.equal(Array.isArray(listed.data.trainers), true);
    assert.equal(listed.data.unavailable === true || listed.data.stale === true, true);
  } finally {
    release();
    trainers.holdTrackTrainers(null);
  }
});

test("dam and sale details are not repeated on the card payload", async () => {
  assert.equal(format.dedupeSaleLines("OBSAPR'25 $190K · OBSAPR'25 $190K"), "OBSAPR'25 $190K");
  assert.equal(
    format.withoutRepeatedSaleText("Sold OBSAPR'25 $190K. Strong recent form.", "OBSAPR'25 $190K"),
    "Strong recent form.",
  );
  await seedBoard();
  const board = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const raging = boardEntries(board.data).find((row) => row.horseName === "Raging Current");
  assert.ok(raging, JSON.stringify(board.data.entries));
  assert.match(String(raging.firstDamLine || ""), /First dam \(Acqua Fresh\)/);
  assert.equal(String(raging.firstDamText || "").includes("First dam"), false);
  assert.equal(String(raging.damBlackTypeText || "").includes("First dam"), false);
  assert.equal(String(raging.blackTypeNotes || "").includes("At 3: 1st GP Seleccion"), false);
  assert.equal(String(raging.scoutBrief?.blackTypeNotes || "").includes("At 3: 1st GP Seleccion"), false);
  const sales = String(raging.salesHistoryText || "");
  const parts = sales.split(/\s*·\s*/).filter(Boolean);
  assert.equal(parts.length, new Set(parts.map((part) => part.toLowerCase())).size);
});
