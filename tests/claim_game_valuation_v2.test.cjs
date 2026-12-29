const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_CLAIM_GAME_VALUATION_V2;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");
const cache = require("../dist/lib/userCache");
const value = require("../dist/lib/claimGameValue");
const stakes = require("../dist/lib/claimPickStakes");
const score = require("../dist/lib/claimPickScore");
const features = require("../dist/lib/features");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

function fee(usd) {
  return {
    sireStudFeeCents: usd * 100,
    sireStudFeeYear: 2026,
    sireStudFeeLabel: `$${usd.toLocaleString("en-US")}`,
    sireFarm: "Farm",
  };
}

function credentialsFor(input) {
  return stakes.aggregateStakesCredentials({
    ownBlackTypeText: input.ownBlackTypeText,
    ownStakesWinner: input.ownStakesWinner,
    ownStakesPlaced: input.ownStakesPlaced,
  });
}

function estimate(input) {
  return score.estimateCommercialValue(input, credentialsFor(input), score.parseRaceRecord(input.record));
}

function withFlag(value, fn) {
  const previous = process.env.FEATURE_CLAIM_GAME_VALUATION_V2;
  if (value == null) delete process.env.FEATURE_CLAIM_GAME_VALUATION_V2;
  else process.env.FEATURE_CLAIM_GAME_VALUATION_V2 = value;
  try {
    return fn();
  } finally {
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_VALUATION_V2;
    else process.env.FEATURE_CLAIM_GAME_VALUATION_V2 = previous;
  }
}

const SCENARIOS = {
  maximus: {
    horseName: "Mischief Starter Filly",
    sex: "filly",
    age: 4,
    claimingPrice: 20000,
    optionalClaiming: true,
    record: "14 sts: 2-3-2",
    earningsUsd: 48000,
    salePriceUsd: null,
    sireSalePriceUsd: 210000,
    ownBlackType: true,
    ownBlackTypeText: "At 3: 3rd Some Overnight Stakes",
    ownStakesWinner: false,
    ownStakesPlaced: true,
    damStakesWinner: null,
    damStakesPlaced: null,
    studFee: fee(7500),
  },
  g3: {
    horseName: "G3 Filly",
    sex: "filly",
    age: 3,
    claimingPrice: 40000,
    optionalClaiming: false,
    record: "6 sts: 2-1-1",
    earningsUsd: 92000,
    salePriceUsd: null,
    sireSalePriceUsd: null,
    ownBlackType: true,
    ownBlackTypeText: "At 3: 2nd Test S. [G3]",
    ownStakesWinner: false,
    ownStakesPlaced: true,
    damStakesWinner: null,
    damStakesPlaced: null,
    studFee: fee(25000),
  },
  gelding: {
    horseName: "Claiming Gelding",
    sex: "gelding",
    age: 5,
    claimingPrice: 12500,
    optionalClaiming: false,
    record: "28 sts: 4-5-4",
    earningsUsd: 98000,
    salePriceUsd: 40000,
    sireSalePriceUsd: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    ownStakesWinner: false,
    ownStakesPlaced: false,
    damStakesWinner: null,
    damStakesPlaced: null,
    studFee: score.emptyStudFee(),
  },
  wellBred: {
    horseName: "Well Bred Filly",
    sex: "filly",
    age: 3,
    claimingPrice: 25000,
    optionalClaiming: false,
    record: "3 sts: 1-1-0",
    earningsUsd: 28000,
    salePriceUsd: 75000,
    sireSalePriceUsd: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    ownStakesWinner: false,
    ownStakesPlaced: false,
    damStakesWinner: true,
    damStakesPlaced: true,
    studFee: fee(50000),
  },
};

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-valuation-v2@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-valuation-v2@example.test", "Jay", "Admin"]);
  admin = auth.createSession({
    id: jay,
    username: "jay-valuation-v2@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-valuation-v2@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  delete process.env.FEATURE_CLAIM_GAME_VALUATION_V2;
  game.clearClaimBoardCache();
  cache.clearUserCache();
  value.clearValueBoardCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, {
    headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" },
  });
  return { status: response.status, data: await response.json() };
}

test("FEATURE_CLAIM_GAME_VALUATION_V2 is on only for the exact string on", () => {
  withFlag(null, () => {
    assert.equal(score.claimGameValuationV2On(), false);
    assert.equal(features.claimGameValuationV2On(), false);
    assert.equal(features.featureFlags().claimGameValuationV2, false);
    assert.equal(score.claimPickCardVersion(), 4);
  });
  withFlag("ON", () => assert.equal(score.claimGameValuationV2On(), false));
  withFlag("true", () => assert.equal(score.claimGameValuationV2On(), false));
  withFlag("on", () => {
    assert.equal(score.claimGameValuationV2On(), true);
    assert.equal(score.claimPickCardVersion(), 5);
    assert.equal(score.claimGameValuationCacheTag(), "val2");
  });
});

test("flag off keeps the legacy stacked commercial estimate", () => {
  withFlag(null, () => {
    const legacy = estimate(SCENARIOS.maximus);
    assert.ok(legacy);
    assert.equal(legacy.lowUsd, 75093);
    assert.equal(legacy.highUsd, 128159);
    assert.equal(legacy.midpointUsd, 100124);
    assert.match(legacy.basis.join(" "), /Sire progeny sale \$210,000/);
    const card = score.buildClaimPickCard(SCENARIOS.maximus);
    assert.equal(card.cardVersion, 4);
    assert.equal(card.ageAndRunway, undefined);
    assert.equal(card.scoreBreakdown.factors.length, 7);
    assert.equal(card.scoreBreakdown.factors.some((factor) => factor.key === "age_runway"), false);
  });
});

test("V2 calibration scenarios land in the approved claiming-tag bands", () => {
  withFlag("on", () => {
    const cases = [
      ["maximus", SCENARIOS.maximus, 18300, 25400, 8],
      ["g3", SCENARIOS.g3, 43000, 59700, 27],
      ["gelding", SCENARIOS.gelding, 8500, 11800, -20],
      ["wellBred", SCENARIOS.wellBred, 29600, 41100, 39],
    ];
    for (const [name, input, bandLow, bandHigh, targetPct] of cases) {
      const est = estimate(input);
      assert.ok(est, name);
      assert.equal(est.lowUsd, Math.max(1, Math.round(est.midpointUsd * 0.85)), name);
      assert.equal(est.highUsd, Math.round(est.midpointUsd * 1.18), name);
      assert.equal(est.lowUsd >= bandLow - 50, true, `${name} low ${est.lowUsd}`);
      assert.equal(est.highUsd <= bandHigh + 50, true, `${name} high ${est.highUsd}`);
      assert.equal(Math.abs(est.vsClaimPct - targetPct) <= 3, true, `${name} vsClaim ${est.vsClaimPct}`);
      assert.equal(est.basis.some((line) => /Sire progeny sale/.test(line)), false, name);
    }

    const maximus = estimate(SCENARIOS.maximus);
    const withoutSireSale = estimate({ ...SCENARIOS.maximus, sireSalePriceUsd: null });
    assert.ok(maximus && withoutSireSale);
    assert.equal(Math.abs(maximus.midpointUsd - withoutSireSale.midpointUsd) / maximus.midpointUsd < 0.05, true);
    assert.match(maximus.basis.join(" "), /light broodmare support/);
  });
});

test("Age & runway points clamp to [-12, 8] and sire appeal ignores age", () => {
  withFlag("on", () => {
    assert.equal(score.ageAndRunwayAdjustment(2, 3).points, 8);
    assert.equal(score.ageAndRunwayAdjustment(3, 6).points, 4);
    assert.equal(score.ageAndRunwayAdjustment(4, 14).points, 2);
    assert.equal(score.ageAndRunwayAdjustment(5, 10).points, 0);
    assert.equal(score.ageAndRunwayAdjustment(5, 28).points, -4);
    assert.equal(score.ageAndRunwayAdjustment(6, 36).points, -10);
    assert.equal(score.ageAndRunwayAdjustment(8, 50).points, -12);
    assert.equal(score.ageAndRunwayAdjustment(3, 3).points, 8);
    assert.equal(score.ageAndRunwayAdjustment(5, 3).points, 0);

    const young = score.buildClaimPickCard({ ...SCENARIOS.g3, age: 3 });
    const older = score.buildClaimPickCard({ ...SCENARIOS.g3, age: 6, record: "6 sts: 2-1-1" });
    const youngSire = young.scoreBreakdown.factors.find((factor) => factor.key === "sire_appeal");
    const olderSire = older.scoreBreakdown.factors.find((factor) => factor.key === "sire_appeal");
    assert.equal(youngSire.score, olderSire.score);
    assert.equal(young.ageAndRunway.points, 4);
    assert.equal(older.ageAndRunway.points, -3);
    assert.equal(young.scoreBreakdown.factors.some((factor) => factor.key === "age_runway" && factor.label === "Age & runway"), true);
    assert.equal(young.stayblzScore, young.overallScore);
    const legacyYoung = withFlag(null, () => score.buildClaimPickCard({ ...SCENARIOS.g3, age: 3 }));
    assert.equal(young.stayblzScore, Math.max(0, Math.min(100, legacyYoung.stayblzScore + 4)));
  });
});

test("price-tier lists and pick details keep top-level record and careerStarts", async () => {
  game.setClaimGameNow?.(new Date(today + "T19:00:00Z"));
  game.clearClaimBoardCache();
  picks.forgetClaimPicks(jay);
  cache.clearUserCache();
  value.clearValueBoardCache();
  await db.query("delete from claim_game_value_entries");
  await db.query("delete from claim_game_value_reports");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_horse_profiles");

  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, conditions, claiming, country, status)
     values ('gallops', $1, 'gulfstream', 1, 'Gulfstream Park', 'Claiming $16,000', 'Fillies', '$16,000', 'us', 'open')`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values ('gallops', $1, 'gulfstream', 1, 'gallops|record filly', 'Record Filly', 'filly', 4, 'Maximus Mischief', 'Record Dam', false)`,
    [soon],
  );
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, career_prize, details)
     values ('gallops|record filly', 'gallops', 'Record Filly', 'Filly', 'Maximus Mischief', 'Record Dam', '$48,000.00', $1::jsonb)`,
    [JSON.stringify({ stayblzProfile: { career: { starts: 14, wins: 2, places: 3, shows: 2, earnings: 48000 } } })],
  );

  const board = await call("/api/claim-game/board?days=14&limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const tierRows = (board.data.tiers || []).flatMap((tier) => tier.entries || []);
  const listed = [...(board.data.entries || []), ...tierRows].find((row) => row.horseName === "Record Filly");
  assert.ok(listed, JSON.stringify(board.data).slice(0, 800));
  assert.equal(listed.value, null);
  assert.equal(listed.record, "14 sts: 2-3-2");
  assert.equal(listed.careerStarts, 14);

  const weekly = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
  const pick = [...(weekly.data.picks || []), ...(weekly.data.nearMisses || [])].find((row) => row.horseName === "Record Filly");
  if (pick) {
    assert.equal(pick.record, "14 sts: 2-3-2");
    assert.equal(pick.careerStarts, 14);
  }

  const helper = game.boardCareerFields({
    value: null,
    profileCareer: { record: "14 sts: 2-3-2", earningsUsd: 48000, salePriceUsd: null },
  });
  assert.equal(helper.record, "14 sts: 2-3-2");
  assert.equal(helper.careerStarts, 14);
  game.setClaimGameNow?.(null);
});
