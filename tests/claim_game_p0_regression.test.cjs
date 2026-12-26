// Hermetic Claim Game P0/P1 regressions: free beta copy, consent-read fallback,
// My Targets field parity, past-race archive, and watchlist pre-race alerts.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ALERT_RULES = "off";
process.env.ALERT_SCHEDULER = "off";
process.env.ALERT_PRE_RACE = "on";
process.env.ALERT_PRE_RACE_BROADCAST = "off";
process.env.CLAIM_BOARD_CACHE = "on";
process.env.USER_CACHE = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");
const alerts = require("../dist/lib/preRaceAlerts");
const pedigree = require("../dist/lib/claimPedigreeEnrich");
const cache = require("../dist/lib/userCache");
const { notifySettled } = require("../dist/lib/notify");

const memberId = "a1111111-1111-4111-8111-111111111111";
const watcherId = "b2222222-2222-4222-8222-222222222222";
const quietId = "c3333333-3333-4333-8333-333333333333";
const dualId = "d4444444-4444-4444-8444-444444444444";
const adminId = "e5555555-5555-4555-8555-555555555555";

let database, db, server, origin, member, admin, today, soon, past;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  past = "2026-12-19";
  const people = [
    [memberId, "member-p0@example.test", "Mia", "Member", "member"],
    [watcherId, "watch-p0@example.test", "Wes", "Watch", "member"],
    [quietId, "quiet-p0@example.test", "Quinn", "Quiet", "member"],
    [dualId, "dual-p0@example.test", "Dee", "Dual", "member"],
    [adminId, "admin-p0@example.test", "Ada", "Admin", "admin"],
  ];
  for (const [id, email, first, last, role] of people) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
    if (role === "admin") await db.query("update accounts set platform_role='admin' where id=$1", [id]);
  }
  member = auth.createSession({ id: memberId, username: "member-p0@example.test", displayName: "Mia Member", role: "member", email: "member-p0@example.test" });
  admin = auth.createSession({ id: adminId, username: "admin-p0@example.test", displayName: "Ada Admin", role: "admin", email: "admin-p0@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  alerts.setPreRaceRaceSource(null);
  game.setClaimGameNow(null);
  game.holdClaimBoardBuild(null);
  game.clearClaimBoardCache();
  cache.clearUserCache();
  pedigree.clearClaimPedigreeCache();
  if (member) auth.destroySession(member);
  if (admin) auth.destroySession(admin);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(path, { method = "GET", body, who = member } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}

function failConsents() {
  const original = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table !== "claim_game_consents") return original(table);
    const failed = { data: null, error: { message: "database_busy", code: "" } };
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

function sheet() {
  return {
    meta: { title: "P0 picks", generated: "2026-12-18 09:15 AM MT", counts: { claiming_races: 1 } },
    counts: { total_entries: 1, unique_horses_cached: 1 },
    standouts_by_tier: { "$10k-$24k": [{ horse: "Skull My Love", date: soon, race: 4, track: "Otago", claiming_price: 16000 }] },
    inventory: {
      "$10k-$24k": [
        {
          horse: "Skull My Love",
          why_value: "own black type; stakes placed; career earnings $84,000.",
          age_2026: 5,
          entry: {
            track: "Otago",
            track_slug: "otago",
            date: soon,
            race: 4,
            program: "3",
            post_mt: "1:40 PM MT",
            post_track_local: "3:40 PM track local",
            distance_surface: "6F, Dirt",
            race_conditions: "$16,000 Claiming",
            claiming_price: 16000,
            tier: "$10k-$24k",
            purse: "$32,000",
            optional_claiming: false,
            also_eligible: false,
            scratched_on_entries: false,
            trainer: "Test Trainer",
            jockey: "Test Jockey",
            flags: [],
          },
          sex: { value: "mare", sex_line: "MARE", breeding_future_category: "breeding_future", is_gelding: false },
          pedigree: { sire: "Sire A", dam: "Dam A", dam_sire: "Dam Sire A", pedigree_line: "Sire A x Dam A" },
          value_evidence: {
            own_black_type: { confirmed: true, text: "At 4: 2nd Example S", source: "stored" },
            first_dam: { dam_name: "Dam A", dam_black_type_confirmed: true, dam_black_type_text: "Dam A won a stakes.", checked: true, sources: [] },
            record_and_earnings: { record: "12 sts: 3-2-1", earnings_usd: 84000 },
            sales_history: { sales_pq: null, catalog_sales: null, max_sale_price_usd: 25000, sources: [] },
          },
          layoff: { checked: false },
          vets_list: { checked: false, on_list: null, status_note: "Not checked", sources: [] },
        },
      ],
    },
  };
}

test("free-mode status and consent copy never mention $99/month billing", async () => {
  const status = await call("/api/claim-game/status");
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.hasAccess, true);
  assert.equal(status.data.free, true);
  assert.equal(status.data.priceFormatted, "Free");
  assert.equal(status.data.priceCents, 0);
  assert.match(status.data.consentText, /free right now/i);
  assert.match(status.data.consentText, /beta/i);
  assert.doesNotMatch(JSON.stringify(status.data), /\$99\/month|billed monthly/i);
  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const picks = await call("/api/claim-game/picks?limit=20");
  assert.equal(picks.status, 200, JSON.stringify(picks.data));
});

test("a transient consent read does not return 402 CONSENT_REQUIRED", async () => {
  game.clearClaimBoardCache();
  const restore = failConsents();
  try {
    const status = await call("/api/claim-game/status");
    assert.equal(status.status, 200, JSON.stringify(status.data));
    assert.equal(status.data.available, true);
    assert.equal(status.data.hasAccess, true);
    assert.notEqual(status.data.code, "CONSENT_REQUIRED");
    const board = await call("/api/claim-game/board");
    assert.equal(board.status, 200, JSON.stringify(board.data));
    assert.notEqual(board.data.code, "CONSENT_REQUIRED");
    const picks = await call("/api/claim-game/picks?limit=20");
    assert.equal(picks.status, 200, JSON.stringify(picks.data));
    assert.notEqual(picks.data.code, "CONSENT_REQUIRED");
  } finally {
    restore();
  }
});

test("My Targets returns the same live black-type, stakes, and comps fields as Top 20 Picks", async () => {
  const imported = await call("/api/claim-game/value-reports", { method: "POST", who: admin, body: sheet() });
  assert.equal(imported.status, 201, JSON.stringify(imported.data));
  game.clearClaimBoardCache();
  picks.forgetClaimPicks(memberId);
  cache.clearUserCache();
  const weekly = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
  const pick = (weekly.data.picks || []).find((row) => row.horseName === "Skull My Love");
  assert.ok(pick, JSON.stringify(weekly.data).slice(0, 500));
  assert.equal(pick.ownBlackType, true);

  const watched = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: {
      horseName: "Skull My Love",
      raceDate: soon,
      trackName: "Otago",
      raceNumber: 4,
      claimingPrice: 16000,
      postTimeAlert: true,
    },
  });
  assert.equal(watched.status, 201, JSON.stringify(watched.data));

  await db.query(
    `insert into claim_game_watchlist (user_id, horse_key, horse_name, race_date, track_name, race_number, claiming_price, alert_before_post)
     values ($1, $2, 'Old Otago', $3, 'Otago', 2, 12000, false)`,
    [memberId, "old-otago|" + past + "|otago", past],
  );

  const listed = await call("/api/claim-game/watchlist");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const target = (listed.data.items || []).find((row) => row.horseName === "Skull My Love");
  assert.ok(target, JSON.stringify(listed.data));
  assert.equal(target.ownBlackType, pick.ownBlackType);
  assert.deepEqual(target.stakesWins, pick.stakesWins);
  assert.deepEqual(target.stakesPlaced, pick.stakesPlaced);
  assert.deepEqual(target.commercialValueEstimate, pick.commercialValueEstimate);
  assert.equal(target.scoreBreakdown?.factorsTotalCount, pick.scoreBreakdown?.factorsTotalCount);
  assert.equal((listed.data.items || []).some((row) => row.horseName === "Old Otago"), false);
  assert.equal((listed.data.pastTargets || []).some((row) => row.horseName === "Old Otago"), true);
  assert.equal((listed.data.archivedTargets || []).some((row) => row.horseName === "Old Otago"), true);

  const withPast = await call("/api/claim-game/watchlist?includePast=true");
  assert.equal(withPast.status, 200, JSON.stringify(withPast.data));
  assert.equal((withPast.data.items || []).some((row) => row.horseName === "Old Otago"), true);
});

test("cold Claim Game reads answer together for status, picks, entries, watchlist, and scout rules", async () => {
  const started = Date.now();
  const [status, picks, entries, watchlist, rules] = await Promise.all([
    call("/api/claim-game/status"),
    call("/api/claim-game/picks?limit=20&window=week"),
    call("/api/claim-game/entries"),
    call("/api/claim-game/watchlist"),
    call("/api/claim-game/scout-rules"),
  ]);
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(picks.status, 200, JSON.stringify(picks.data));
  assert.equal(entries.status, 200, JSON.stringify(entries.data));
  assert.equal(watchlist.status, 200, JSON.stringify(watchlist.data));
  assert.equal(rules.status, 200, JSON.stringify(rules.data));
  assert.equal(Date.now() - started < 15_000, true);
});

test("pre-race alerts read Claim Game watchlist rows and dedupe against Virtual Stayblz follows", async () => {
  await db.query("delete from chat_alerts where kind in ('pre_race_followed','pre_race_community')");
  await db.query(
    `insert into claim_game_watchlist (user_id, horse_key, horse_name, race_date, track_name, race_number, claiming_price, alert_before_post)
     values
       ($1, 'watch-on', 'Watch Only', '2026-12-25', 'Parx Racing', 4, 10000, true),
       ($2, 'watch-off', 'Quiet Horse', '2026-12-25', 'Parx Racing', 4, 10000, false),
       ($3, 'watch-dual', 'Barn Star', '2026-12-25', 'Gulfstream Park', 9, 10000, true)`,
    [watcherId, quietId, dualId],
  );
  await db.query(
    "insert into virtual_horses(user_id, added_by, source, name, formfav_name, formfav_code, formfav_key, formfav_linked_at) values($1,$1,'formfav','Barn Star','Barn Star','gallops','gallops|barn star', now())",
    [dualId],
  );

  const NOW = Date.parse("2026-12-25T20:00:00.000Z");
  alerts.setPreRaceRaceSource(() => [
    {
      date: "2026-12-25",
      code: "gallops",
      slug: "parx",
      track: "Parx Racing",
      country: "us",
      raceNumber: 4,
      startTime: new Date(NOW + 10 * 60_000).toISOString(),
      status: "pending",
      abandoned: false,
      runners: [
        { name: "Watch Only", scratched: false },
        { name: "Quiet Horse", scratched: false },
      ],
    },
    {
      date: "2026-12-25",
      code: "gallops",
      slug: "gulfstream",
      track: "Gulfstream Park",
      country: "us",
      raceNumber: 9,
      startTime: new Date(NOW + 10 * 60_000).toISOString(),
      status: "pending",
      abandoned: false,
      runners: [{ name: "Barn Star", scratched: false }],
    },
  ]);

  await alerts.runPreRaceAlerts(NOW);
  await notifySettled();

  const watched = (await db.query("select chat_title as title, ref from chat_alerts where user_id=$1 and kind='pre_race_followed' order by created_at", [watcherId])).rows;
  assert.equal(watched.some((row) => /Watch Only races in 10 min/.test(row.title)), true);
  const quiet = (await db.query("select 1 from chat_alerts where user_id=$1 and kind='pre_race_followed'", [quietId])).rows;
  assert.equal(quiet.length, 0);
  const dual = (await db.query("select ref from chat_alerts where user_id=$1 and kind='pre_race_followed'", [dualId])).rows;
  const tenMin = dual.filter((row) => String(row.ref || "").startsWith("prerace:") && !String(row.ref || "").startsWith("prerace-day:"));
  assert.equal(tenMin.length, 1);
});

test("1st-dam black type matches normalized dam names across several horses", async () => {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  pedigree.clearClaimPedigreeCache();
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from claim_game_pedigree_cache");
  await db.query("delete from claim_game_horse_black_type");
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, conditions, claiming, country, status)
     values
       ('gallops', $1, 'gulfstream', 1, 'Gulfstream Park', 'Claiming $10,000', 'Fillies & Mares', '$10,000', 'us', 'open'),
       ('gallops', $1, 'gulfstream', 2, 'Gulfstream Park', 'Allowance', 'Open', null, 'us', 'open')`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values
       ('gallops', $1, 'gulfstream', 1, 'gallops|knocked out', 'Knocked Out', 'mare', 5, 'Sire A', 'Taylor''s Tourist', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|tour guest', 'Tour Guest', 'filly', 3, 'Sire B', 'TAYLOR''S TOURIST (KY)', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|apostrophe kid', 'Apostrophe Kid', 'filly', 4, 'Sire C', 'Taylor''s  Tourist', false),
       ('gallops', $1, 'gulfstream', 2, 'gallops|allowance tourist', 'Allowance Tourist', 'mare', 6, 'Sire D', 'Taylor''s Tourist (IRE)', false),
       ('gallops', $1, 'gulfstream', 1, 'gallops|plain runner', 'Plain Runner', 'filly', 4, 'Sire E', 'Plain Dam', false)`,
    [soon],
  );
  await db.query(
    `insert into claim_game_pedigree_cache (name_key, horse_name, sex, own_checked, own_black_type, own_black_type_text, source)
     values ('taylors tourist', 'Taylor''s Tourist', 'mare', true, true, '1st Tourist Stakes', 'gemini')`,
  );
  await db.query(
    `insert into claim_game_horse_black_type (horse_key, horse_name, own_stakes_winner, own_black_type_text, source)
     values ('taylors tourist', 'Taylor''s Tourist', true, '1st Tourist Stakes', 'gemini')`,
  );

  const anyRace = await call("/api/claim-game/board?days=14&limit=50&signal=dam");
  assert.equal(anyRace.status, 200, JSON.stringify(anyRace.data));
  const names = [...new Set([
    ...(anyRace.data.entries || []),
    ...(anyRace.data.tiers || []).flatMap((tier) => tier.entries || []),
    ...(anyRace.data.valueTiers || []).flatMap((tier) => tier.entries || []),
  ].map((entry) => entry.horseName))];
  assert.equal(names.includes("Knocked Out"), true, names.join(", "));
  assert.equal(names.includes("Tour Guest"), true, names.join(", "));
  assert.equal(names.includes("Apostrophe Kid"), true, names.join(", "));
  assert.equal(names.includes("Allowance Tourist"), true, names.join(", "));
  assert.equal(names.includes("Plain Runner"), false, names.join(", "));
  assert.equal(anyRace.data.total >= 4, true, `expected at least 4 dam matches, got ${anyRace.data.total}`);

  const claiming = await call("/api/claim-game/board?days=14&limit=50&claimingOnly=1&signal=dam");
  assert.equal(claiming.data.total >= 3, true, JSON.stringify(claiming.data.total));
  const nonClaiming = await call("/api/claim-game/board?days=14&limit=50&nonClaiming=1&signal=dam");
  assert.equal((nonClaiming.data.entries || []).some((entry) => entry.horseName === "Allowance Tourist")
    || (nonClaiming.data.tiers || []).flatMap((tier) => tier.entries || []).some((entry) => entry.horseName === "Allowance Tourist"), true);
});

test("status and board reads do not wait on a held background rebuild", async () => {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  const warm = await call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));

  let release;
  game.holdClaimBoardBuild(new Promise((resolve) => { release = resolve; }));
  game.refreshClaimBoardCache();

  const started = Date.now();
  const [status, board] = await Promise.all([
    call("/api/claim-game/status"),
    call("/api/claim-game/board?days=14&limit=15&offset=0&sort=hottest"),
  ]);
  const elapsed = Date.now() - started;
  release();
  game.holdClaimBoardBuild(null);
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(elapsed < 1500, true, `status and board waited ${elapsed}ms on a held rebuild`);
});
