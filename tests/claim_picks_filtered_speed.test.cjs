// Filtered Top 20 picks and the hottest board page reuse a recent presented answer.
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

const jay = "c3333333-3333-4333-8333-333333333333";
const FILTERED = "/api/claim-game/picks?limit=20&allowedSexes=colt_horse,filly_mare&window=today";
const UNFILTERED = "/api/claim-game/picks?limit=20&window=today";
const BOARD = "/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest";

let database, db, server, origin, admin, today;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  // Fixtures are dated Utah today, but a start with no post time stays on the board only through its
  // track's local racing day. From Eastern midnight (05:00 UTC in winter) until Utah midnight (07:00 UTC), Eastern
  // tracks are already on the next day, so pin the board clock to midday Utah time on that same date.
  game.setClaimGameNow(new Date(today + "T19:00:00Z"));
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-filtered-speed@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-filtered-speed@example.test", "Jay", "Admin"]);
  admin = auth.createSession({
    id: jay,
    username: "jay-filtered-speed@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-filtered-speed@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.setClaimGameNow(null);
  game.clearClaimBoardCache();
  cache.clearUserCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
  delete process.env.CLAIM_BOARD_CACHE;
  delete process.env.USER_CACHE;
});

async function call(path, { method = "GET", body } = {}) {
  const started = Date.now();
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: response.status,
    data: await response.json(),
    ms: Date.now() - started,
    timing: response.headers.get("server-timing"),
  };
}

async function addClaimer(name, sex) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, 'gulfstream', 4, 'Gulfstream Park', 'Claiming $12,000', '$12,000', 'us', 'open')
     on conflict do nothing`,
    [today],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values ('gallops', $1, 'gulfstream', 4, $2, $3, $4, 4, 'Speed Sire', 'Speed Dam', false)`,
    [today, "gallops|" + name.toLowerCase().replace(/\s+/g, "-"), name, sex],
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

test("filtered picks and the Top 20 board stay warm, including after cache expiry and a held rebuild", async () => {
  game.clearClaimBoardCache();
  picks.forgetClaimPicks(jay);
  cache.clearUserCache();
  await addClaimer("Filter Filly", "filly");
  await addClaimer("Filter Gelding", "gelding");

  const firstFiltered = await call(FILTERED);
  const firstPlain = await call(UNFILTERED);
  const firstBoard = await call(BOARD);
  assert.equal(firstFiltered.status, 200, JSON.stringify(firstFiltered.data));
  assert.equal(firstPlain.status, 200, JSON.stringify(firstPlain.data));
  assert.equal(firstBoard.status, 200, JSON.stringify(firstBoard.data));
  assert.equal(firstFiltered.data.picks.some((row) => row.horseName === "Filter Filly"), true);
  assert.equal(firstFiltered.data.picks.some((row) => row.horseName === "Filter Gelding"), false);
  assert.equal(firstPlain.data.picks.some((row) => row.horseName === "Filter Gelding"), true);
  assert.equal(firstFiltered.data.window, "today");
  assert.equal(Array.isArray(firstFiltered.data.nearMisses), true);
  assert.equal(firstBoard.data.limit, 15);
  assert.equal(firstBoard.data.days, 14);

  const reads = { briefs: 0, watch: 0, cards: 0, entries: 0 };
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "claim_game_scout_briefs") reads.briefs += 1;
    if (table === "claim_game_watchlist") reads.watch += 1;
    if (table === "formfav_cards") reads.cards += 1;
    if (table === "formfav_entries") reads.entries += 1;
    return originalFrom(table);
  };

  try {
    const warmFiltered = await call(FILTERED);
    const warmPlain = await call(UNFILTERED);
    const warmBoard = await call(BOARD);
    assert.equal(warmFiltered.status, 200, JSON.stringify(warmFiltered.data));
    assert.equal(warmPlain.status, 200, JSON.stringify(warmPlain.data));
    assert.equal(warmBoard.status, 200, JSON.stringify(warmBoard.data));
    assert.equal(warmFiltered.ms < 800, true, "warm filtered picks took " + warmFiltered.ms + "ms");
    assert.equal(warmPlain.ms < 800, true, "warm unfiltered picks took " + warmPlain.ms + "ms");
    assert.equal(warmBoard.ms < 800, true, "warm hottest board took " + warmBoard.ms + "ms");
    assert.equal(reads.briefs, 0, "warm filtered picks re-read scout briefs");
    assert.equal(reads.watch, 0, "warm filtered picks re-read the watchlist");
    assert.equal(reads.cards, 0, "warm Claim Game reads rebuilt formfav cards");
    assert.equal(reads.entries, 0, "warm Claim Game reads rebuilt formfav entries");
    assert.deepEqual(
      warmFiltered.data.picks.map((row) => row.horseName),
      firstFiltered.data.picks.map((row) => row.horseName),
    );
    assert.match(String(warmFiltered.timing || ""), /claim-picks;dur=\d+/);
    assert.match(String(warmBoard.timing || ""), /claim-board;dur=\d+/);

    picks.ageClaimPicksForTest(25_000);
    game.agePresentedBoardsForTest(25_000);
    const staleFiltered = await call(FILTERED);
    const stalePlain = await call(UNFILTERED);
    const staleBoard = await call(BOARD);
    assert.equal(staleFiltered.status, 200, JSON.stringify(staleFiltered.data));
    assert.equal(stalePlain.status, 200, JSON.stringify(stalePlain.data));
    assert.equal(staleBoard.status, 200, JSON.stringify(staleBoard.data));
    assert.equal(staleFiltered.ms < 800, true, "expired filtered picks took " + staleFiltered.ms + "ms");
    assert.equal(stalePlain.ms < 800, true, "expired unfiltered picks took " + stalePlain.ms + "ms");
    assert.equal(staleBoard.ms < 800, true, "expired hottest board took " + staleBoard.ms + "ms");
    assert.equal(staleFiltered.data.picks.some((row) => row.horseName === "Filter Filly"), true);
    assert.equal(staleFiltered.data.picks.some((row) => row.horseName === "Filter Gelding"), false);

    game.refreshClaimBoardCache();
    const restore = delayBoardReads(1500);
    try {
      const heldFiltered = await call(FILTERED);
      const heldBoard = await call(BOARD);
      assert.equal(heldFiltered.status, 200, JSON.stringify(heldFiltered.data));
      assert.equal(heldBoard.status, 200, JSON.stringify(heldBoard.data));
      assert.equal(heldFiltered.ms < 800, true, "filtered picks waited on a held rebuild: " + heldFiltered.ms + "ms");
      assert.equal(heldBoard.ms < 800, true, "hottest board waited on a held rebuild: " + heldBoard.ms + "ms");
      assert.equal(heldFiltered.data.picks.some((row) => row.horseName === "Filter Filly"), true);
    } finally {
      restore();
    }
  } finally {
    supabase.from = originalFrom;
  }

  const watched = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: {
      horseName: "Filter Filly",
      raceDate: today,
      trackName: "Gulfstream Park",
      raceNumber: 4,
      claimingPrice: 12000,
    },
  });
  assert.equal(watched.status, 201, JSON.stringify(watched.data));
  const afterWatch = await call(FILTERED);
  assert.equal(afterWatch.status, 200, JSON.stringify(afterWatch.data));
  const watchedPick = afterWatch.data.picks.find((row) => row.horseName === "Filter Filly");
  assert.ok(watchedPick, JSON.stringify(afterWatch.data.picks));
  assert.ok(watchedPick.watchlistItem);
});
