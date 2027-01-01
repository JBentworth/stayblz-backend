// Claim Game comps, 1st-dam matching, and warm filtered-board speed.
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
const picks = require("../dist/lib/claimPicks");
const pedigree = require("../dist/lib/claimPedigreeEnrich");
const cache = require("../dist/lib/userCache");
const comps = require("../dist/lib/claimSaleComps");
const score = require("../dist/lib/claimPickScore");
const stakes = require("../dist/lib/claimPickStakes");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-comps-dam@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-comps-dam@example.test", "Jay", "Admin"]);
  admin = auth.createSession({
    id: jay,
    username: "jay-comps-dam@example.test",
    displayName: "Jay Admin",
    role: "admin",
    platformRole: "admin",
    email: "jay-comps-dam@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.clearClaimBoardCache();
  cache.clearUserCache();
  pedigree.clearClaimPedigreeCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const started = Date.now();
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json(), ms: Date.now() - started };
}

function boardNames(board) {
  const listed = board.entries || [];
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...new Set([...listed, ...valued, ...rest].map((entry) => entry.horseName).filter(Boolean))];
}

function sheet() {
  return {
    meta: { title: "Comps picks", generated: "2026-12-18 09:15 AM MT", counts: { claiming_races: 1 } },
    counts: { total_entries: 1, unique_horses_cached: 1 },
    standouts_by_tier: { "$10k-$24k": [{ horse: "Sale String Filly", date: soon, race: 4, track: "Otago", claiming_price: 16000 }] },
    inventory: {
      "$10k-$24k": [
        {
          horse: "Sale String Filly",
          why_value: "Sold $45,000 as a yearling. Career earnings $84,000.",
          age_2026: 4,
          entry: {
            track: "Otago",
            track_slug: "otago",
            date: soon,
            race: 4,
            program: "3",
            post_mt: "1:40 PM MT",
            claiming_price: 16000,
            tier: "$10k-$24k",
            purse: "$32,000",
            race_conditions: "$16,000 Claiming",
            trainer: "Test Trainer",
            jockey: "Test Jockey",
            flags: [],
          },
          sex: { value: "filly", sex_line: "FILLY", breeding_future_category: "breeding_future", is_gelding: false },
          pedigree: { sire: "Sire A", dam: "Taylor's Tourist", dam_sire: "Dam Sire A", pedigree_line: "Sire A x Taylor's Tourist" },
          value_evidence: {
            own_black_type: { confirmed: true, text: "At 3: 2nd Example S.", source: "stored" },
            first_dam: { dam_name: "Taylor's Tourist", dam_black_type_confirmed: true, dam_black_type_text: "1st Tourist Stakes", checked: true, sources: [] },
            record_and_earnings: { record: "12 sts: 3-2-1", earnings_usd: "$84,000" },
            sales_history: {
              sales_pq: "KEESEP'24 hip 12 $45,000",
              catalog_sales: "OBS April 2yo $25k",
              max_sale_price_usd: "$45,000",
              sources: [],
            },
          },
          layoff: { checked: false },
          vets_list: { checked: false, on_list: null, status_note: "Not checked", sources: [] },
        },
      ],
    },
  };
}

async function seedDamBoard() {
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
       ('gallops', $1, 'gulfstream', 2, 'Gulfstream Park', 'Allowance', 'Fillies & Mares', null, 'us', 'open')`,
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
}

test("comps parser reads real-world sale strings and skips RNA prices", () => {
  assert.equal(comps.parseClaimMoney(25000), 25000);
  assert.equal(comps.parseClaimMoney("25000.00"), 25000);
  assert.equal(comps.parseClaimMoney("$25,000"), 25000);
  assert.equal(comps.parseClaimMoney("25k"), 25000);
  assert.equal(comps.parseClaimSaleUsd("KEESEP'24 hip 12 $90,000"), 90000);
  assert.equal(comps.parseClaimSaleUsd("OBS April 2yo $25k"), 25000);
  assert.equal(comps.parseClaimSaleUsd("OBSMAR'22 $260K"), 260000);
  assert.equal(comps.parseClaimSaleUsd("KEESEP'18 $275K; FTKHRA'21 $180K"), 275000);
  assert.equal(comps.parseClaimSaleUsd("$1.25M"), 1250000);
  assert.equal(comps.parseClaimSaleUsd("$45,000"), 45000);
  assert.equal(comps.parseClaimSaleUsd("$85k"), 85000);
  assert.equal(comps.parseClaimSaleUsd("RNA $12,000"), null);
  assert.equal(comps.parseClaimSaleUsd("Sold $45,000; RNA $12,000"), 45000);
  const collected = comps.collectClaimSaleComps({
    maxSalePriceUsd: "$45,000",
    salesPq: "KEESEP'24 hip 12 $45,000",
    catalogSales: "OBS April 2yo $25k",
  });
  assert.equal(collected.length >= 2, true);
  assert.equal(comps.maxClaimSaleUsd({ salesPq: "KEESEP'24 hip 12 $90,000" }), 90000);
});

test("a stored sale comp produces a commercial estimate even when earnings are missing", () => {
  const estimate = score.estimateCommercialValue({
    horseName: "Sale Only",
    sex: "filly",
    age: 3,
    claimingPrice: 20000,
    optionalClaiming: false,
    record: null,
    earningsUsd: null,
    salePriceUsd: 90000,
    ownBlackType: false,
    ownBlackTypeText: null,
    ownStakesWinner: false,
    ownStakesPlaced: false,
    damStakesWinner: null,
    damStakesPlaced: null,
  }, stakes.aggregateStakesCredentials({ ownStakesWinner: false, ownStakesPlaced: false }), null);
  assert.ok(estimate);
  assert.equal(estimate.lowUsd > 0, true);
  assert.match(estimate.basis.join(" "), /Prior sale \$90,000/);
});

test("Top Picks and My Targets populate real comps from sale strings", async () => {
  const imported = await call("/api/claim-game/value-reports", { method: "POST", body: sheet() });
  assert.equal(imported.status, 201, JSON.stringify(imported.data));
  game.clearClaimBoardCache();
  picks.forgetClaimPicks(jay);
  cache.clearUserCache();

  const weekly = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
  const pick = (weekly.data.picks || []).find((row) => row.horseName === "Sale String Filly");
  assert.ok(pick, JSON.stringify(weekly.data).slice(0, 800));
  assert.equal(pick.salePriceUsd, 45000);
  assert.equal(pick.compCount > 0, true);
  assert.equal(Array.isArray(pick.comps) && pick.comps.length > 0, true);
  assert.equal(Array.isArray(pick.saleComps) && pick.saleComps.length > 0, true);
  assert.ok(pick.commercialValueEstimate, JSON.stringify(pick.commercialValueEstimate));
  assert.equal(pick.commercialValueEstimate.lowUsd > 0, true);
  assert.equal(pick.commercialValueEstimate.highUsd > pick.commercialValueEstimate.lowUsd, true);

  const watched = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: {
      horseName: "Sale String Filly",
      raceDate: soon,
      trackName: "Otago",
      raceNumber: 4,
      claimingPrice: 16000,
    },
  });
  assert.equal(watched.status, 201, JSON.stringify(watched.data));

  const targets = await call("/api/claim-game/targets");
  assert.equal(targets.status, 200, JSON.stringify(targets.data));
  const target = (targets.data.items || []).find((row) => row.horseName === "Sale String Filly");
  assert.ok(target, JSON.stringify(targets.data));
  assert.equal(target.salePriceUsd, pick.salePriceUsd);
  assert.equal(target.compCount, pick.compCount);
  assert.deepEqual(target.commercialValueEstimate, pick.commercialValueEstimate);
});

test("signal=dam matches every foal of a black-type mare across name variants", async () => {
  await seedDamBoard();
  const warm = await call("/api/claim-game/board?days=14&limit=50");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));

  const anyRace = await call("/api/claim-game/board?days=14&limit=50&signal=dam");
  assert.equal(anyRace.status, 200, JSON.stringify(anyRace.data));
  const names = boardNames(anyRace.data);
  assert.equal(names.includes("Knocked Out"), true, names.join(", "));
  assert.equal(names.includes("Tour Guest"), true, names.join(", "));
  assert.equal(names.includes("Apostrophe Kid"), true, names.join(", "));
  assert.equal(names.includes("Allowance Tourist"), true, names.join(", "));
  assert.equal(names.includes("Plain Runner"), false, names.join(", "));
  assert.equal(anyRace.data.total >= 4, true, `expected at least 4 dam matches, got ${anyRace.data.total}`);

  const claiming = await call("/api/claim-game/board?days=14&limit=50&sex=fm&claimingOnly=1&signal=dam");
  assert.equal(claiming.status, 200, JSON.stringify(claiming.data));
  const claimingNames = boardNames(claiming.data);
  assert.equal(claimingNames.includes("Knocked Out"), true, claimingNames.join(", "));
  assert.equal(claimingNames.includes("Tour Guest"), true, claimingNames.join(", "));
  assert.equal(claimingNames.includes("Allowance Tourist"), false, claimingNames.join(", "));
  assert.equal(claiming.data.total >= 3, true);

  const nonClaiming = await call("/api/claim-game/board?days=14&limit=50&sex=fm&nonClaiming=1&signal=dam");
  assert.equal(boardNames(nonClaiming.data).includes("Allowance Tourist"), true);
});

test("warm signal=dam filters and picks stay on the in-memory board", async () => {
  await seedDamBoard();
  const warmBoard = await call("/api/claim-game/board?days=14&limit=15");
  assert.equal(warmBoard.status, 200, JSON.stringify(warmBoard.data));
  const warmPicks = await call("/api/claim-game/picks?limit=20&window=week");
  assert.equal(warmPicks.status, 200, JSON.stringify(warmPicks.data));

  const started = Date.now();
  const [damCount, claimingDam, picksWarm, targetsWarm, status] = await Promise.all([
    call("/api/claim-game/board?days=14&limit=1&summaryOnly=1&sex=fm&signal=dam"),
    call("/api/claim-game/board?days=14&limit=1&summaryOnly=1&sex=fm&claimingOnly=1&signal=dam"),
    call("/api/claim-game/picks?limit=20&window=week"),
    call("/api/claim-game/targets"),
    call("/api/claim-game/status"),
  ]);
  const elapsed = Date.now() - started;
  assert.equal(damCount.status, 200, JSON.stringify(damCount.data));
  assert.equal(claimingDam.status, 200, JSON.stringify(claimingDam.data));
  assert.equal(picksWarm.status, 200, JSON.stringify(picksWarm.data));
  assert.equal(targetsWarm.status, 200, JSON.stringify(targetsWarm.data));
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(damCount.data.total >= 3, true, JSON.stringify(damCount.data.total));
  assert.equal(damCount.ms < 200, true, `warm dam count took ${damCount.ms}ms`);
  assert.equal(claimingDam.ms < 200, true, `warm claiming dam count took ${claimingDam.ms}ms`);
  assert.equal(picksWarm.ms < 1000, true, `warm picks took ${picksWarm.ms}ms`);
  assert.equal(targetsWarm.ms < 1000, true, `warm targets took ${targetsWarm.ms}ms`);
  assert.equal(elapsed < 1000, true, `warm Claim Game reads waited ${elapsed}ms`);
});
