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
const snapshotDir = mkdtempSync(join(tmpdir(), "claim-board-cache-"));
process.env.CLAIM_BOARD_SNAPSHOT_PATH = join(snapshotDir, "board.json");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const snapshot = require("../dist/lib/claimGameSnapshot");
const cache = require("../dist/lib/userCache");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-board-cache@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-board-cache@example.test", "Jay", "Admin"]);
  admin = auth.createSession({
    id: jay,
    username: "jay-board-cache@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-board-cache@example.test",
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
  rmSync(snapshotDir, { recursive: true, force: true });
  delete process.env.CLAIM_BOARD_CACHE;
  delete process.env.CLAIM_BOARD_SNAPSHOT;
  delete process.env.CLAIM_BOARD_SNAPSHOT_PATH;
  delete process.env.USER_CACHE;
});

async function call(path) {
  const started = Date.now();
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return {
    status: response.status,
    data: await response.json(),
    ms: Date.now() - started,
    timing: response.headers.get("server-timing"),
  };
}

function boardEntries(board) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const seen = new Set(valued.map((entry) => entry.horseName));
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []).filter((entry) => !seen.has(entry.horseName));
  const listed = (board.entries || []).filter((entry) => !seen.has(entry.horseName) && !rest.some((row) => row.horseName === entry.horseName));
  return [...valued, ...rest, ...listed];
}

async function addClaimer(name) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, 'gulfstream', 4, 'Gulfstream Park', 'Claiming $12,000', '$12,000', 'us', 'open')
     on conflict do nothing`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values ('gallops', $1, 'gulfstream', 4, $2, $3, 'filly', 4, 'Cache Sire', 'Cache Dam', false)`,
    [soon, "gallops|" + name.toLowerCase().replace(/\s+/g, "-"), name],
  );
}

function delayBoardReads(ms) {
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table === "formfav_cards" || table === "formfav_entries" || table === "racing_days") {
      const originalSelect = query.select.bind(query);
      query.select = (...args) => {
        const builder = originalSelect(...args);
        const originalThen = builder.then.bind(builder);
        builder.then = (resolve, reject) => new Promise((done) => setTimeout(done, ms)).then(() => originalThen(resolve, reject));
        return builder;
      };
    }
    return query;
  };
  return () => {
    supabase.from = originalFrom;
  };
}

test("a stale Claim Game board answers immediately while a slow rebuild runs", async () => {
  game.clearClaimBoardCache();
  await addClaimer("Stale Cache Filly");
  const warm = await call("/api/claim-game/board?limit=60&offset=0");
  assert.equal(warm.status, 200, JSON.stringify(warm.data).slice(0, 200));
  assert.equal(boardEntries(warm.data).some((row) => row.horseName === "Stale Cache Filly"), true);

  game.refreshClaimBoardCache();
  const restore = delayBoardReads(1500);
  try {
    const reload = await call("/api/claim-game/board?limit=60&offset=0");
    const hottest = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
    assert.equal(reload.status, 200, JSON.stringify(reload.data).slice(0, 200));
    assert.equal(hottest.status, 200, JSON.stringify(hottest.data).slice(0, 200));
    assert.equal(reload.ms < 500, true, "stale board took " + reload.ms + "ms");
    assert.equal(hottest.ms < 500, true, "stale hottest board took " + hottest.ms + "ms");
    assert.equal(boardEntries(reload.data).some((row) => row.horseName === "Stale Cache Filly"), true);
    assert.equal(reload.data.limit, 60);
    assert.equal(hottest.data.limit, 15);
    assert.equal(hottest.data.days, 14);
  } finally {
    restore();
  }
});

test("concurrent Claim Game board reads share one rebuild", async () => {
  game.clearClaimBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  if (existsSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH)) unlinkSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH);
  await addClaimer("Single Flight Filly");
  let cardReads = 0;
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table === "formfav_cards") {
      const originalSelect = query.select.bind(query);
      query.select = (...args) => {
        cardReads += 1;
        return originalSelect(...args);
      };
    }
    return query;
  };
  try {
    const [top, race] = await Promise.all([
      call("/api/claim-game/board?limit=60&offset=0"),
      call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest"),
    ]);
    assert.equal(top.status, 200, JSON.stringify(top.data).slice(0, 200));
    assert.equal(race.status, 200, JSON.stringify(race.data).slice(0, 200));
    assert.equal(cardReads, 1, "concurrent board reads rebuilt the shared board " + cardReads + " times");
    assert.equal(boardEntries(top.data).some((row) => row.horseName === "Single Flight Filly"), true);
    assert.equal(boardEntries(race.data).some((row) => row.horseName === "Single Flight Filly"), true);
  } finally {
    supabase.from = originalFrom;
  }
});

test("a saved board from the previous day is served while the next window rebuilds", async () => {
  game.clearClaimBoardCache();
  await addClaimer("Rollover Filly");
  await game.prewarmClaimBoard();
  const saved = snapshot.readClaimBoardSnapshot();
  assert.equal(saved.entries.some((row) => row.horseName === "Rollover Filly"), true);
  writeFileSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH, JSON.stringify({
    ...saved,
    today: game.addDays(today, -1),
    through: game.addDays(today, 13),
  }));
  game.clearClaimBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  assert.equal(await game.restoreClaimBoardSnapshot(), true);

  const restore = delayBoardReads(1500);
  try {
    const board = await call("/api/claim-game/board?limit=60&offset=0");
    assert.equal(board.status, 200, JSON.stringify(board.data).slice(0, 200));
    assert.equal(board.ms < 500, true, "rolled snapshot board took " + board.ms + "ms");
    assert.equal(boardEntries(board.data).some((row) => row.horseName === "Rollover Filly"), true);
  } finally {
    restore();
  }
});

test("Claim Game status stays fast and does not wait on a board rebuild", async () => {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  const restore = delayBoardReads(1500);
  try {
    const first = await call("/api/claim-game/status");
    const second = await call("/api/claim-game/status");
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(first.data.hasAccess, true);
    assert.equal(first.data.complimentary, true);
    assert.equal(first.ms < 200, true, "cold status took " + first.ms + "ms");
    assert.equal(second.ms < 200, true, "warm status took " + second.ms + "ms");
    assert.match(String(first.timing || ""), /claim-status;dur=\d+/);
  } finally {
    restore();
  }
});
