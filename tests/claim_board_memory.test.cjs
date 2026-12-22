const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.CLAIM_BOARD_CACHE = "on";
process.env.FORMFAV_API_KEY = "fk_test_only_board_memory";

const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const ahead = require("../dist/lib/entriesAhead");
const formFav = require("../dist/lib/formFav");
const index = require("../dist/lib/formFavIndex");
const capture = require("../dist/lib/formFavCapture");

const jay = "c3333333-3333-4333-8333-333333333333";
let database;
let db;
let today;
let soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-board@example.test"]);
});

after(async () => {
  formFav.setFormFavFetch(null);
  index.resetIndex();
  ahead.resetEntriesAhead();
  game.clearClaimBoardCache();
  delete process.env.CLAIM_BOARD_CACHE;
  delete process.env.FEATURE_ENTRIES_AHEAD;
  delete process.env.FORMFAV_ARCHIVE;
  if (database) await database.close();
});

beforeEach(async () => {
  formFav.setFormFavFetch(null);
  index.setIndexStore(null);
  index.resetIndex();
  ahead.resetEntriesAhead();
  ahead.setEntriesAheadFetch(null);
  capture.resetFormFavCapture();
  game.clearClaimBoardCache();
  delete process.env.FEATURE_ENTRIES_AHEAD;
  delete process.env.FORMFAV_ARCHIVE;
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from entries_ahead_cards");
});

function filters() {
  const parsed = game.filtersFromQuery({});
  assert.equal(parsed.error, undefined);
  return parsed;
}

function names(board) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...valued, ...rest].map((entry) => entry.horseName);
}

function findEntry(board, horseName) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...valued, ...rest].find((entry) => entry.horseName === horseName);
}

async function card(slug, date, number, fields) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, conditions, claiming, prize_money, country, status)
     values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, $9, 'us', $10)`,
    [date, slug, number, fields.track, fields.name || null, fields.raceClass || null, fields.conditions || null, fields.claiming || null, fields.purse || null, fields.status || "pending"],
  );
}

async function entry(slug, date, number, horse) {
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched, trainer_name, jockey_name)
     values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, $9, false, $10, $11)`,
    [date, slug, number, horse.key, horse.name, horse.sex || null, horse.age || null, horse.sire || null, horse.dam || null, horse.trainer || null, horse.jockey || null],
  );
}

function memoryCard(date, slug, track, horse, price) {
  return {
    race_date: date,
    code: "gallops",
    track_slug: slug,
    country: "us",
    track_name: track,
    fetched_at: new Date().toISOString(),
    races: [
      {
        parserVersion: ahead.ENTRIES_PARSER_VERSION,
        number: 1,
        name: "Claiming",
        raceClass: `Claiming $${price.toLocaleString("en-US")}`,
        claimingPrice: price,
        purse: 28000,
        startTime: "12:30 PM",
        timezone: "America/New_York",
        conditions: null,
        wagers: null,
        abandoned: false,
        runnerCount: 1,
        runners: [
          {
            name: horse,
            sire: "Memory Sire",
            trainer: "Memory Trainer",
            jockey: "Memory Jockey",
            scratched: false,
            claimingPrice: price,
          },
        ],
      },
    ],
  };
}

async function storedAhead(date, slug, track, horse, price) {
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', $2, 'us', $3, $4::jsonb)`,
    [
      date,
      slug,
      track,
      JSON.stringify([
        {
          number: 4,
          name: "Claiming",
          raceClass: `Claiming $${price.toLocaleString("en-US")}`,
          claimingPrice: price,
          runners: [{ name: horse, scratched: false, claimingPrice: price, trainer: "Stored Trainer" }],
        },
      ]),
    ],
  );
}

function reply(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function installMeetings(dates) {
  const wanted = new Set(dates);
  formFav.setFormFavFetch(async (url) => {
    const parsed = new URL(url);
    const params = Object.fromEntries(parsed.searchParams);
    if (parsed.pathname === "/v1/form/meetings") {
      if (params.race_code !== "gallops" || !wanted.has(params.date)) return reply(200, { date: params.date, meetings: [] });
      return reply(200, {
        date: params.date,
        meetings: [
          {
            track: "Index Park",
            slug: "index-park",
            country: "us",
            abandoned: false,
            races: [{ raceNumber: 2, raceClass: "Claiming $8,000", raceName: "Claiming" }],
          },
        ],
      });
    }
    if (parsed.pathname === "/v1/results/meeting") {
      if (params.track !== "index-park") return reply(404, {});
      return reply(200, {
        date: params.date,
        track: "Index Park",
        races: [
          {
            raceNumber: 2,
            raceName: "Claiming",
            raceClass: "Claiming $8,000",
            startTime: `${params.date}T20:00:00Z`,
            resultStatus: "pending",
            abandoned: false,
            prizeMoney: "18000",
            placings: [
              { name: "Index Claimer", jockey: "Index Jockey", trainer: "Index Trainer", number: 1, scratched: false },
              { name: "Index Scratch", number: 2, scratched: true },
            ],
          },
        ],
      });
    }
    if (parsed.pathname === "/v1/form") {
      return reply(200, {
        date: params.date,
        track: "Index Park",
        raceNumber: Number(params.race),
        runners: [{ number: 1, name: "Index Claimer", jockey: "Index Jockey", trainer: "Index Trainer" }],
      });
    }
    return reply(200, {});
  });
}

async function countTables(fn) {
  const original = supabase.from;
  const counts = { watch: 0, entries: 0 };
  supabase.from = (table) => {
    if (table === "claim_game_watchlist") counts.watch += 1;
    if (table === "formfav_entries") counts.entries += 1;
    return original(table);
  };
  try {
    const value = await fn();
    return { value, counts };
  } finally {
    supabase.from = original;
  }
}

test("the board merges in-memory entries-ahead cards and prefers memory over the stored card", async () => {
  const far = game.addDays(today, 40);
  ahead.acceptStoredCards([
    memoryCard(soon, "parx-racing", "Parx Racing", "Memory Claimer", 12000),
    memoryCard(far, "turfway-park", "Turfway Park", "Far Claimer", 10000),
  ]);
  const listed = ahead.listAheadCards(today, game.addDays(today, 14)).map((card) => card.slug);
  assert.deepEqual(listed, ["parx-racing"]);
  assert.deepEqual(ahead.listAheadCards(far, far).map((card) => card.track), ["Turfway Park"]);
  assert.deepEqual(ahead.listAheadCards("not-a-day", soon), []);

  await storedAhead(soon, "parx-racing", "Parx Racing", "Stale Claimer", 12000);
  await storedAhead(soon, "delta-downs", "Delta Downs", "Stored Ahead", 15000);
  const board = await game.loadBoard(jay, filters());
  const listedNames = names(board);
  assert.equal(listedNames.includes("Memory Claimer"), true);
  assert.equal(listedNames.includes("Stored Ahead"), true);
  assert.equal(listedNames.includes("Stale Claimer"), false);
  assert.equal(listedNames.includes("Far Claimer"), false);
  const memory = findEntry(board, "Memory Claimer");
  assert.equal(memory.source, "entries_ahead");
  assert.equal(memory.claimingPrice, 12000);
  assert.equal(memory.trainer, "Memory Trainer");
  assert.equal(memory.sire, "Memory Sire");
});

test("an empty catalog falls back to in-memory FormFav meetings", async () => {
  const dates = [...new Set([today, soon, index.indexToday()])];
  installMeetings(dates);
  await index.refreshIndex();
  const board = await game.loadBoard(jay, filters());
  assert.equal(names(board).includes("Index Scratch"), false);
  const claimer = findEntry(board, "Index Claimer");
  assert.ok(claimer);
  assert.equal(claimer.source, "formfav");
  assert.equal(claimer.claimingPrice, 8000);
  assert.equal(claimer.trainer, "Index Trainer");
  assert.equal(claimer.jockey, "Index Jockey");
  assert.equal(claimer.trackName, "Index Park");

  await card("los-alamitos", soon, 1, { track: "Los Alamitos", raceClass: "Claiming", claiming: "$10,000" });
  await entry("los-alamitos", soon, 1, { key: "only-stored", name: "Only Stored", trainer: "Stored Trainer" });
  game.clearClaimBoardCache();
  const stored = await game.loadBoard(jay, filters());
  assert.equal(names(stored).includes("Only Stored"), true);
  assert.equal(names(stored).includes("Index Claimer"), false);
});

test("an empty user id does not query the watchlist", async () => {
  const warm = await countTables(() => game.warmSharedBoard());
  assert.equal(warm.counts.watch, 0);
  const opened = await countTables(() => game.loadBoard(jay, filters()));
  assert.equal(opened.counts.watch > 0, true);
});

test("a cold board with no entries is rebuilt on the next request", async () => {
  await game.warmSharedBoard();
  await card("los-alamitos", soon, 3, { track: "Los Alamitos", raceClass: "Claiming", claiming: "$10,000" });
  await entry("los-alamitos", soon, 3, { key: "cold-boot", name: "Cold Boot", trainer: "Cold Trainer" });
  const first = await countTables(() => game.loadBoard(jay, filters()));
  assert.equal(names(first.value).includes("Cold Boot"), true);
  assert.equal(first.counts.entries > 0, true);
  const second = await countTables(() => game.loadBoard(jay, filters()));
  assert.equal(names(second.value).includes("Cold Boot"), true);
  assert.equal(second.counts.entries, 0);
});

test("refreshing entries ahead drops a cached board", async () => {
  await card("los-alamitos", soon, 1, { track: "Los Alamitos", raceClass: "Claiming", claiming: "$10,000" });
  await entry("los-alamitos", soon, 1, { key: "cached-filly", name: "Cached Filly" });
  const first = await game.loadBoard(jay, filters());
  assert.equal(names(first).includes("Cached Filly"), true);
  ahead.acceptStoredCards([memoryCard(soon, "gulfstream-park", "Gulfstream Park", "Memory Claimer", 8000)]);
  const cached = await countTables(() => game.loadBoard(jay, filters()));
  assert.equal(names(cached.value).includes("Memory Claimer"), false);
  assert.equal(cached.counts.entries, 0);
  process.env.FEATURE_ENTRIES_AHEAD = "on";
  await ahead.refreshEntriesAhead();
  await game.warmSharedBoard();
  const refreshed = await game.loadBoard(jay, filters());
  const horse = findEntry(refreshed, "Memory Claimer");
  assert.ok(horse);
  assert.equal(horse.source, "entries_ahead");
  assert.equal(horse.claimingPrice, 8000);
  assert.equal(names(refreshed).includes("Cached Filly"), true);
});

test("a formfav capture that writes cards drops the cached board", async () => {
  await card("los-alamitos", soon, 1, { track: "Los Alamitos", raceClass: "Claiming", claiming: "$10,000" });
  await entry("los-alamitos", soon, 1, { key: "cached-filly", name: "Cached Filly" });
  const first = await game.loadBoard(jay, filters());
  assert.equal(names(first).includes("Cached Filly"), true);
  await card("delta-downs", soon, 2, { track: "Delta Downs", raceClass: "Claiming", claiming: "$16,000" });
  await entry("delta-downs", soon, 2, { key: "after-capture", name: "After Capture" });
  const cached = await countTables(() => game.loadBoard(jay, filters()));
  assert.equal(names(cached.value).includes("After Capture"), false);
  assert.equal(cached.counts.entries, 0);

  process.env.FORMFAV_ARCHIVE = "on";
  installMeetings([index.indexToday()]);
  await index.refreshIndex();
  const captured = await capture.captureCards();
  assert.equal(captured.races >= 1, true);
  await game.warmSharedBoard();
  const opened = await game.loadBoard(jay, filters());
  assert.equal(names(opened).includes("After Capture"), true);
  assert.equal(names(opened).includes("Cached Filly"), true);
});
