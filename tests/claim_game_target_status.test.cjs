const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, raceDate;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  raceDate = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-targets@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-targets@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-targets@example.test", displayName: "Jay Admin", role: "admin", email: "jay-targets@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.setClaimGameNow(null);
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}

test("My Targets status saves for a watched horse that has no value-report row", async () => {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, conditions, claiming, country, status, start_time, timezone)
     values ('gallops', $1, 'oaklawn-park', 5, 'Oaklawn Park', 'Claiming', 'Claiming $16,000', 'Claiming $16,000', '$16,000', 'us', 'open', $2, 'America/Chicago')`,
    [raceDate, raceDate + "T21:00:00Z"],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values ('gallops', $1, 'oaklawn-park', 5, 'gallops|chiringo', 'Chiringo', 'horse', 8, 'Sire A', 'Dam A', false)`,
    [raceDate],
  );
  game.clearClaimBoardCache();

  const horseKey = game.claimHorseKey("Chiringo", raceDate, "Oaklawn Park");
  assert.equal(horseKey, "chiringo|" + raceDate + "|oaklawn-park");

  const watched = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: {
      horseKey,
      horseName: "Chiringo",
      raceDate,
      track: "Oaklawn Park",
      raceNumber: 5,
      claimingPrice: 16000,
      postTimeAlert: true,
    },
  });
  assert.equal(watched.status, 201, JSON.stringify(watched.data));
  assert.equal(watched.data.item.horseKey, horseKey);
  assert.equal(watched.data.item.valueEntryId, null);
  assert.equal(watched.data.item.status, "watching");

  const encoded = await call("/api/claim-game/scout-briefs/" + encodeURIComponent(horseKey), {
    method: "PATCH",
    body: { status: "targeting" },
  });
  assert.equal(encoded.status, 200, JSON.stringify(encoded.data));
  assert.equal(encoded.data.brief.status, "shortlisted");
  assert.equal(encoded.data.brief.horseKey, horseKey);

  const listed = await call("/api/claim-game/watchlist");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.items[0].status, "shortlisted");
  assert.equal(listed.data.items[0].reviewStatus, "shortlisted");

  const board = await call("/api/claim-game/board?watchlistOnly=1&limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const target = (board.data.entries || []).find((entry) => entry.horseName === "Chiringo")
    || (board.data.tiers || []).flatMap((tier) => tier.entries || []).find((entry) => entry.horseName === "Chiringo");
  assert.ok(target, JSON.stringify(board.data).slice(0, 400));
  assert.equal(target.status, "shortlisted");
  assert.equal(target.watchlistItem.status, "shortlisted");

  const stored = await db.query("select review_status from claim_game_watchlist where horse_key = $1", [horseKey]);
  assert.equal(stored.rows[0].review_status, "shortlisted");
  const invented = await db.query("select count(*)::int as n from claim_game_value_entries where horse_name = 'Chiringo'");
  assert.equal(invented.rows[0].n, 0);

  const missing = await call("/api/claim-game/scout-briefs/" + encodeURIComponent("nobody|" + raceDate + "|oaklawn-park"), {
    method: "PATCH",
    body: { status: "targeting" },
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, "scout_brief_not_found");
});
