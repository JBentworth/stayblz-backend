// Claim Game card sales rows, Race Entries Stayblz Score fields, and optionalClaim filter.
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
const value = require("../dist/lib/claimGameValue");
const sales = require("../dist/lib/claimGameSalesHistory");

const jay = "e5555555-5555-4555-8555-555555555555";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  game.setClaimGameNow(new Date(today + "T19:00:00Z"));
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-cards-filters@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [
    jay,
    "jay-cards-filters@example.test",
    "Jay",
    "Admin",
  ]);
  admin = auth.createSession({
    id: jay,
    username: "jay-cards-filters@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-cards-filters@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.setClaimGameNow(null);
  game.clearClaimBoardCache();
  picks.forgetClaimPicks(jay);
  cache.clearUserCache();
  value.clearValueBoardCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
  delete process.env.CLAIM_BOARD_CACHE;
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
  await db.query("delete from sales_history");
  await db.query("delete from auction_hips");
  await db.query("delete from auction_sales");
  await db.query("delete from auction_houses");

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
       ('gallops', $1, 'gulfstream', 1, 'gallops|auction-star', 'Auction Star', 'filly', 4, 'Bolt D''Oro', 'Star Dam', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|plain-runner', 'Plain Runner', 'horse', 5, 'Sire E', 'Plain Dam', false),
       ('gallops', $1, 'gulfstream', 2, 'gallops|optional-kid', 'Optional Kid', 'filly', 3, 'Sire B', 'Dam B', false)`,
    [soon],
  );

  const house = (await db.query(
    "insert into auction_houses (name, slug, breed) values ('Keeneland Association', 'keeneland-cards', 'TB') returning id",
  )).rows[0].id;
  const sale = (await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, source, start_date) values ($1, 'TB', 'sep-2024', 'September Yearling Sale', 2024, 'test', '2024-09-10') returning id",
    [house],
  )).rows[0].id;
  const hip = (await db.query(
    `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, name_key, sex, sire, dam, consignor)
     values ($1, 'TB', '211', 211, 'Auction Star', 'auction star', 'filly', 'Bolt D''Oro', 'Star Dam', 'Taylor Made') returning id`,
    [sale],
  )).rows[0].id;
  await db.query(
    "insert into sales_history (hip_id, sale_id, hip, status, price, buyer, consignor, source, sale_date) values ($1, $2, '211', 'sold', 190000, 'Star Buyer', 'Taylor Made', 'test', '2024-09-12')",
    [hip, sale],
  );
  const rnaSale = (await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, source, start_date) values ($1, 'TB', 'apr-2025', 'April Sale', 2025, 'test', '2025-04-08') returning id",
    [house],
  )).rows[0].id;
  const rnaHip = (await db.query(
    `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, name_key, sex, sire, dam, consignor)
     values ($1, 'TB', '44', 44, 'Auction Star', 'auction star', 'filly', 'Bolt D''Oro', 'Star Dam', 'Taylor Made') returning id`,
    [rnaSale],
  )).rows[0].id;
  await db.query(
    "insert into sales_history (hip_id, sale_id, hip, status, price, buyer, consignor, source, sale_date) values ($1, $2, '44', 'rna', null, '', 'Taylor Made', 'test', '2025-04-09')",
    [rnaHip, rnaSale],
  );
}

async function warmBoard() {
  await seedBoard();
  let last = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    last = await call("/api/claim-game/entries?days=14&limit=50");
    assert.equal(last.status, 200, JSON.stringify(last.data));
    const star = findBoard(last.data, "Auction Star");
    if (star?.salesHistoryRows?.length) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return last;
}

test("optionalClaim include, exclude, and only filter the snapshot board", async () => {
  const parsedInclude = game.filtersFromQuery({ optionalClaim: "include", limit: "15" });
  assert.equal(parsedInclude.error, undefined);
  assert.equal(parsedInclude.optionalClaim, "include");
  assert.equal(parsedInclude.optionalClaiming, "all");
  assert.equal(game.filtersFromQuery({ optionalClaim: "exclude" }).optionalClaiming, "exclude");
  assert.equal(game.filtersFromQuery({ optionalClaim: "only" }).optionalClaiming, "only");
  assert.equal(game.filtersFromQuery({ optionalClaim: "maybe" }).code, "optional_claim_invalid");
  assert.equal(game.filtersFromQuery({ optionalClaiming: "straight" }).optionalClaiming, "exclude");

  await warmBoard();
  const included = await call("/api/claim-game/board?days=14&limit=50&optionalClaim=include");
  assert.equal(included.status, 200, JSON.stringify(included.data));
  assert.equal(included.ms < 3000, true, `include filter took ${included.ms}ms`);
  const includedNames = boardEntries(included.data).map((entry) => entry.horseName);
  assert.equal(includedNames.includes("Auction Star"), true, includedNames.join(", "));
  assert.equal(includedNames.includes("Optional Kid"), true, includedNames.join(", "));
  assert.equal(included.data.filters.optionalClaim, "include");

  const excluded = await call("/api/claim-game/entries?days=14&limit=50&optionalClaim=exclude");
  assert.equal(excluded.status, 200, JSON.stringify(excluded.data));
  assert.equal(excluded.ms < 3000, true, `exclude filter took ${excluded.ms}ms`);
  const excludedNames = boardEntries(excluded.data).map((entry) => entry.horseName);
  assert.equal(excludedNames.includes("Optional Kid"), false, excludedNames.join(", "));
  assert.equal(excludedNames.includes("Auction Star"), true, excludedNames.join(", "));

  const only = await call("/api/claim-game/board?days=14&limit=50&optionalClaim=only");
  assert.equal(only.status, 200, JSON.stringify(only.data));
  assert.equal(only.ms < 3000, true, `only filter took ${only.ms}ms`);
  const onlyNames = boardEntries(only.data).map((entry) => entry.horseName);
  assert.equal(onlyNames.includes("Optional Kid"), true, onlyNames.join(", "));
  assert.equal(onlyNames.includes("Auction Star"), false, onlyNames.join(", "));
});

test("Race Entries cards carry Stayblz Score slider fields", async () => {
  await warmBoard();
  const entries = await call("/api/claim-game/entries?days=14&limit=50");
  assert.equal(entries.status, 200, JSON.stringify(entries.data));
  const rows = boardEntries(entries.data);
  assert.equal(rows.length >= 2, true, JSON.stringify(rows.map((row) => row.horseName)));
  for (const row of rows) {
    assert.equal(Number.isInteger(row.stayblzScore), true, JSON.stringify(row));
    assert.equal(row.overallScore, row.stayblzScore);
    assert.equal(typeof row.scoreTrack, "string", JSON.stringify(row));
    assert.equal(typeof row.dataConfidence, "string", JSON.stringify(row));
    assert.equal(typeof row.dataCoveragePct, "number", JSON.stringify(row));
    assert.equal(row.scoreBreakdown?.factorsTotalCount, 7, JSON.stringify(row.scoreBreakdown));
    assert.equal(Array.isArray(row.scoreBreakdown?.factors), true);
    assert.equal(row.scoreBreakdown.factors.length >= 7, true);
    assert.equal(typeof row.factorsAvailableCount, "number");
    assert.equal(row.factorsTotalCount, 7);
    assert.equal([1, 2, 3, 4, 5].includes(row.valueTier), true, JSON.stringify(row));
    assert.equal(typeof row.valueTierLabel, "string");
    assert.equal(typeof row.valueTierPhrase, "string");
    assert.equal(row.pickCard, undefined);
  }

  const picksBody = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(picksBody.status, 200, JSON.stringify(picksBody.data));
  const pick = (picksBody.data.picks || [])[0];
  if (pick) {
    assert.equal(pick.scoreBreakdown?.factorsTotalCount, 7);
    assert.equal(typeof pick.stayblzScore, "number");
  }
});

test("auction salesHistory rows attach in the background and stay off the live read path", async () => {
  const deduped = sales.dedupeAuctionSales([
    { saleName: "September Yearling Sale", saleDate: "2024-09-12", year: 2024, hip: "211", status: "sold", price: 190000, consignor: "Taylor Made", buyer: "Star Buyer" },
    { saleName: "September Yearling Sale", saleDate: "2024-09-12", year: 2024, hip: "211", status: "sold", price: 190000, consignor: "Taylor Made", buyer: "Star Buyer" },
  ]);
  assert.equal(deduped.length, 1);

  const warmed = await warmBoard();
  const star = findBoard(warmed.data, "Auction Star");
  assert.ok(star, JSON.stringify(warmed.data.entries));
  assert.equal(Array.isArray(star.salesHistoryRows), true, JSON.stringify(star));
  assert.equal(star.salesHistoryRows.length, 2);
  assert.equal(star.salesHistoryRows[0].saleName, "April Sale");
  assert.equal(star.salesHistoryRows[0].status, "rna");
  assert.equal(star.salesHistoryRows[0].price, null);
  assert.equal(star.salesHistoryRows[0].hip, "44");
  assert.equal(star.auctionSaleHistory, undefined);
  assert.equal(star.salesHistoryRows[1].saleName, "September Yearling Sale");
  assert.equal(star.salesHistoryRows[1].year, 2024);
  assert.equal(star.salesHistoryRows[1].status, "sold");
  assert.equal(star.salesHistoryRows[1].price, 190000);
  assert.equal(star.salesHistoryRows[1].consignor, "Taylor Made");
  assert.equal(star.salesHistoryRows[1].buyer, "Star Buyer");
  assert.equal(star.salesHistory == null || typeof star.salesHistory === "object", true);
  assert.equal(Array.isArray(star.salesHistory), false);

  const plain = findBoard(warmed.data, "Plain Runner");
  assert.ok(plain, JSON.stringify(warmed.data.entries));
  assert.equal(plain.salesHistoryRows, undefined);

  const picksBody = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(picksBody.status, 200, JSON.stringify(picksBody.data));
  const pick = (picksBody.data.picks || []).find((row) => row.horseName === "Auction Star");
  if (pick) assert.equal(Array.isArray(pick.salesHistoryRows), true);

  const originalFrom = supabase.from.bind(supabase);
  const auctionReads = [];
  supabase.from = (table) => {
    if (table === "auction_hips" || table === "sales_history" || table === "auction_sales") auctionReads.push(table);
    return originalFrom(table);
  };
  try {
    const live = await call("/api/claim-game/entries?days=14&limit=50");
    assert.equal(live.status, 200, JSON.stringify(live.data));
    assert.equal(live.ms < 3000, true, `live entries took ${live.ms}ms`);
    const liveStar = findBoard(live.data, "Auction Star");
    assert.equal(Array.isArray(liveStar?.salesHistoryRows), true);
    assert.equal(auctionReads.length, 0, auctionReads.join(", "));
  } finally {
    supabase.from = originalFrom;
  }
});

test("Claim Game stays free", async () => {
  const status = await call("/api/claim-game/status");
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.free === true || status.data.priceCents === 0 || /free/i.test(String(status.data.priceFormatted || status.data.consentText || "")), true);
  assert.equal(game.claimGameFreeBeta(), true);
});
