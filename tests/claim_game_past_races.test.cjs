const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const archive = require("../dist/lib/resultsArchive");

const jay = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, admin, today;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-past@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-past@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-past@example.test", displayName: "Jay Admin", role: "admin", email: "jay-past@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.setClaimGameNow(null);
  archive.resetResultsArchive();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return { status: response.status, data: await response.json() };
}

function names(board) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  const listed = board.entries || [];
  return [...new Set([...listed, ...valued, ...rest].map((entry) => entry.horseName))];
}

async function aheadCard(date, code, slug, track, races) {
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, $2, $3, 'us', $4, $5::jsonb)`,
    [date, code, slug, track, JSON.stringify(races)],
  );
}

test("a Meadowlands harness clock with no AM/PM drops after that printed night post", async () => {
  await aheadCard(today, "harness", "meadowlands", "Meadowlands", [
    {
      number: 1,
      name: "Pace",
      raceClass: "Claiming Handicap",
      claimingPrice: 12500,
      startTime: "6:20",
      timezone: "America/New_York",
      runners: [{ name: "Sleazyandincharge", scratched: false, trainer: "Ralph R Silvestri", claimingPrice: 12500 }],
    },
    {
      number: 12,
      name: "Pace",
      raceClass: "Claiming Handicap",
      claimingPrice: 10500,
      startTime: "10:55",
      timezone: "America/New_York",
      runners: [{ name: "Late Night Pace", scratched: false, trainer: "Ralph R Silvestri", claimingPrice: 10500 }],
    },
  ]);
  game.setClaimGameNow(new Date(today + "T22:00:00Z"));
  game.clearClaimBoardCache();
  const beforeLate = await call("/api/claim-game/board?limit=50");
  assert.equal(beforeLate.status, 200, JSON.stringify(beforeLate.data));
  assert.equal(names(beforeLate.data).includes("Sleazyandincharge"), true);
  assert.equal(names(beforeLate.data).includes("Late Night Pace"), true);

  game.setClaimGameNow(new Date(today + "T23:30:00Z"));
  game.clearClaimBoardCache();
  const afterFirst = await call("/api/claim-game/board?date=" + today + "&limit=50");
  assert.equal(names(afterFirst.data).includes("Sleazyandincharge"), false);
  assert.equal(names(afterFirst.data).includes("Late Night Pace"), true);
  const kept = (afterFirst.data.entries || []).find((row) => row.horseName === "Late Night Pace");
  assert.equal(kept.postTime, "10:55");
});

test("with no post time, a start drops when that race or a later race already has a chart", async () => {
  await aheadCard(today, "gallops", "parx-racing", "Parx Racing", [
    {
      number: 3,
      name: "Claiming",
      raceClass: "Claiming $8,000",
      claimingPrice: 8000,
      startTime: null,
      runners: [{ name: "Charted Parx", scratched: false, trainer: "Parx Trainer", claimingPrice: 8000 }],
    },
    {
      number: 8,
      name: "Claiming",
      raceClass: "Claiming $8,000",
      claimingPrice: 8000,
      startTime: null,
      runners: [{ name: "Still Open Parx", scratched: false, trainer: "Parx Trainer", claimingPrice: 8000 }],
    },
  ]);
  await db.query(
    `insert into results_archive_races (race_date, track_slug, track_name, country, code, race_number, source, finishing_order)
     values ($1, 'parx-racing', 'Parx Racing', 'us', 'gallops', 3, 'test', '[]'::jsonb)`,
    [today],
  );
  archive.resetResultsArchive();
  game.setClaimGameNow(new Date(today + "T20:00:00Z"));
  game.clearClaimBoardCache();
  const board = await call("/api/claim-game/board?limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(names(board.data).includes("Charted Parx"), false);
  assert.equal(names(board.data).includes("Still Open Parx"), true);
});

test("Sam Houston Race Park counts trainers printed on the entries-ahead card", async () => {
  await aheadCard(game.addDays(today, 4), "gallops", "sam-houston", "Sam Houston", [
    {
      number: 1,
      name: "Allowance",
      raceClass: "Allowance",
      startTime: game.addDays(today, 4) + "T00:30:00Z",
      runners: [
        { name: "RB PROM QUEEN", scratched: false, trainer: "Jay Torrez" },
        { name: "WMA MADJIC", scratched: false, trainer: "Iram Vargas" },
      ],
    },
  ]);
  const houston = await call("/api/claim-game/track-trainers?track=Sam%20Houston%20Race%20Park");
  assert.equal(houston.status, 200, JSON.stringify(houston.data));
  assert.equal(houston.data.trainers.some((row) => row.name === "Jay Torrez"), true);
  assert.equal(houston.data.trainers.some((row) => row.name === "Iram Vargas"), true);
  assert.equal(houston.data.trainers.length >= 2, true);
});
