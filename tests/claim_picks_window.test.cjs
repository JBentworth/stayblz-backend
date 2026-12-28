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
const picks = require("../dist/lib/claimPicks");
const windows = require("../dist/lib/claimPicksWindow");

const TODAY = "2026-12-25";
const TOMORROW = "2026-12-26";

function entry(fields) {
  return {
    horseKey: fields.horseKey || fields.horseName,
    horseName: fields.horseName,
    sire: "Sire",
    dam: "Dam",
    damSire: "Dam Sire",
    sex: fields.sex || "filly",
    age: 4,
    trackName: fields.trackName || "Delta Downs",
    trackSlug: "delta-downs",
    raceNumber: fields.raceNumber ?? 3,
    raceDate: fields.raceDate,
    postTime: "1:40 PM MT",
    claimingPrice: fields.claimingPrice ?? 20000,
    purse: fields.purse ?? 80000,
    raceConditions: fields.raceConditions || "$20,000 Claiming",
    isOptionalClaiming: fields.optional === true,
    optionalClaimingNote: null,
    reEntered: false,
    reEnteredNote: null,
    notChecked: ["sales", "vet"],
    watchlistItem: null,
    claimingLabel: "CLAIM FOR $20,000",
    summaryNotes: null,
    crossNotes: null,
    scoutAgentName: null,
    scoutBriefId: null,
    reportId: null,
    reviewStatus: null,
    equibaseUrl: null,
    source: "value_report",
    id: fields.horseName,
    pedigree: null,
    postTimeLocal: "3:40 PM",
    optionalClaimNote: null,
    salesChecked: false,
    vetChecked: false,
    status: null,
    managerNotes: null,
    blackTypeNotes: null,
    sireBookNotes: null,
    riskNotes: "Vet not checked",
    trainer: "Test Trainer",
    jockey: "Test Jockey",
    stayblzProfileUrl: "https://stayblz-app.com/h/example",
    formfavCode: "gallops",
    valueEntryId: null,
    publishedBriefId: null,
    scoutBrief: null,
    value: {
      tier: "$10k-$24k",
      standout: fields.standout === true,
      standoutRank: fields.standout ? 1 : null,
      sortIndex: 1,
      breedingFutureCategory: "breeding_future",
      sex: fields.sex || "filly",
      sexLine: "FILLY — breeding-future prospect",
      isGelding: false,
      age: 4,
      race: {
        track: fields.trackName || "Delta Downs",
        trackSlug: "delta-downs",
        date: fields.raceDate,
        raceNumber: fields.raceNumber ?? 3,
        program: "4",
        postTime: "1:40 PM MT",
        postTimeLocal: "3:40 PM",
        distanceSurface: "6F, Dirt",
        conditions: fields.raceConditions || "$20,000 Claiming",
        restrictions: null,
        claimingPrice: fields.claimingPrice ?? 20000,
        purse: "$80,000",
        purseAmount: fields.purse ?? 80000,
        optionalClaiming: fields.optional === true,
        optionalClaimNote: null,
        alsoEligible: fields.alsoEligible === true,
        scratched: fields.scratched === true,
        scratchNote: null,
        trainer: "Test Trainer",
        jockey: "Test Jockey",
        entriesSource: null,
      },
      pedigree: { sire: "Sire", dam: "Dam", damSire: "Dam Sire", line: null, status: null, source: null },
      ownBlackType: { confirmed: fields.ownBlackType === true, text: fields.ownBlackType ? "At 3: 3rd Mike Lee S" : null, source: null },
      firstDam: { damBlackTypeConfirmed: fields.damBlackType === true, damBlackTypeText: fields.damBlackType ? "Won the Test Stakes" : null },
      record: "11 sts: 3-5-3",
      earningsUsd: fields.earningsToTag ? 100000 : null,
      earningsToTag: fields.earningsToTag ?? null,
      salesHistory: { salesPq: fields.saleToTag ? "KEESEP'24 $90K" : null, catalogSales: null, maxSalePriceUsd: fields.saleToTag ? 90000 : null },
      saleToTag: fields.saleToTag ?? null,
      whyValue: null,
      valueScore: null,
      riskFlags: ["Vet not checked"],
      reEntered: false,
      reEnteredNote: null,
      layoff: { isLongLayoff: fields.layoff === true },
      vetsList: { checked: false, onList: null, statusNote: null, sources: [] },
      notChecked: ["sales", "vet"],
      notCheckedNotes: [],
      sources: {},
      stayblzProfileUrl: null,
      stayblz: {},
      equibaseStatus: null,
      hrnUrl: null,
      formfavCode: "gallops",
      blackTypeNotes: null,
      riskNotes: null,
    },
  };
}

function fillerPool(count, raceDate, startScore = 1.2) {
  return Array.from({ length: count }, (_, i) => entry({
    horseName: `Filler ${raceDate} ${i}`,
    raceDate,
    raceNumber: 10 + i,
    earningsToTag: startScore,
  }));
}

test("omitted window stays the rolling week and parse rejects unknown values", () => {
  assert.equal(picks.parsePicksWindow(undefined), "week");
  assert.equal(picks.parsePicksWindow(""), "week");
  assert.equal(picks.parsePicksWindow("today"), "today");
  assert.equal(picks.parsePicksWindow("TOMORROW"), "tomorrow");
  assert.equal(picks.parsePicksWindow("this-week"), "week");
  assert.equal(picks.parsePicksWindow("yesterday"), null);
  assert.equal(windows.parsePicksWindow(["today"]), "today");
});

test("default week selection stays the same horses as an explicit week window", () => {
  const board = [
    entry({ horseName: "Today Horse", raceDate: TODAY, earningsToTag: 4, ownBlackType: true }),
    entry({ horseName: "Tomorrow Horse", raceDate: TOMORROW, earningsToTag: 3, damBlackType: true }),
    entry({ horseName: "Later Horse", raceDate: game.addDays(TODAY, 3), earningsToTag: 2 }),
    ...fillerPool(18, TODAY),
  ];
  const omitted = picks.selectClaimPicks(board, [], TODAY, 20);
  const week = picks.selectClaimPicks(board, [], TODAY, 20, undefined, "week");
  assert.equal(omitted.window, "week");
  assert.equal(omitted.weekStart, TODAY);
  assert.equal(omitted.weekEnd, game.addDays(TODAY, 6));
  assert.deepEqual(omitted.picks.map((pick) => pick.horseName), week.picks.map((pick) => pick.horseName));
  assert.equal(omitted.picks[0].horseName, "Today Horse");
  assert.equal(omitted.todayPickCount, omitted.windows.today.pickCount);
  assert.equal(omitted.weekPickCount, omitted.picks.length);
});

test("today and tomorrow windows keep only that America/Denver racing date", () => {
  const board = [
    entry({ horseName: "Today Horse", raceDate: TODAY, earningsToTag: 5, ownBlackType: true }),
    entry({ horseName: "Tomorrow Horse", raceDate: TOMORROW, earningsToTag: 4, damBlackType: true }),
    entry({ horseName: "Saturday Horse", raceDate: game.addDays(TODAY, 2), earningsToTag: 6, ownBlackType: true, standout: true }),
    entry({ horseName: "Yesterday Horse", raceDate: game.addDays(TODAY, -1), earningsToTag: 6 }),
  ];
  const today = picks.selectClaimPicks(board, [], TODAY, 20, undefined, "today");
  const tomorrow = picks.selectClaimPicks(board, [], TODAY, 20, undefined, "tomorrow");
  assert.equal(today.window, "today");
  assert.equal(today.windowStart, TODAY);
  assert.equal(today.windowEnd, TODAY);
  assert.deepEqual(today.picks.map((pick) => pick.horseName), ["Today Horse"]);
  assert.deepEqual(today.evaluatedDates, [TODAY]);
  assert.equal(tomorrow.windowStart, TOMORROW);
  assert.deepEqual(tomorrow.picks.map((pick) => pick.horseName), ["Tomorrow Horse"]);
  assert.equal(today.picks.some((pick) => pick.horseName === "Saturday Horse"), false);
  assert.equal(today.weekPickCount >= 3, true);
  assert.equal(today.todayPickCount, 1);
  assert.equal(today.tomorrowPickCount, 1);
});

test("an empty holiday today reports the next active racing date and window counts", () => {
  const board = [
    entry({ horseName: "Tomorrow Horse", raceDate: TOMORROW, earningsToTag: 4, ownBlackType: true }),
    entry({ horseName: "Later Horse", raceDate: game.addDays(TODAY, 4), earningsToTag: 3 }),
    ...fillerPool(18, TOMORROW),
  ];
  const today = picks.selectClaimPicks(board, [], TODAY, 20, undefined, "today");
  assert.equal(today.picks.length, 0);
  assert.equal(today.todayPickCount, 0);
  assert.equal(today.tomorrowPickCount > 0, true);
  assert.equal(today.nextActiveRacingDate, TOMORROW);
  assert.deepEqual(today.windows.today.dates, []);
  assert.equal(today.windows.today.poolSize, 0);
  assert.equal(today.windows.tomorrow.dates.includes(TOMORROW), true);
  assert.equal(today.windowPoolSize, 0);

  const week = picks.selectClaimPicks(board, [], TODAY, 20);
  assert.equal(week.todayPickCount, 0);
  assert.equal(week.nextActiveRacingDate, TOMORROW);
  assert.equal(week.picks.some((pick) => pick.horseName === "Tomorrow Horse"), true);
});

test("a light today still lists today's picks and leaves nextActiveRacingDate empty", () => {
  const board = [
    entry({ horseName: "Only Today", raceDate: TODAY, earningsToTag: 3, damBlackType: true }),
    ...fillerPool(19, TOMORROW),
  ];
  const today = picks.selectClaimPicks(board, [], TODAY, 20, undefined, "today");
  assert.deepEqual(today.picks.map((pick) => pick.horseName), ["Only Today"]);
  assert.equal(today.todayPickCount, 1);
  assert.equal(today.nextActiveRacingDate, null);
  assert.equal(today.windowDays, 7);
});

test("relative value ranks against the full evaluated pool, not the top-20 slice", () => {
  const standout = entry({
    horseName: "Rare Filly",
    raceDate: TODAY,
    earningsToTag: 6,
    saleToTag: 5,
    ownBlackType: true,
    damBlackType: true,
    standout: true,
    raceConditions: "Allowance",
  });
  const board = [standout];
  for (let i = 0; i < 39; i++) {
    board.push(entry({
      horseName: `Plain ${i}`,
      raceDate: i < 20 ? TODAY : TOMORROW,
      raceNumber: 4 + (i % 8),
      earningsToTag: 1.1 + (i % 5) * 0.1,
      purse: 18000,
      raceConditions: "$20,000 Claiming",
    }));
  }
  const selected = picks.selectClaimPicks(board, [], TODAY, 20);
  assert.equal(selected.poolSize, 40);
  assert.equal(selected.picks.length, 20);
  const rare = selected.picks.find((pick) => pick.horseName === "Rare Filly");
  assert.ok(rare);
  assert.equal(rare.topPercent <= 5, true);
  assert.equal(rare.percentile >= 95, true);
  assert.equal(rare.relativeValueScore >= 95, true);
  const score = require("../dist/lib/claimPickScore");
  assert.equal(rare.valueTierLabel, score.VALUE_TIER_FROM_SCORE[rare.valueTier]);
  assert.match(rare.valueTierPhrase, /Stayblz Score /);
  if (rare.dataConfidence === "low") assert.equal(rare.valueTier <= 3, true);
  else assert.equal(rare.valueTier, score.valueTierForOverallScore(rare.overallScore));
  const plain = selected.picks.find((pick) => pick.horseName.startsWith("Plain"));
  assert.ok(plain);
  if (plain.dataConfidence === "low") assert.equal(plain.valueTier <= 3, true);
  else assert.equal(plain.valueTier, score.valueTierForOverallScore(plain.overallScore));
  assert.equal(selected.picks.every((pick) => pick.relativeValueScore >= 1 && pick.relativeValueScore <= 100), true);
  assert.equal(selected.picks.every((pick) => pick.valueTierLabel === score.VALUE_TIER_FROM_SCORE[pick.valueTier]), true);
  assert.equal(selected.picks.every((pick) => pick.dataConfidence === "low" ? pick.valueTier <= 3 : pick.valueTier === score.valueTierForOverallScore(pick.overallScore)), true);
});

test("a three-horse holiday card keeps valueTier aligned with overallScore", () => {
  const board = [
    entry({ horseName: "Best of Three", raceDate: TODAY, earningsToTag: 6, ownBlackType: true, damBlackType: true, standout: true }),
    entry({ horseName: "Middle", raceDate: TODAY, raceNumber: 4, earningsToTag: 3 }),
    entry({ horseName: "Last", raceDate: TODAY, raceNumber: 5, purse: 10000, raceConditions: "$20,000 Claiming" }),
  ];
  const selected = picks.selectClaimPicks(board, [], TODAY, 20, undefined, "today");
  const score = require("../dist/lib/claimPickScore");
  assert.equal(selected.poolSize, 3);
  assert.equal(selected.picks.length, 3);
  assert.equal(selected.picks.every((pick) => pick.valueTierLabel === score.VALUE_TIER_FROM_SCORE[pick.valueTier]), true);
  assert.equal(selected.picks.every((pick) => pick.dataConfidence === "low" ? pick.valueTier <= 3 : pick.valueTier === score.valueTierForOverallScore(pick.overallScore)), true);
  const best = selected.picks.find((pick) => pick.horseName === "Best of Three");
  assert.ok(best);
  assert.equal(best.topPercent, 34);
  assert.match(best.valueTierPhrase, /Stayblz Score /);
});

test("percentile and tier helpers stay stable on ties, one-horse pools, and 14-day fallbacks", () => {
  const tied = windows.relativeValuesForScores([40, 40, 10], 7);
  assert.equal(tied[0].percentile, tied[1].percentile);
  assert.equal(tied[0].topPercent, 34);
  assert.equal(tied[2].topPercent, 100);
  assert.equal(tied[2].relativeValueScore, 1);

  const lone = windows.relativeValueForScore(22, [22], 7);
  assert.equal(lone.percentile, 100);
  assert.equal(lone.topPercent, 100);
  assert.equal(lone.valueTier <= 3, true);

  const fallback = picks.selectClaimPicks([
    entry({ horseName: "Only Later", raceDate: game.addDays(TODAY, 9), earningsToTag: 4, damBlackType: true }),
  ], [], TODAY, 20);
  assert.equal(fallback.weekEnd, game.addDays(TODAY, 13));
  assert.equal(fallback.windowDays, 14);
  assert.equal(fallback.picks[0].horseName, "Only Later");
  assert.match(fallback.picks[0].valueTierPhrase, /Stayblz Score /);
  if (fallback.picks[0].dataConfidence === "low") assert.equal(fallback.picks[0].valueTier <= 3, true);
  else assert.equal(fallback.picks[0].valueTier, require("../dist/lib/claimPickScore").valueTierForOverallScore(fallback.picks[0].overallScore));
  assert.equal(fallback.nextActiveRacingDate, game.addDays(TODAY, 9));
});

test("classifyValueTier keeps the top percentile band for a true top-5 percent horse in a large pool", () => {
  assert.equal(windows.classifyValueTier({ percentile: 98, topPercent: 3, poolSize: 40, pickScore: 80 }), 5);
  assert.equal(windows.classifyValueTier({ percentile: 90, topPercent: 10, poolSize: 40, pickScore: 45 }), 4);
  assert.equal(windows.classifyValueTier({ percentile: 70, topPercent: 30, poolSize: 40, pickScore: 28 }), 3);
  assert.equal(windows.classifyValueTier({ percentile: 40, topPercent: 60, poolSize: 40, pickScore: 14 }), 2);
  assert.equal(windows.classifyValueTier({ percentile: 10, topPercent: 90, poolSize: 40, pickScore: 4 }), 1);
  assert.equal(windows.classifyValueTier({ percentile: 100, topPercent: 34, poolSize: 3, pickScore: 80 }), 3);
});

const ann = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, member, today;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann-window@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [ann, "ann-window@example.test", "Ann", "Admin"]);
  member = auth.createSession({ id: ann, username: "ann-window@example.test", displayName: "Ann Admin", role: "admin", email: "ann-window@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(member);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, {
    headers: { Authorization: "Bearer " + member, "Content-Type": "application/json" },
  });
  return { status: response.status, data: await response.json() };
}

test("GET /api/claim-game/picks keeps the default week shape and accepts window=", async () => {
  const raceToday = today;
  const raceTomorrow = game.addDays(today, 1);
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, 'sunland-park', 4, 'Sunland Park', 'Claiming $12,000', '$12,000', 'us', 'open'),
            ('gallops', $2, 'sunland-park', 5, 'Sunland Park', 'Claiming $16,000', '$16,000', 'us', 'open')
     on conflict do nothing`,
    [raceToday, raceTomorrow],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched, details)
     values ('gallops', $1, 'sunland-park', 4, 'gallops|window-today', 'Window Today', 'filly', 4, 'Speed Sire', 'Today Dam', false, '{}'::jsonb),
            ('gallops', $2, 'sunland-park', 5, 'gallops|window-tomorrow', 'Window Tomorrow', 'filly', 4, 'Speed Sire', 'Tomorrow Dam', false, '{}'::jsonb)`,
    [raceToday, raceTomorrow],
  );

  const omitted = await call("/api/claim-game/picks?limit=20");
  assert.equal(omitted.status, 200, JSON.stringify(omitted.data));
  assert.equal(omitted.data.window, "week");
  assert.equal(omitted.data.weekStart, today);
  assert.equal(typeof omitted.data.poolSize, "number");
  assert.equal(typeof omitted.data.todayPickCount, "number");
  assert.equal(Array.isArray(omitted.data.evaluatedDates), true);
  assert.equal(omitted.data.picks.every((pick) => pick.raceDate >= today), true);
  assert.equal(omitted.data.picks.some((pick) => pick.horseName === "Window Today"), true, JSON.stringify(omitted.data.picks));
  assert.equal(omitted.data.picks.some((pick) => pick.horseName === "Window Tomorrow"), true, JSON.stringify(omitted.data.picks));
  if (omitted.data.picks[0]) {
    assert.equal(typeof omitted.data.picks[0].pickScore, "number");
    assert.equal(typeof omitted.data.picks[0].relativeValueScore, "number");
    assert.equal(typeof omitted.data.picks[0].valueTier, "number");
  }

  const todayOnly = await call("/api/claim-game/picks?limit=20&window=today");
  assert.equal(todayOnly.status, 200, JSON.stringify(todayOnly.data));
  assert.equal(todayOnly.data.window, "today");
  assert.equal(todayOnly.data.windowStart, today);
  assert.equal(todayOnly.data.picks.every((pick) => pick.raceDate === today), true);
  assert.equal(todayOnly.data.picks.some((pick) => pick.horseName === "Window Today"), true, JSON.stringify(todayOnly.data));
  assert.equal(todayOnly.data.picks.some((pick) => pick.horseName === "Window Tomorrow"), false);

  const tomorrowOnly = await call("/api/claim-game/picks?window=tomorrow");
  assert.equal(tomorrowOnly.status, 200, JSON.stringify(tomorrowOnly.data));
  assert.equal(tomorrowOnly.data.picks.every((pick) => pick.raceDate === raceTomorrow), true);
  assert.equal(tomorrowOnly.data.picks.some((pick) => pick.horseName === "Window Tomorrow"), true, JSON.stringify(tomorrowOnly.data));
  assert.equal(tomorrowOnly.data.picks.some((pick) => pick.horseName === "Window Today"), false);

  const bad = await call("/api/claim-game/picks?window=yesterday");
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "window_invalid");
});
