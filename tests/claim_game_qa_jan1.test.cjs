// Jan 1 Claim Game QA: bounded board reads, catalog-sale formatting,
// finished no-comps status, and watch-out fragment cleanup.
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
const snapshotDir = mkdtempSync(join(tmpdir(), "claim-qa-jan1-"));
process.env.CLAIM_BOARD_SNAPSHOT_PATH = join(snapshotDir, "board.json");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const format = require("../dist/lib/claimGameFormat");
const cache = require("../dist/lib/userCache");
const snapshot = require("../dist/lib/claimGameSnapshot");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 1);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-qa-jan1@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [
    jay,
    "jay-qa-jan1@example.test",
    "Jay",
    "Admin",
  ]);
  admin = auth.createSession({
    id: jay,
    username: "jay-qa-jan1@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-qa-jan1@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.holdClaimBoardPresent(null);
  game.clearClaimBoardCache();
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
       ('gallops', $1, 'oaklawn-park', 5, 'gallops|raging-current', 'Raging Current', 'horse', 6, 'Bolt D''Oro', 'Acqua Fresh', false),
       ('gallops', $1, 'oaklawn-park', 5, 'gallops|bourbon-tiger', 'Bourbon Tiger', 'horse', 5, 'Bourbon Courage', 'Tiger Belle', false)`,
    [soon],
  );
  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'QA Jan 1 report') returning id",
    ["a".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (
       report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price,
       sire, dam, sex, age, record_text, earnings_usd, sales_history, why_value, first_dam, risk_flags
     ) values
     ($1, 'raging-current', 'Raging Current', '$10k-$24k', 1, 'Oaklawn Park', $2, 5, 10000,
      'Bolt D''Oro', 'Acqua Fresh', 'horse', 6, '22 sts: 6-4-3', 411622, $3::jsonb,
      'Sold OBSAPR''25 $190K.', $4::jsonb, $5::jsonb),
     ($1, 'bourbon-tiger', 'Bourbon Tiger', '$10k-$24k', 2, 'Oaklawn Park', $2, 5, 10000,
      'Bourbon Courage', 'Tiger Belle', 'horse', 5, '12 sts: 2-1-1', 42000, $6::jsonb,
      'No auction sale on file.', $7::jsonb, $8::jsonb)`,
    [
      report,
      soon,
      JSON.stringify({
        sales_pq: "OBSAPR'25 $190K",
        catalog_sales: "{'sale': 'Keeneland k424', 'hip': '211', 'date': 'January 2024', 'price': 'not shown', 'source': 'https://secure.keeneland.com/sales/k424/pdfs/211.pdf'}",
        max_sale_price_usd: 190000,
        sources: [],
      }),
      JSON.stringify({
        dam_name: "Acqua Fresh",
        dam_black_type_confirmed: true,
        dam_black_type_text: "At 3: 1st GP Seleccion(Uru-G1); 2nd GP Polla de Potrancas(Uru-LG1)",
      }),
      JSON.stringify([
        "| 8/5/26 | 2nd (96) | IND | 6F | Dirt-Fast | IND MCL (08/05/2026-R2) | Acostambo (89) Raging Current (96) Market Strategy (84) | Raging Current (96) | Market St",
        "OPTIONAL CLAIMING: Confirm claim eligibility",
      ]),
      JSON.stringify({ sales_pq: null, catalog_sales: null, max_sale_price_usd: null, sources: [] }),
      JSON.stringify({ dam_name: "Tiger Belle", dam_black_type_confirmed: false, dam_black_type_text: null }),
      JSON.stringify(["Iracebeth (", "Mcl"]),
    ],
  );
}

test("catalog-sale formatting turns a Python dict string into a readable line and object", () => {
  const raw = "{'sale': 'New York Bred Yearling', 'hip': '373', 'date': '2024-08-11', 'price': 'not shown', 'source': 'https://www.fasigtipton.com/catalogs/2024/0811/373'}";
  const parsed = format.parseCatalogSale(raw);
  assert.equal(parsed.sale, "New York Bred Yearling");
  assert.equal(parsed.hip, "373");
  const line = format.formatCatalogSale(raw);
  assert.match(line, /New York Bred Yearling/);
  assert.match(line, /Hip 373/);
  assert.doesNotMatch(line, /\{'sale'/);
  const history = format.formatSalesHistory({ salesPq: "SARAUG'24 $230K", catalogSales: raw, maxSalePriceUsd: 230000 });
  assert.equal(history.catalogSale.hip, "373");
  assert.doesNotMatch(format.salesHistoryTextFor(history), /\{'sale'/);
});

test("watch-out fragment cleanup drops clipped chart leftovers", () => {
  const cleaned = format.cleanWatchOuts(
    "| 8/5/26 | 2nd (96) | IND | 6F | Dirt-Fast | IND MCL | Market St\nOPTIONAL CLAIMING: Confirm claim eligibility\nIracebeth (\nMcl",
  );
  assert.equal(cleaned, "OPTIONAL CLAIMING: Confirm claim eligibility");
  assert.equal(format.cleanWatchOuts("Market St"), null);
  assert.equal(format.cleanWatchOuts("Iracebeth ("), null);
  assert.equal(format.cleanWatchOuts("Mcl"), null);
});

test("no-comps finished status is distinct from pending", () => {
  assert.equal(format.compsStatusFor({ compCount: 0, commercialValueEstimate: null, stayblzScore: 61 }), "none");
  assert.equal(format.compsStatusFor({ compCount: 0, commercialValueEstimate: null }), "pending");
  assert.equal(format.compsStatusFor({ compCount: 2, commercialValueEstimate: null }), "ready");
  assert.equal(format.firstDamLine("At 3: 2nd Petticoat Stakes", "Kowboys Gigi"), "First dam (Kowboys Gigi): At 3: 2nd Petticoat Stakes");
});

test("board timeout fallback returns stale data within budget", async () => {
  await seedBoard();
  const warm = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  assert.equal(boardEntries(warm.data).some((row) => row.horseName === "Raging Current"), true);

  game.agePresentedBoardsForTest(11 * 60_000);
  let release;
  game.holdClaimBoardPresent(new Promise((resolve) => { release = resolve; }));
  try {
    const stale = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
    assert.equal(stale.status, 200, JSON.stringify(stale.data));
    assert.equal(stale.ms < 4000, true, `stale board took ${stale.ms}ms`);
    assert.equal(boardEntries(stale.data).some((row) => row.horseName === "Raging Current"), true);
  } finally {
    release();
    game.holdClaimBoardPresent(null);
  }
});

test("board cards format catalog sales, finished no-comps, first-dam labels, and watch-outs", async () => {
  await seedBoard();
  const board = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const raging = boardEntries(board.data).find((row) => row.horseName === "Raging Current");
  const bourbon = boardEntries(board.data).find((row) => row.horseName === "Bourbon Tiger");
  assert.ok(raging, JSON.stringify(board.data.entries));
  assert.ok(bourbon, JSON.stringify(board.data.entries));
  assert.doesNotMatch(String(raging.salesHistoryText || ""), /\{'sale'/);
  assert.match(String(raging.salesHistoryText || ""), /Keeneland k424|OBSAPR'25/);
  assert.equal(raging.salesHistory?.catalogSale?.hip, "211");
  assert.match(String(raging.firstDamText || ""), /First dam \(Acqua Fresh\)/);
  assert.equal(String(raging.blackTypeNotes || "").includes("At 3: 1st GP Seleccion"), false);
  assert.doesNotMatch(String(raging.riskNotes || ""), /Market St/);
  assert.equal(bourbon.compCount, 0);
  assert.equal(bourbon.commercialValueEstimate, null);
  assert.equal(bourbon.compsStatus, "none");
  assert.doesNotMatch(String(bourbon.riskNotes || ""), /Iracebeth \(|\bMcl\b/);
});
