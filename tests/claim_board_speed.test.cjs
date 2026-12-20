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
const cache = require("../dist/lib/userCache");

const jay = "c3333333-3333-4333-8333-333333333333";
const DAM = "Miz Ida won the G3 Valley View S. and G3 Mint Julep H., earning $484,998, and this stored dam line is longer than the board clip so the weekly pick has to keep every word of the stakes record.";

let database, db, server, origin, admin, today;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(admin);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
  delete process.env.CLAIM_BOARD_CACHE;
  delete process.env.USER_CACHE;
  cache.clearUserCache();
  game.clearClaimBoardCache();
});

async function call(path, { method = "GET", body } = {}) {
  const started = Date.now();
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json(), ms: Date.now() - started };
}

function boardEntries(board) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries);
  const seen = new Set(valued.map((entry) => entry.horseName));
  const rest = (board.tiers || []).flatMap((tier) => tier.entries).filter((entry) => !seen.has(entry.horseName));
  return [...valued, ...rest];
}

test("warm Claim Game board and weekly picks reuse the built board and keep watch, notes, and pick text", async () => {
  const raceDate = game.addDays(today, 2);
  const imported = await call("/api/claim-game/value-reports", {
    method: "POST",
    body: {
      meta: { title: "Warm board speed", generated: "2026-12-19 07:00 PM MT" },
      inventory: {
        "$50k+": [
          {
            horse: "Scout Filly",
            why_value: "own black type; black-type first dam; career earnings $246,446 (4.9x $50,000 tag).",
            entry: {
              track: "Delta Downs",
              date: raceDate,
              race: 2,
              claiming_price: 55000,
              tier: "$50k+",
            },
            sex: { value: "filly", breeding_future_category: "breeding_future", is_gelding: false },
            pedigree: { sire: "Army Mule", dam: "Miz Ida", dam_sire: "Desert Party" },
            value_evidence: {
              own_black_type: { confirmed: true, text: "At 3: 3rd Mike Lee S" },
              first_dam: { dam_name: "Miz Ida", dam_black_type_confirmed: true, dam_black_type_text: DAM },
              record_and_earnings: { record: "11 sts: 3-5-3", earnings_usd: 246446 },
            },
          },
        ],
      },
    },
  });
  assert.equal(imported.status, 201, JSON.stringify(imported.data));

  const reads = { briefs: 0, watch: 0, actions: 0, entries: 0, rules: 0 };
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "claim_game_scout_briefs") reads.briefs += 1;
    if (table === "claim_game_watchlist") reads.watch += 1;
    if (table === "claim_game_value_actions") reads.actions += 1;
    if (table === "claim_game_value_entries") reads.entries += 1;
    if (table === "claim_game_scout_rules") reads.rules += 1;
    return originalFrom(table);
  };

  try {
    const firstBoard = await call("/api/claim-game/board?limit=60&offset=0");
    assert.equal(firstBoard.status, 200, JSON.stringify(firstBoard.data).slice(0, 200));
    const firstPicks = await call("/api/claim-game/picks?limit=20");
    assert.equal(firstPicks.status, 200, JSON.stringify(firstPicks.data).slice(0, 200));
    assert.equal(firstPicks.data.picks[0].horseName, "Scout Filly");
    assert.match(firstPicks.data.picks[0].firstDamText, /Miz Ida won the G3 Valley View/);
    assert.equal(firstPicks.data.picks[0].firstDamText.length > 180, true);

    const afterWarm = { ...reads };
    const summary = await call("/api/claim-game/board?summaryOnly=1&limit=10");
    const page = await call("/api/claim-game/board?limit=60&offset=0");
    const picks = await call("/api/claim-game/picks?limit=20");
    assert.equal(summary.status, 200);
    assert.equal(page.status, 200);
    assert.equal(picks.status, 200);
    assert.equal(summary.ms < 800, true, "warm summary board took " + summary.ms + "ms");
    assert.equal(page.ms < 800, true, "warm board page took " + page.ms + "ms");
    assert.equal(picks.ms < 800, true, "warm weekly picks took " + picks.ms + "ms");
    assert.equal(reads.briefs, afterWarm.briefs, "warm board re-read scout briefs");
    assert.equal(reads.watch, afterWarm.watch, "warm board re-read the watchlist");
    assert.equal(reads.actions, afterWarm.actions, "warm board re-read review rows");
    assert.equal(reads.entries, afterWarm.entries, "warm board rebuilt the shared horses");
    assert.equal(reads.rules, afterWarm.rules, "warm picks re-read scout rules");
    assert.equal(summary.data.summaryOnly === true || Array.isArray(summary.data.standouts), true);
    assert.equal(page.data.limit, 60);
    assert.equal(page.data.offset, 0);
    assert.deepEqual(
      picks.data.picks.map((pick) => ({ horseName: pick.horseName, firstDamText: pick.firstDamText, scoutBrief: pick.scoutBrief, whySummary: pick.whySummary })),
      firstPicks.data.picks.map((pick) => ({ horseName: pick.horseName, firstDamText: pick.firstDamText, scoutBrief: pick.scoutBrief, whySummary: pick.whySummary })),
    );

    const horse = boardEntries(page.data).find((entry) => entry.horseName === "Scout Filly");
    assert.ok(horse);
    const watched = await call("/api/claim-game/watchlist", {
      method: "POST",
      body: {
        entryId: horse.valueEntryId || horse.id,
        horseName: horse.horseName,
        raceDate: horse.raceDate,
        track: horse.trackName,
        raceNumber: horse.raceNumber,
        claimingPrice: horse.claimingPrice,
        postTimeAlert: true,
        scoutNotes: "Keep the warm watch.",
      },
    });
    assert.equal(watched.status, 201, JSON.stringify(watched.data));
    const afterWatch = await call("/api/claim-game/board?limit=60&offset=0");
    const watchedHorse = boardEntries(afterWatch.data).find((entry) => entry.horseName === "Scout Filly");
    assert.equal(watchedHorse.watchlistItem.postTimeAlert, true);
    assert.equal(watchedHorse.watchlistItem.scoutNotes, "Keep the warm watch.");
    const status = await call("/api/claim-game/scout-briefs/" + (horse.valueEntryId || horse.id), {
      method: "PATCH",
      body: { status: "targeting" },
    });
    assert.equal(status.status, 200, JSON.stringify(status.data));
    const afterStatus = await call("/api/claim-game/board?limit=60&offset=0");
    const targeted = boardEntries(afterStatus.data).find((entry) => entry.horseName === "Scout Filly");
    assert.equal(targeted.status, "shortlisted");
    const picksAfter = await call("/api/claim-game/picks?limit=20");
    assert.equal(picksAfter.data.picks[0].horseName, "Scout Filly");
    assert.match(picksAfter.data.picks[0].firstDamText, /Miz Ida won the G3 Valley View/);
  } finally {
    supabase.from = originalFrom;
  }
});
