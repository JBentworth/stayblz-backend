const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const enrich = require("../dist/lib/claimPickEnrich");
const score = require("../dist/lib/claimPickScore");
const picks = require("../dist/lib/claimPicks");
const game = require("../dist/lib/claimGame");
const { supabase } = require("../dist/lib/supabase");

let database;
let db;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
});

after(async () => {
  await database.close();
});

function baseEntry(overrides = {}) {
  return {
    horseName: "Career Filly",
    sire: "City of Light",
    dam: "Boldest Vow",
    sex: "filly",
    age: 4,
    claimingPrice: 20000,
    raceDate: "2026-12-26",
    formfavCode: "gallops",
    ownBlackType: null,
    ownBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    value: null,
    ...overrides,
  };
}

function profileRow(overrides = {}) {
  return {
    horse_key: "gallops|career filly",
    horse_name: "Career Filly",
    sex: "Filly",
    sire: "City of Light",
    dam: "Boldest Vow",
    career_prize: "$84,200.00",
    details: {
      stayblzProfile: {
        career: { starts: 11, wins: 3, places: 2, shows: 1, earnings: 84200 },
        sales: "KEESEP'23 $45,000",
      },
    },
    ...overrides,
  };
}

test("profile career facts fill record, earnings, and sales from stored profile rows", () => {
  const facts = enrich.careerFactsFromProfile(profileRow());
  assert.equal(facts.record, "11 sts: 3-2-1");
  assert.equal(facts.earningsUsd, 84200);
  assert.equal(facts.salePriceUsd, 45000);

  const prizeOnly = enrich.careerFactsFromProfile(profileRow({
    details: { stayblzProfile: { career: null, sales: null } },
    career_prize: "$134665.00",
  }));
  assert.equal(prizeOnly.earningsUsd, 134665);
  assert.equal(prizeOnly.record, null);
});

test("scoreInputFor falls back to stored profile career facts when the value row is blank", () => {
  const input = enrich.scoreInputFor(baseEntry(), {
    profile: { record: "11 sts: 3-2-1", earningsUsd: 84200, salePriceUsd: 45000 },
  });
  assert.equal(input.record, "11 sts: 3-2-1");
  assert.equal(input.earningsUsd, 84200);
  assert.equal(input.salePriceUsd, 45000);

  const kept = enrich.scoreInputFor(baseEntry({
    value: { record: "12 sts: 3-2-1", earningsUsd: 50000, salesHistory: { maxSalePriceUsd: 30000 } },
    profileCareer: { record: "11 sts: 3-2-1", earningsUsd: 84200, salePriceUsd: 45000 },
  }));
  assert.equal(kept.record, "12 sts: 3-2-1");
  assert.equal(kept.earningsUsd, 50000);
  assert.equal(kept.salePriceUsd, 30000);

  const fullerProfile = enrich.scoreInputFor(baseEntry({
    value: { record: "8 sts: 2-1-1", earningsUsd: 50000, salesHistory: { maxSalePriceUsd: 30000 } },
    profileCareer: { record: "11 sts: 3-2-1", earningsUsd: 84200, salePriceUsd: 45000 },
  }));
  assert.equal(fullerProfile.record, "11 sts: 3-2-1");
});

test("same-horse guard rejects a filly Blue Card by City of Light against a gelding profile", () => {
  const filly = { sex: "filly", sire: "City of Light", dam: "Camarero Dam" };
  const gelding = { sex: "Gelding", sire: "Im All The Talk", dam: "Dantes Dash" };
  assert.equal(enrich.sameHorseCompatible(filly, gelding), false);
  assert.equal(enrich.sameHorseCompatible(filly, { sex: "Filly", sire: "City of Light", dam: "Camarero Dam" }), true);
  assert.equal(enrich.sameHorseCompatible(
    { sex: "filly", sire: "City of Light", dam: null },
    { sex: "Mare", sire: "City of Light", dam: "Other Dam" },
  ), true);
  assert.equal(enrich.sameHorseCompatible(
    { sex: "gelding", sire: "Tapit", dam: "Dam A" },
    { sex: "colt", sire: "Tapit", dam: "Dam A" },
  ), true);
});

test("unchecked black type stays null, and confirmed non-black-type scores as on file", () => {
  const unchecked = {
    horseName: "Plain Runner",
    dam: "Plain Dam",
    ownBlackType: false,
    ownBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    value: null,
    blackTypeNotes: null,
  };
  game.settleBlackType(unchecked);
  assert.equal(unchecked.ownBlackType, null);

  const confirmed = {
    horseName: "Checked Runner",
    dam: "Plain Dam",
    ownBlackType: null,
    ownBlackTypeText: null,
    ownStakesWinner: false,
    ownStakesPlaced: false,
    value: null,
    blackTypeNotes: null,
  };
  game.settleBlackType(confirmed);
  assert.equal(confirmed.ownBlackType, false);

  const unknownCard = score.buildClaimPickCard({
    horseName: "Plain Runner",
    sex: "filly",
    age: 4,
    claimingPrice: 20000,
    optionalClaiming: false,
    record: "8 sts: 2-1-1",
    earningsUsd: 40000,
    salePriceUsd: null,
    ownBlackType: null,
    ownBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    damStakesWinner: null,
    damStakesPlaced: null,
  });
  const unknownFactor = unknownCard.scoreBreakdown.factors.find((factor) => factor.key === "own_black_type");
  assert.equal(unknownFactor.available, false);
  assert.equal(unknownFactor.displayValue, "Not on file");

  const checkedCard = score.buildClaimPickCard({
    horseName: "Checked Runner",
    sex: "filly",
    age: 4,
    claimingPrice: 20000,
    optionalClaiming: false,
    record: "8 sts: 2-1-1",
    earningsUsd: 40000,
    salePriceUsd: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    ownStakesWinner: false,
    ownStakesPlaced: false,
    damStakesWinner: null,
    damStakesPlaced: null,
  });
  const checkedFactor = checkedCard.scoreBreakdown.factors.find((factor) => factor.key === "own_black_type");
  assert.equal(checkedFactor.available, true);
  assert.equal(checkedFactor.displayValue, "No black type");
});

test("formFactor does not repeat a single note in displayValue and note", () => {
  const card = score.buildClaimPickCard({
    horseName: "Layoff Horse",
    sex: "gelding",
    age: 5,
    claimingPrice: 16000,
    optionalClaiming: false,
    record: null,
    earningsUsd: null,
    salePriceUsd: null,
    ownBlackType: null,
    ownBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    damStakesWinner: null,
    damStakesPlaced: null,
    layoffDays: 120,
    careerStarts: null,
  });
  const form = card.scoreBreakdown.factors.find((factor) => factor.key === "form_soundness");
  assert.equal(form.available, true);
  assert.match(String(form.displayValue), /layoff/);
  assert.equal(form.note, null);
});

test("stale cached pick cards without the current cardVersion are rebuilt", () => {
  const stale = {
    stayblzScore: 41,
    overallScore: 41,
    commercialValueEstimate: { lowUsd: 1, highUsd: 2, midpointUsd: 1, vsClaimPct: null, basis: [], confidence: "low", disclaimer: "x" },
    scoreBreakdown: { factors: [], factorsAvailableCount: 0, factorsTotalCount: 7 },
  };
  assert.equal(enrich.cardIsCurrent(stale), false);
  const entry = baseEntry({ pickCard: stale, purse: 40000, profileCareer: { record: "11 sts: 3-2-1", earningsUsd: 84200, salePriceUsd: 45000 } });
  assert.equal(enrich.boardNeedsPickCards([entry]), true);
  const rebuilt = enrich.cardFromEntry(entry);
  assert.equal(rebuilt.cardVersion, score.CLAIM_PICK_CARD_VERSION);
  const earnings = rebuilt.scoreBreakdown.factors.find((factor) => factor.key === "earnings_per_start");
  assert.equal(earnings.available, true);

  const pick = picks.buildClaimPick({
    horseKey: "career-filly",
    horseName: "Career Filly",
    sire: "City of Light",
    dam: "Boldest Vow",
    damSire: "Dam Sire",
    sex: "filly",
    age: 4,
    trackName: "Camarero",
    raceNumber: 3,
    raceDate: "2026-12-26",
    claimingPrice: 20000,
    claimingLabel: "CLAIM FOR $20,000",
    purse: 40000,
    raceConditions: "$20,000 Claiming",
    isOptionalClaiming: false,
    reEntered: false,
    reEnteredNote: null,
    notChecked: [],
    watchlistItem: null,
    ownBlackType: null,
    ownBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    damStakesWinner: null,
    damStakesPlaced: null,
    pickCard: stale,
    profileCareer: { record: "11 sts: 3-2-1", earningsUsd: 84200, salePriceUsd: 45000 },
    value: null,
    valueEntryId: null,
  }, [], 1);
  assert.equal(pick.stayblzScore, rebuilt.stayblzScore);
  assert.notEqual(pick.stayblzScore, 41);
  assert.equal(pick.record, "11 sts: 3-2-1");
  assert.equal(pick.ownBlackType, null);
});

test("enrichClaimPickCards uses a compatible stored profile and racing_workouts, and skips a homonym", async () => {
  await db.query("delete from racing_workouts");
  await db.query("delete from racing_horses");
  await db.query("delete from racing_tracks");
  await db.query("delete from formfav_horse_profiles");
  await db.query("delete from formfav_workouts");

  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, career_prize, details)
     values
       ('gallops|career filly', 'gallops', 'Career Filly', 'Filly', 'City of Light', 'Boldest Vow', '$84,200.00', $1::jsonb),
       ('gallops|blue card', 'gallops', 'Blue Card', 'Gelding', 'Im All The Talk', 'Dantes Dash', '$99,000.00', $2::jsonb)`,
    [
      JSON.stringify({ stayblzProfile: { career: { starts: 11, wins: 3, places: 2, shows: 1, earnings: 84200 }, sales: "KEESEP'23 $45,000" } }),
      JSON.stringify({ stayblzProfile: { career: { starts: 20, wins: 8, places: 4, shows: 2, earnings: 99000 }, sales: null } }),
    ],
  );

  const track = (await db.query(
    "insert into racing_tracks (code, name, country) values ('GP', 'Gulfstream Park', 'US') returning id",
  )).rows[0];
  const horse = (await db.query(
    `insert into racing_horses (name, country, sex, sire, dam)
     values ('Career Filly', 'US', 'filly', 'City of Light', 'Boldest Vow') returning id`,
  )).rows[0];
  const homonym = (await db.query(
    `insert into racing_horses (name, country, sex, sire, dam)
     values ('Blue Card', 'PR', 'gelding', 'Im All The Talk', 'Dantes Dash') returning id`,
  )).rows[0];
  await db.query(
    `insert into racing_workouts (horse_id, track_id, work_date, distance_value, distance_unit, time_seconds, status)
     values
       ($1, $2, '2026-12-20', 4, 'furlongs', 48.2, 'draft'),
       ($3, $2, '2026-12-18', 5, 'furlongs', 60.1, 'draft')`,
    [horse.id, track.id, homonym.id],
  );

  const filly = baseEntry();
  const blueCard = baseEntry({
    horseName: "Blue Card",
    sex: "filly",
    sire: "City of Light",
    dam: "Camarero Dam",
  });
  await enrich.enrichClaimPickCards([filly, blueCard]);

  assert.equal(filly.profileCareer.record, "11 sts: 3-2-1");
  assert.equal(filly.profileCareer.earningsUsd, 84200);
  assert.equal(filly.profileCareer.salePriceUsd, 45000);
  const earnings = filly.pickCard.scoreBreakdown.factors.find((factor) => factor.key === "earnings_per_start");
  const sales = filly.pickCard.scoreBreakdown.factors.find((factor) => factor.key === "sales_history");
  const form = filly.pickCard.scoreBreakdown.factors.find((factor) => factor.key === "form_soundness");
  assert.equal(earnings.available, true);
  assert.equal(sales.available, true);
  assert.equal(form.available, true);
  assert.match(String(form.displayValue) + String(form.note ?? ""), /workout within 21 days/);
  assert.equal(filly.pickCard.cardVersion, score.CLAIM_PICK_CARD_VERSION);

  assert.equal(blueCard.profileCareer, null);
  const blueEarnings = blueCard.pickCard.scoreBreakdown.factors.find((factor) => factor.key === "earnings_per_start");
  assert.equal(blueEarnings.available, false);
  const blueForm = blueCard.pickCard.scoreBreakdown.factors.find((factor) => factor.key === "form_soundness");
  assert.equal(String(blueForm.displayValue).includes("workout"), false);
});
