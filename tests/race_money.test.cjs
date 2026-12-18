const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const money = require("../dist/lib/raceMoney");
const { supabase } = require("../dist/lib/supabase");
const { installDatabase } = require("./support/pgrest.cjs");
const data = require("../dist/lib/stayblzData");

test("purse comes from a published amount and is never zero", () => {
  assert.deepEqual(money.purseFromFormFav("27000", "us"), { amount: 27000, currency: "USD" });
  assert.deepEqual(money.purseFromFormFav("130000", "ca"), { amount: 130000, currency: "CAD" });
  assert.deepEqual(money.purseFromFormFav("£5,000", "gb"), { amount: 5000, currency: "GBP" });
  assert.deepEqual(money.purseFromFormFav(null, "us"), { amount: null, currency: null });
  assert.deepEqual(money.purseFromFormFav("0", "us"), { amount: null, currency: null });
  assert.deepEqual(money.purseFromFormFav("", "us"), { amount: null, currency: null });
  assert.equal(money.formatPurse(null, "USD"), null);
  assert.equal(money.formatPurse(25000, "USD"), "$25,000");
  assert.equal(money.formatPurse(5000, "GBP"), "£5,000");
  assert.equal(money.formatPurse(27000, null), "27,000");
});

test("claiming prices are only the unambiguous ones, and never on a non-claimer", () => {
  assert.equal(money.isClaimingRace("maiden_claiming"), true);
  assert.equal(money.isClaimingRace("optional_claiming"), true);
  assert.equal(money.isClaimingRace("Maiden Special Weight"), false);
  assert.equal(money.isClaimingRace("stakes", "The $100,000 Derby"), false);
  assert.equal(money.isClaimingRace("Allowance"), false);
  assert.equal(money.isClaimingRace("Starter Allowance"), false);
  assert.equal(money.isClaimingRace("Maiden", "Allowance Optional Claiming"), true);

  assert.deepEqual(money.claimingFromText("CLM 25000"), { price: 25000, min: 25000, max: 25000 });
  assert.deepEqual(money.claimingFromText("Claiming $25,000"), { price: 25000, min: 25000, max: 25000 });
  assert.deepEqual(money.claimingFromText("Optional Claiming $20,000-$25,000"), { price: null, min: 20000, max: 25000 });
  assert.equal(money.claimingFromText("The $100,000 Derby"), null);
  assert.equal(money.claimingFromText("$25,000"), null, "a bare dollar amount is a purse until a claiming word is with it");
  assert.deepEqual(money.claimingFromCondition("6F, Dirt, $12,500 Maiden Claiming"), { price: 12500, min: 12500, max: 12500 });
  assert.deepEqual(money.claimingFromCondition("$17,500 Starter Optional Claiming"), { price: 17500, min: 17500, max: 17500 });
  assert.deepEqual(money.claimingFromCondition("$15,000-$10,000 Claiming"), { price: null, min: 10000, max: 15000 });
  assert.equal(money.claimingFromCondition("Maiden Special Weight"), null);
  assert.equal(money.claimingFromCondition("$8,000 Starter Allowance"), null);
  assert.equal(money.claimingFromCondition("Allowance"), null);
  assert.deepEqual(money.claimingFromCondition("Claiming $25,000"), { price: 25000, min: 25000, max: 25000 });
  assert.equal(money.claimingFromText("CLM 25000 or CLM 30000"), null, "two prices that are not one range");
  assert.deepEqual(money.claimingFromText("40000CLM"), { price: 40000, min: 40000, max: 40000 });
  assert.deepEqual(money.claimingFromText("FM20000CLM"), { price: 20000, min: 20000, max: 20000 });
  assert.deepEqual(money.claimingFromText("FM7500CL"), { price: 7500, min: 7500, max: 7500 });
  assert.deepEqual(money.claimingFromText("25000CLM"), { price: 25000, min: 25000, max: 25000 });
  assert.equal(money.isClaimingRace("40000CLM"), true);
  assert.equal(money.claimingFromText("FMnw7500cd"), null, "an earnings condition is not a claiming price");
  assert.equal(money.claimingFromText("FMnw5000cd"), null);
  assert.equal(money.claimingFromText("FMTM<68Cd"), null);
  assert.equal(money.isClaimingRace("FMnw7500cd"), false);
  assert.equal(money.claimingFromText("3YO+ CLM"), null, "a claiming class with no amount stays empty");

  const range = money.claimingFromRunners(true, [4500, 5000, null, 0]);
  assert.deepEqual(range.race, { price: null, min: 4500, max: 5000 });
  assert.deepEqual(range.perRunner, [4500, 5000, null, null]);
  const same = money.claimingFromRunners(true, [25000, 0, 25000, null]);
  assert.deepEqual(same.race, { price: 25000, min: 25000, max: 25000 });
  assert.deepEqual(same.perRunner, [25000, null, 25000, null]);
  const stakes = money.resolveClaiming({ type: "stakes", texts: ["Maiden Special Weight"], runnerPrices: [5000, 5000] });
  assert.equal(stakes.isClaiming, false);
  assert.deepEqual(stakes.race, { price: null, min: null, max: null });
  assert.deepEqual(stakes.perRunner, [null, null]);
  assert.deepEqual(money.presentRaceMoney({}), {
    purse: null, purseCurrency: null, purseFormatted: null, claimingPrice: null, claimingPriceMin: null, claimingPriceMax: null,
  });
  assert.equal(money.isMissingRaceMoneySchema({ code: "42883", message: "function racing_feed_apply_money does not exist" }), true);
  assert.equal(money.isMissingRaceMoneySchema({ code: "42703", message: "column claiming_price does not exist" }), true);
});

test("the Equibase day keeps real purses and does not invent a claim on a non-claimer", () => {
  const page = data.listRaces({ offset: 0, limit: 50 });
  const msw = page.records.find((race) => race.race_id === "CD-2026-11-18-R1");
  assert.equal(msw.race_type, "Maiden Special Weight");
  assert.equal(msw.purse, 92000);
  assert.equal(msw.purse_usd, 92000);
  assert.equal(msw.purseCurrency, "USD");
  assert.equal(msw.purseFormatted, "$92,000");
  assert.equal(msw.claimingPrice, null);
  assert.equal(msw.claimingPriceMin, null);
  assert.equal(msw.claimingPriceMax, null);

  const claiming = data.getRace("CT-2026-11-18-R1");
  assert.equal(claiming.race_type, "Maiden Claiming");
  assert.equal(claiming.purse, 13300);
  assert.equal(claiming.purseFormatted, "$13,300");
  assert.equal(claiming.claimingPrice, null, "4500 and 5000 are not one price");
  assert.equal(claiming.claimingPriceMin, 4500);
  assert.equal(claiming.claimingPriceMax, 5000);
  assert.equal(claiming.entries_detail[0].claimingPrice, 4500);
  assert.equal(claiming.entries_detail[0].claim_price_usd, 4500);
  const blank = claiming.entries_detail.find((entry) => entry.claim_price_usd == null);
  assert.equal(blank.claimingPrice, null);

  const optional = data.getRace("CT-2026-11-18-R7");
  assert.equal(optional.claimingPrice, 25000);
  assert.ok(optional.entries_detail.some((entry) => entry.claimingPrice === null));
  assert.ok(optional.entries_detail.some((entry) => entry.claimingPrice === 25000));
  assert.equal(optional.entries_detail.every((entry) => entry.claimingPrice !== 0), true);
});

test("a saved FormFav day and a racing card keep purse and claiming, and a stakes tag is dropped", async () => {
  const database = await installDatabase(supabase);
  try {
  const saved = await supabase.rpc("formfav_history_save_day", {
    p_code: "gallops",
    p_date: "2026-11-01",
    p_races: [
      {
        slug: "charles-town", track: "Charles Town", country: "us", number: 1, name: "Maiden Claiming", class: "CLM 25000",
        distance: "6f", startTime: "2026-11-01T23:00:00Z", fieldSize: 2, purse: 13300, purseCurrency: "USD",
        claimingPrice: 25000, claimingPriceMin: 25000, claimingPriceMax: 25000, purseSeen: true,
        runners: [
          { key: "gallops|fast fox", name: "Fast Fox", position: 1, jockey: "Jo", jockeyKey: "jo", trainer: "Tess", trainerKey: "tess", claimingPrice: 25000 },
          { key: "gallops|slow joe", name: "Slow Joe", position: 2, claimingPrice: null },
        ],
      },
      {
        slug: "churchill", track: "Churchill Downs", country: "us", number: 2, name: "Maiden Special Weight", class: "MSW",
        purse: 92000, purseCurrency: "USD", claimingPrice: null, claimingPriceMin: null, claimingPriceMax: null, purseSeen: true,
        runners: [{ key: "gallops|msw filly", name: "Msw Filly", position: 1, claimingPrice: null }],
      },
    ],
  });
  assert.equal(saved.error, null, JSON.stringify(saved.error));
  const horse = await supabase.rpc("formfav_history_horse", { p_key: "gallops|fast fox", p_before: null });
  assert.equal(horse.error, null, JSON.stringify(horse.error));
  assert.equal(horse.data.starts[0].purse, 13300);
  assert.equal(horse.data.starts[0].purseCurrency, "USD");
  assert.equal(horse.data.starts[0].claimingPrice, 25000);
  assert.equal(horse.data.starts[0].claimingPriceMin, 25000);
  const plain = await supabase.rpc("formfav_history_horse", { p_key: "gallops|msw filly", p_before: null });
  assert.equal(plain.data.starts[0].purse, 92000);
  assert.equal(plain.data.starts[0].claimingPrice, null);
  assert.equal(plain.data.starts[0].claimingPriceMin, null);
  const { rows: [day] } = await database.db.query("select money_saved from formfav_history_days where code = 'gallops' and race_date = '2026-11-01'");
  assert.equal(day.money_saved, true);

  const track = (await database.db.query("insert into racing_tracks(code, name, country) values('CT','Charles Town','US') returning id")).rows[0];
  const meet = (await database.db.query("insert into racing_days(track_id, race_date) values($1,'2026-11-18') returning id", [track.id])).rows[0];
  const claimer = (await database.db.query("insert into racing_races(day_id, race_number, race_type, purse, currency) values($1,1,'maiden_claiming',13300,'USD') returning id", [meet.id])).rows[0];
  const stakes = (await database.db.query("insert into racing_races(day_id, race_number, race_type, name, purse, currency) values($1,2,'stakes','Maiden Special Weight',92000,'USD') returning id", [meet.id])).rows[0];
  const fox = (await database.db.query("insert into racing_horses(name) values('Fast Fox') returning id")).rows[0];
  const filly = (await database.db.query("insert into racing_horses(name) values('Msw Filly') returning id")).rows[0];
  await database.db.query("insert into racing_runners(race_id, horse_id, program_number) values($1,$2,'1'),($3,$4,'1')", [claimer.id, fox.id, stakes.id, filly.id]);
  const applied = await supabase.rpc("racing_feed_apply_money", {
    p_card: {
      source: "equibase", date: "2026-11-18", track: { code: "CT", name: "Charles Town" },
      races: [
        { number: 1, purse: 13300, currency: "USD", claimingPrice: null, claimingPriceMin: 4500, claimingPriceMax: 5000, runners: [{ program: "1", claimingPrice: 4500 }] },
        { number: 2, purse: 92000, currency: "USD", claimingPrice: null, claimingPriceMin: null, claimingPriceMax: null, runners: [{ program: "1", claimingPrice: null }] },
      ],
    },
  });
  assert.equal(applied.error, null, JSON.stringify(applied.error));
  const races = await database.db.query("select race_number, purse, claiming_price, claiming_price_min, claiming_price_max from racing_races order by race_number");
  assert.deepEqual(races.rows.map((row) => [row.race_number, row.purse, row.claiming_price, row.claiming_price_min, row.claiming_price_max]), [
    [1, 13300, null, 4500, 5000],
    [2, 92000, null, null, null],
  ]);
  const tags = await database.db.query(
    "select r.race_number, rn.claiming_price from racing_runners rn join racing_races r on r.id = rn.race_id order by r.race_number",
  );
  assert.deepEqual(tags.rows.map((row) => [row.race_number, row.claiming_price]), [[1, 4500], [2, null]]);
  } finally {
    await database.close();
  }
});
