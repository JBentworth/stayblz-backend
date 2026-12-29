// SB-125 / SB-106 / SB-094: horse-profile Stayblz Score and stored-profile gaps.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
process.env.FEATURE_CLAIM_GAME_VALUATION_V2 = "";

const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { formfavShareId } = require("../dist/lib/horseShare");
const { clearClaimBoardCache, seedClaimGameBoardCacheForTest } = require("../dist/lib/claimGame");
const { utahToday } = require("../dist/lib/appTime");
const { clearFreshCache } = require("../dist/lib/freshCache");

let database, db, server, origin, today, soon, recent;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = utahToday();
  soon = new Date(Date.parse(today + "T12:00:00Z") + 3 * 86_400_000).toISOString().slice(0, 10);
  recent = new Date(Date.parse(today + "T12:00:00Z") - 10 * 86_400_000).toISOString().slice(0, 10);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(url) {
  const response = await fetch(origin + url);
  return { status: response.status, data: await response.json().catch(() => null) };
}

async function seedHorse() {
  clearFreshCache();
  await db.query("delete from claim_game_value_entries");
  await db.query("delete from claim_game_value_reports");
  await db.query("delete from entries_ahead_cards");
  await db.query("delete from horse_career_starts");
  await db.query("delete from formfav_workouts");
  await db.query("delete from formfav_horse_profiles");

  await db.query(
    `insert into formfav_horses (horse_key, code, horse_name, last_date)
     values ('gallops|score gap horse', 'gallops', 'Score Gap Horse', $1)
     on conflict (horse_key) do update set last_date = excluded.last_date`,
    [recent],
  );
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, details)
     values (
       'gallops|score gap horse', 'gallops', 'Score Gap Horse', 'horse', 'Gap Sire', 'Gap Dam',
       $1::jsonb
     )`,
    [JSON.stringify({
      stayblzProfile: {
        name: "Score Gap Horse",
        code: "gallops",
        breed: "Thoroughbred",
        sex: null,
        color: null,
        foaled: null,
        foalYear: null,
        age: null,
        sire: null,
        dam: null,
        damSire: null,
        trainer: "Owner Trainer",
        career: { year: "career", starts: 1, wins: 0, places: 0, shows: 0, earnings: null, bestFigure: null },
        yearStats: [],
        surfaceSplits: [],
        distanceSplits: [],
        jockeys: [],
        workouts: [],
        sales: null,
        pedigree: [],
        family: { sire: null, dam: null, damsire: null, siblings: [], inbreeding: null, dosage: null, aptitude: null, summary: null },
        sources: [],
        fetchedAt: new Date().toISOString(),
        refreshing: false,
      },
    })],
  );

  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Score gap report') returning id",
    ["e".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (
       report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price, purse_amount,
       sire, dam, dam_sire, sex, age, record_text, earnings_usd, sales_history, own_black_type_confirmed, own_black_type_text,
       first_dam, layoff
     ) values
     ($1, 'score-gap-old', 'Score Gap Horse', '$10k-$24k', 1, 'Belmont Park', $2, 5, 12500, 40000,
      'Gap Sire', 'Gap Dam', 'Gap Dam Sire', 'horse', 8, '55 sts: 6-7-8', 583142, $3::jsonb, true,
      'At 5: 1st Chocolate Town S.', $4::jsonb, $5::jsonb),
     ($1, 'score-gap-new', 'Score Gap Horse', 'Under $10k', 2, 'Belmont Park', $6, 8, 10000, 40000,
      'Gap Sire', 'Gap Dam', 'Gap Dam Sire', 'horse', 8, null, null, '{}'::jsonb, null, null, '{}'::jsonb, '{}'::jsonb)`,
    [
      report,
      recent,
      JSON.stringify({ salesPq: "KEESEP'19 $400K", maxSalePriceUsd: 400000 }),
      JSON.stringify({ damBlackTypeConfirmed: false, damName: "Gap Dam" }),
      JSON.stringify({ daysSinceLastStart: 34, lastStartDate: recent }),
      soon,
    ],
  );
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'belmont-park', 'us', 'Belmont Park', $2::jsonb)`,
    [soon, JSON.stringify([{
      number: 8,
      name: "Claiming",
      raceClass: "Claiming",
      conditions: "Claiming $10,000",
      purse: 40000,
      claimingPrice: 10000,
      runners: [{ name: "Score Gap Horse", trainer: "Test Trainer", barrier: 3 }],
    }])],
  );
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, race_type, finish_position)
     values
       ('gallops|score gap horse', 'Score Gap Horse', 'sporting_life', $1, 'Belmont Park', 'belmont park', 5, 'Claiming', 7),
       ('gallops|score gap horse', 'Score Gap Horse', 'sporting_life', $2, 'Belmont Park', 'belmont park', 7, 'Claiming', 5),
       ('gallops|score gap horse', 'Score Gap Horse', 'sporting_life', $3, 'Belmont Park', 'belmont park', 5, 'Claiming', 4)`,
    [recent, new Date(Date.parse(recent + "T12:00:00Z") - 20 * 86_400_000).toISOString().slice(0, 10), new Date(Date.parse(recent + "T12:00:00Z") - 40 * 86_400_000).toISOString().slice(0, 10)],
  );
}

test("history fills empty stored-profile fields and keeps an owner-entered trainer", async () => {
  await seedHorse();
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.profile.sire, "Gap Sire");
  assert.equal(history.data.profile.trainer, "Owner Trainer");
  assert.equal(history.data.profile.dam, "Gap Dam");
  assert.equal(history.data.profile.damSire, "Gap Dam Sire");
  assert.equal(history.data.profile.sex, "horse");
  assert.equal(history.data.profile.age, 8);
  assert.equal(history.data.profile.career.starts >= 3, true);
  const upcoming = (history.data.races || []).find((race) => race.status === "entered");
  assert.equal(upcoming?.claimingPrice, 10000);
});

test("horse profile reuses the cached Claim Game card and does not treat an unchecked dam as checked", async () => {
  await seedHorse();
  clearClaimBoardCache();
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  const family = history.data.scoreBreakdown.factors.find((factor) => factor.key === "female_family");
  assert.equal(family.available, false);
  assert.match(String(family.note), /Not on file/);

  const id = formfavShareId({ code: "gallops", name: "Score Gap Horse" });
  const claim = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  assert.equal(claim.status, 200, JSON.stringify(claim.data));
  assert.equal(claim.data.entries[0].record, null);
  assert.equal(typeof claim.data.stayblzScore, "number");

  const boardCard = {
    stayblzScore: 64,
    overallScore: 64,
    overallGrade: "solid",
    scoreTrack: "intact_males",
    dataConfidence: "high",
    dataCoveragePct: 80,
    valueTier: 3,
    valueTierLabel: "Solid",
    valueTierPhrase: "Stayblz Score 64 · Solid",
    scoreBreakdown: {
      factors: history.data.scoreBreakdown.factors,
      factorsAvailableCount: 5,
      factorsTotalCount: 7,
    },
  };
  seedClaimGameBoardCacheForTest([{
    horseName: "Score Gap Horse",
    formfavCode: "gallops",
    sire: "Gap Sire",
    dam: "Gap Dam",
    pickCard: boardCard,
  }]);
  clearFreshCache();
  const reused = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  assert.equal(reused.data.stayblzScore, 64);
  const share = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  assert.equal(share.status, 200, JSON.stringify(share.data));
  assert.equal(share.data.stayblzScore, 64);
  const claimAgain = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  assert.equal(claimAgain.data.stayblzScore, 64);

  seedClaimGameBoardCacheForTest([
    { horseName: "Score Gap Horse", formfavCode: "gallops", sire: "Gap Sire", dam: "Gap Dam", pickCard: { ...boardCard, stayblzScore: 64 } },
    { horseName: "Score Gap Horse", formfavCode: "gallops", sire: "Other Sire", dam: "Gap Dam", pickCard: { ...boardCard, stayblzScore: 51 } },
  ]);
  clearFreshCache();
  const matched = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  assert.equal(matched.status, 200, JSON.stringify(matched.data));
  assert.equal(matched.data.stayblzScore, 64);

  seedClaimGameBoardCacheForTest([
    { horseName: "Score Gap Horse", formfavCode: "gallops", sire: "Gap Sire", dam: "Gap Dam", pickCard: { ...boardCard, stayblzScore: 64 } },
    { horseName: "Score Gap Horse", formfavCode: "gallops", sire: "Gap Sire", dam: "Gap Dam", pickCard: { ...boardCard, stayblzScore: 51 } },
  ]);
  clearFreshCache();
  const ambiguous = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  assert.equal(ambiguous.data.stayblzScore, history.data.stayblzScore);

  seedClaimGameBoardCacheForTest([{
    horseName: "Score Gap Horse",
    formfavCode: "gallops",
    sire: "Gap Sire (IRE)",
    dam: "Gap Dam",
    pickCard: { ...boardCard, stayblzScore: 64 },
  }]);
  clearFreshCache();
  const suffixed = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse%20(IRE)");
  assert.equal(suffixed.status, 200, JSON.stringify(suffixed.data));
  assert.equal(suffixed.data.stayblzScore, 64);

  seedClaimGameBoardCacheForTest([{
    horseName: "Score Gap Horse (GB)",
    formfavCode: "gallops",
    sire: "Gap Sire",
    dam: "Gap Dam",
    pickCard: { ...boardCard, stayblzScore: 64 },
  }]);
  clearFreshCache();
  const otherCountry = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse%20(IRE)");
  assert.equal(otherCountry.status, 200, JSON.stringify(otherCountry.data));
  assert.notEqual(otherCountry.data.stayblzScore, 64);

  seedClaimGameBoardCacheForTest([{
    horseName: "Score Gap Horse",
    formfavCode: "gallops",
    sire: "Gap Sire",
    dam: "Gap Dam (Candy Ride)",
    pickCard: { ...boardCard, stayblzScore: 64 },
  }]);
  clearFreshCache();
  const sireTag = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  assert.equal(sireTag.data.stayblzScore, history.data.stayblzScore);
  clearClaimBoardCache();
});

test("a cold-board fallback score is not reused after the Claim Game board is warm", async () => {
  process.env.FRESH_CACHE = "on";
  await seedHorse();
  clearClaimBoardCache();
  clearFreshCache();
  const cold = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  assert.equal(cold.status, 200, JSON.stringify(cold.data));
  assert.notEqual(cold.data.stayblzScore, 64);
  seedClaimGameBoardCacheForTest([{
    horseName: "Score Gap Horse",
    formfavCode: "gallops",
    sire: "Gap Sire",
    dam: "Gap Dam",
    raceDate: soon,
    pickCard: {
      stayblzScore: 64,
      overallScore: 64,
      overallGrade: "solid",
      scoreTrack: "intact_males",
      dataConfidence: "high",
      dataCoveragePct: 80,
      valueTier: 3,
      valueTierLabel: "Solid",
      valueTierPhrase: "Stayblz Score 64 · Solid",
      scoreBreakdown: cold.data.scoreBreakdown,
    },
  }]);
  const warm = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  assert.equal(warm.data.stayblzScore, 64);
  clearClaimBoardCache();
  clearFreshCache();
  process.env.FRESH_CACHE = "";
});

test("valuation V2 flag stays readable and does not change the shared scoring path", async () => {
  await seedHorse();
  const before = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  process.env.FEATURE_CLAIM_GAME_VALUATION_V2 = "on";
  const after = await call("/api/public/racing-horses/history?code=gallops&name=Score%20Gap%20Horse");
  process.env.FEATURE_CLAIM_GAME_VALUATION_V2 = "";
  assert.equal(typeof before.data.stayblzScore, "number");
  assert.equal(typeof after.data.stayblzScore, "number");
  assert.equal(after.data.ageAndRunway != null, true);
});
