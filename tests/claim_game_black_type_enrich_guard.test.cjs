const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.USER_CACHE = "on";
process.env.CLAIM_BOARD_CACHE = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const enrich = require("../dist/lib/entriesEnrich");
const cache = require("../dist/lib/userCache");
const pedigree = require("../dist/lib/claimPedigreeEnrich");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 3);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-bt-guard@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-bt-guard@example.test", "Jay", "Admin"]);
  admin = auth.createSession({
    id: jay,
    username: "jay-bt-guard@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-bt-guard@example.test",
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
  delete process.env.USER_CACHE;
  delete process.env.CLAIM_BOARD_CACHE;
});

async function call(path) {
  const started = Date.now();
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return { status: response.status, data: await response.json(), ms: Date.now() - started };
}

function boardNames(board) {
  const listed = board.entries || [];
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...new Set([...listed, ...valued, ...rest].map((entry) => entry.horseName))];
}

function blankEntry(fields) {
  return {
    horseKey: fields.horseName.toLowerCase(),
    horseName: fields.horseName,
    dam: fields.dam ?? null,
    ownBlackType: false,
    ownBlackTypeText: null,
    damBlackType: false,
    damBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    damStakesWinner: null,
    damStakesPlaced: null,
    firstDamText: null,
    value: null,
    blackTypeNotes: null,
    sex: fields.sex ?? "filly",
    age: fields.age ?? 3,
    raceConditions: "Fillies & Mares",
    raceType: "Claiming $10,000",
    isClaiming: true,
    claimingPrice: 10000,
    raceDate: soon,
  };
}

function watchQueries() {
  const seen = [];
  const original = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const builder = original(table);
    const state = { table, usedIn: false, usedRange: false };
    const wrap = (target) =>
      new Proxy(target, {
        get(obj, prop) {
          const value = obj[prop];
          if (prop === "in") {
            return (column, values) => {
              state.usedIn = true;
              seen.push({ table, column, size: Array.isArray(values) ? values.length : 0, scan: false });
              return wrap(value.call(obj, column, values));
            };
          }
          if (prop === "range") {
            return (from, to) => {
              state.usedRange = true;
              if ((table === "formfav_horses" || table === "racing_horses") && !state.usedIn) {
                seen.push({ table, column: null, size: 0, scan: true });
              }
              return wrap(value.call(obj, from, to));
            };
          }
          if (typeof value === "function") {
            return (...args) => {
              const next = value.apply(obj, args);
              return next && typeof next === "object" ? wrap(next) : next;
            };
          }
          return value;
        },
      });
    return wrap(builder);
  };
  return {
    seen,
    restore() {
      supabase.from = original;
    },
  };
}

function failConsents() {
  const original = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table !== "claim_game_consents") return original(table);
    const failed = {
      data: null,
      error: { message: "database_busy", code: "" },
    };
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      limit() { return Promise.resolve(failed); },
    };
    return chain;
  };
  return () => {
    supabase.from = original;
  };
}

test("large black-type enrichment chunks PostgREST IN lists and skips a full horse-table scan", async () => {
  pedigree.clearClaimPedigreeCache();
  const entries = [];
  for (let index = 1; index <= 180; index += 1) {
    const horseName = `Batch Filly ${index}`;
    const dam = `Batch Dam ${index}`;
    entries.push(blankEntry({ horseName, dam }));
    await db.query(
      "insert into formfav_horses (horse_key, code, horse_name, last_date) values ($1, 'gallops', $2, '2026-11-21')",
      [`gallops|batch filly ${index}`, horseName],
    );
  }
  const watched = watchQueries();
  try {
    await game.fillMissingBlackTypeText(entries);
  } finally {
    watched.restore();
  }
  const inSizes = watched.seen.filter((row) => row.size > 0).map((row) => row.size);
  assert.equal(inSizes.length > 0, true, "enrichment should issue chunked IN lookups");
  assert.equal(Math.max(...inSizes) <= enrich.FACT_IN_CHUNK, true, `largest IN list was ${Math.max(...inSizes)}`);
  assert.equal(watched.seen.some((row) => row.scan), false, "large enrichment must not page the whole horse table");
});

test("a failed black-type enrichment lookup does not take Claim Game down", async () => {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  const original = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "formfav_horses" || table === "formfav_starts" || table === "racing_horses") {
      const failed = { data: null, error: { message: "database_busy", code: "" } };
      const chain = new Proxy(function () {}, {
        get(_target, prop) {
          if (prop === "then") return (resolve) => resolve(failed);
          return () => chain;
        },
      });
      return chain;
    }
    return original(table);
  };
  try {
    const entries = [blankEntry({ horseName: "Safe Filly", dam: "Safe Dam" })];
    await game.fillMissingBlackTypeText(entries);
    assert.equal(entries[0].horseName, "Safe Filly");
  } finally {
    supabase.from = original;
  }

  const board = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const picks = await call("/api/claim-game/picks?limit=20");
  assert.equal(picks.status, 200, JSON.stringify(picks.data));
  const preferences = await call("/api/claim-game/preferences");
  assert.equal(preferences.status, 200, JSON.stringify(preferences.data));
  const watchlist = await call("/api/claim-game/watchlist");
  assert.equal(watchlist.status, 200, JSON.stringify(watchlist.data));
});

test("a transient consent read does not 503 board, picks, preferences, or watchlist", async () => {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  const warm = await call("/api/claim-game/status");
  assert.equal(warm.status, 200);
  assert.equal(warm.data.available, true);

  cache.clearUserCache();
  const restore = failConsents();
  try {
    const status = await call("/api/claim-game/status");
    assert.equal(status.status, 200, JSON.stringify(status.data));
    assert.equal(status.data.available, true);
    const board = await call("/api/claim-game/board?claimingOnly=1&sex=fm&signal=own,dam&limit=15");
    assert.equal(board.status, 200, JSON.stringify(board.data));
    assert.notEqual(board.data.code, "claim_game_unavailable");
    const picks = await call("/api/claim-game/picks?limit=20");
    assert.equal(picks.status, 200, JSON.stringify(picks.data));
    const preferences = await call("/api/claim-game/preferences");
    assert.equal(preferences.status, 200, JSON.stringify(preferences.data));
    const watchlist = await call("/api/claim-game/watchlist");
    assert.equal(watchlist.status, 200, JSON.stringify(watchlist.data));
  } finally {
    restore();
  }

  cache.clearUserCache();
  const recovered = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
});

test("claiming mares and fillies with own or 1st-dam black type stay fast and available", async () => {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  pedigree.clearClaimPedigreeCache();

  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, conditions, claiming, country, status)
     values
       ('gallops', $1, 'gulfstream', 1, 'Gulfstream Park', 'Claiming $10,000', 'Fillies & Mares | 3 Year Olds And Up', '$10,000', 'us', 'open')`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values
       ('gallops', $1, 'gulfstream', 1, 'gallops|guard own filly', 'Guard Own Filly', 'filly', 3, 'Own Sire', 'Own Dam', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|guard dam mare', 'Guard Dam Mare', 'mare', 6, 'Dam Sire', 'Guard Dam', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|guard plain filly', 'Guard Plain Filly', 'filly', 4, 'Plain Sire', 'Plain Dam', false)`,
    [soon],
  );
  const ownHorse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|guard own filly', 'gallops', 'Guard Own Filly', '2026-11-21') returning id",
  )).rows[0];
  const damHorse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|guard dam', 'gallops', 'Guard Dam', '2019-08-01') returning id",
  )).rows[0];
  const ownRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-21', 'gallops', 'gulfstream', 'Gulfstream Park', 'us', 8, 'Autumn Days Stakes', 'Stakes', '1200m', 9) returning id",
  )).rows[0];
  const damRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2019-08-01', 'gallops', 'saratoga', 'Saratoga', 'us', 9, 'Test Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  await db.query(
    "insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1), ($3, $4, 2)",
    [ownRace.id, ownHorse.id, damRace.id, damHorse.id],
  );

  const board = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest&claimingOnly=1&sex=fm&signal=own,dam");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(board.ms < 4000, true, `filtered board took ${board.ms}ms`);
  const names = boardNames(board.data);
  assert.equal(names.includes("Guard Own Filly"), true, names.join(", "));
  assert.equal(names.includes("Guard Dam Mare"), true, names.join(", "));
  assert.equal(names.includes("Guard Plain Filly"), false, names.join(", "));

  const picks = await call("/api/claim-game/picks?limit=20");
  const preferences = await call("/api/claim-game/preferences");
  const watchlist = await call("/api/claim-game/watchlist");
  assert.equal(picks.status, 200, JSON.stringify(picks.data));
  assert.equal(preferences.status, 200, JSON.stringify(preferences.data));
  assert.equal(watchlist.status, 200, JSON.stringify(watchlist.data));
});
