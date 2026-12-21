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
const rules = require("../dist/lib/claimGameScoutRules");

const ann = "a1111111-1111-4111-8111-111111111111";
const jay = "c3333333-3333-4333-8333-333333333333";

let database, db, server, origin, member, admin, today;

function entry(fields) {
  return {
    horseKey: fields.horseKey || fields.horseName,
    horseName: fields.horseName,
    sire: fields.sire || "Sire",
    dam: fields.dam || "Dam",
    damSire: "Dam Sire",
    sex: fields.sex || "filly",
    age: fields.age ?? 4,
    trackName: fields.trackName || "Delta Downs",
    trackSlug: "delta-downs",
    raceNumber: fields.raceNumber ?? 3,
    raceDate: fields.raceDate,
    postTime: "1:40 PM MT",
    claimingPrice: fields.claimingPrice ?? 20000,
    purse: fields.purse ?? 80000,
    raceConditions: fields.raceConditions || "$20,000 Claiming",
    isOptionalClaiming: false,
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
    riskNotes: null,
    trainer: "Test Trainer",
    jockey: "Test Jockey",
    stayblzProfileUrl: null,
    formfavCode: "gallops",
    valueEntryId: null,
    publishedBriefId: null,
    scoutBrief: null,
    value: {
      tier: "$10k-$24k",
      standout: false,
      standoutRank: null,
      sortIndex: 1,
      breedingFutureCategory: fields.sex === "gelding" ? "gelding" : "breeding_future",
      sex: fields.sex || "filly",
      sexLine: fields.sex === "gelding" ? "GELDING — NO BREEDING FUTURE" : "FILLY — breeding-future prospect",
      isGelding: fields.sex === "gelding",
      age: fields.age ?? 4,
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
        optionalClaiming: false,
        optionalClaimNote: null,
        alsoEligible: false,
        scratched: false,
        scratchNote: null,
        trainer: "Test Trainer",
        jockey: "Test Jockey",
        entriesSource: null,
      },
      pedigree: { sire: "Sire", dam: "Dam", damSire: "Dam Sire", line: null, status: null, source: null },
      ownBlackType: { confirmed: fields.ownBlackType === true, text: fields.ownBlackType ? "At 3: 3rd Mike Lee S" : null, source: null },
      firstDam: { damBlackTypeConfirmed: fields.damBlackType === true, damBlackTypeText: fields.damBlackType ? "Dam stakes" : null },
      record: fields.record ?? "11 sts: 3-5-3",
      earningsUsd: fields.earningsToTag ? 100000 : null,
      earningsToTag: fields.earningsToTag ?? 3,
      salesHistory: { salesPq: null, catalogSales: null, maxSalePriceUsd: null },
      saleToTag: null,
      whyValue: null,
      valueScore: null,
      riskFlags: [],
      reEntered: false,
      reEnteredNote: null,
      layoff: { isLongLayoff: false },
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

test("normalizeHorseSex maps stored codes and words cleanly", () => {
  assert.equal(rules.normalizeHorseSex("C"), "colt_horse");
  assert.equal(rules.normalizeHorseSex("H"), "colt_horse");
  assert.equal(rules.normalizeHorseSex("Entire"), "colt_horse");
  assert.equal(rules.normalizeHorseSex("Colt"), "colt_horse");
  assert.equal(rules.normalizeHorseSex("Horse"), "colt_horse");
  assert.equal(rules.normalizeHorseSex("Rig"), "colt_horse");
  assert.equal(rules.normalizeHorseSex("F"), "filly_mare");
  assert.equal(rules.normalizeHorseSex("M"), "filly_mare");
  assert.equal(rules.normalizeHorseSex("Filly"), "filly_mare");
  assert.equal(rules.normalizeHorseSex("Mare"), "filly_mare");
  assert.equal(rules.normalizeHorseSex("G"), "gelding");
  assert.equal(rules.normalizeHorseSex("Gelding"), "gelding");
  assert.equal(rules.normalizeHorseSex(""), null);
  assert.equal(rules.parseCareerStarts("11 sts: 3-5-3"), 11);
  assert.equal(rules.parseCareerStarts("4 Starts: 0-0-0"), 4);
  assert.equal(rules.parseCareerStarts(null), null);
});

test("excluding geldings keeps only exact matches in picks and lists geldings as near misses", () => {
  const today = "2026-12-19";
  const board = [];
  for (let i = 0; i < 25; i++) {
    board.push(entry({
      horseName: `Filly ${i}`,
      raceDate: today,
      raceNumber: (i % 12) + 1,
      sex: "filly",
      earningsToTag: 6 - (i * 0.05),
      ownBlackType: i % 2 === 0,
      record: `${3 + (i % 5)} sts: 1-0-0`,
    }));
  }
  for (let i = 0; i < 8; i++) {
    board.push(entry({
      horseName: `Gelding ${i}`,
      raceDate: today,
      raceNumber: (i % 4) + 1,
      trackName: "Fair Grounds",
      sex: "gelding",
      earningsToTag: 5.8 - (i * 0.05),
      ownBlackType: true,
      record: "6 sts: 2-1-0",
    }));
  }
  const selected = picks.selectClaimPicks(board, [], today, 20, {
    ...rules.DEFAULT_SCOUT_RULES,
    allowedSexes: ["colt_horse", "filly_mare"],
    minPicks: 10,
  });
  assert.equal(selected.picks.length, 20);
  assert.equal(selected.picks.every((pick) => pick.sex !== "gelding" && pick.matchType === "exact"), true);
  assert.equal(selected.nearMisses.every((pick) => pick.sex === "gelding" && pick.matchType === "closest"), true);
  assert.equal(selected.nearMisses.length > 0, true);
  assert.equal(selected.rulesSummary.hasActiveRules, true);
  assert.equal(selected.exactMatchCount, 20);
  assert.equal(selected.rulesSummary.exactMatchCount, 20);
  assert.equal(selected.rulesSummary.closestMatchCount, selected.nearMisses.length);
  assert.equal(selected.rulesSummary.totalPoolCount >= 20, true);
  assert.equal(selected.picks.some((pick) => /^Filly /.test(pick.horseName)), true);
  assert.equal(selected.picks.some((pick) => /^Gelding /.test(pick.horseName)), false);
});

test("black-type, max starts, missedRules, and mostRestrictiveRule work together", () => {
  const today = "2026-12-19";
  const board = [
    entry({ horseName: "Own Only", raceDate: today, raceNumber: 1, ownBlackType: true, earningsToTag: 5, claimingPrice: 12000, record: "4 sts: 1-0-0" }),
    entry({ horseName: "Dam Only", raceDate: today, raceNumber: 2, damBlackType: true, earningsToTag: 4.5, claimingPrice: 12000, record: "5 sts: 1-0-0" }),
    entry({ horseName: "No Black", raceDate: today, raceNumber: 3, earningsToTag: 4, claimingPrice: 12000, record: "6 sts: 1-0-0" }),
    entry({ horseName: "Busy Horse", raceDate: today, raceNumber: 4, ownBlackType: true, earningsToTag: 4.8, claimingPrice: 12000, record: "14 sts: 3-2-1" }),
    entry({ horseName: "Unknown Starts", raceDate: today, raceNumber: 5, ownBlackType: true, earningsToTag: 4.2, claimingPrice: 12000, record: null }),
    entry({ horseName: "Pricey", raceDate: today, raceNumber: 6, ownBlackType: true, earningsToTag: 3.8, claimingPrice: 25000, record: "3 sts: 1-0-0" }),
  ];
  board[4].value.record = null;

  const selected = picks.selectClaimPicks(board, [], today, 20, {
    ...rules.DEFAULT_SCOUT_RULES,
    blackType: "own_only",
    maxStarts: 10,
    maxClaimPrice: 15000,
    minPicks: 10,
  });

  const byName = Object.fromEntries(selected.picks.map((pick) => [pick.horseName, pick]));
  const nearByName = Object.fromEntries(selected.nearMisses.map((pick) => [pick.horseName, pick]));
  assert.equal(selected.picks.every((pick) => pick.matchType === "exact"), true);
  assert.equal(byName["Own Only"].matchType, "exact");
  assert.deepEqual(byName["Own Only"].missedRules, []);
  assert.equal(selected.picks.some((pick) => pick.horseName === "Busy Horse"), false);
  assert.equal(nearByName["Busy Horse"].matchType, "closest");
  assert.equal(nearByName["Busy Horse"].missedRules.includes("14 starts (limit 10)"), true);
  assert.equal(nearByName["Unknown Starts"].matchType, "closest");
  assert.equal(nearByName["Unknown Starts"].missedRules.includes("Starts not on file"), true);
  assert.equal(nearByName["Dam Only"].matchType, "closest");
  assert.equal(nearByName["Dam Only"].missedRules.includes("No own black-type"), true);
  assert.equal(nearByName["Pricey"].missedRules.some((line) => /\$25,000 tag \(limit \$15,000\)/.test(line)), true);
  assert.equal(selected.exactMatchCount, selected.picks.length);
  assert.equal(selected.rulesSummary.needsAdjustment, true);
  assert.equal(selected.rulesSummary.mostRestrictiveRule != null, true);
  assert.equal(["blackType", "maxStarts", "maxClaimPrice"].includes(selected.rulesSummary.mostRestrictiveRule.key), true);
  assert.match(selected.rulesSummary.mostRestrictiveRule.suggestion, /adds \d+ more picks this week/);
  assert.equal(selected.rulesSummary.ruleBreakdown.length >= 2, true);
});

test("active scout rules keep exact matches in picks and put closest matches in nearMisses", () => {
  const today = "2026-12-19";
  const board = [];
  for (let i = 0; i < 3; i++) {
    board.push(entry({
      horseName: `Exact ${i}`,
      raceDate: today,
      raceNumber: i + 1,
      sex: "colt",
      ownBlackType: true,
      earningsToTag: 5,
      record: "3 sts: 1-0-0",
    }));
  }
  for (let i = 0; i < 30; i++) {
    board.push(entry({
      horseName: `Closest ${i}`,
      raceDate: today,
      raceNumber: (i % 14) + 1,
      trackName: i % 2 === 0 ? "Delta Downs" : "Fair Grounds",
      sex: "gelding",
      ownBlackType: true,
      earningsToTag: 4.5 - (i * 0.01),
      record: "4 sts: 1-0-0",
    }));
  }
  const selected = picks.selectClaimPicks(board, [], today, 20, {
    ...rules.DEFAULT_SCOUT_RULES,
    allowedSexes: ["colt_horse", "filly_mare"],
    minPicks: 10,
  });
  assert.equal(selected.picks.length, 3);
  assert.equal(selected.exactMatchCount, 3);
  assert.equal(selected.rulesSummary.exactMatchCount, 3);
  assert.equal(selected.nearMisses.length, 20);
  assert.equal(selected.rulesSummary.closestMatchCount, 20);
  assert.equal(selected.picks.every((pick) => pick.matchType === "exact" && /^Exact /.test(pick.horseName)), true);
  assert.equal(selected.nearMisses.every((pick) => pick.matchType === "closest" && /^Closest /.test(pick.horseName)), true);
  assert.equal(selected.rulesSummary.needsAdjustment, true);
  assert.equal(selected.rulesSummary.mostRestrictiveRule.key, "allowedSexes");
  assert.match(selected.rulesSummary.mostRestrictiveRule.suggestion, /Including geldings adds/);
});

test("no active scout rules leaves nearMisses empty and keeps default picks", () => {
  const today = "2026-12-19";
  const board = [
    entry({ horseName: "Open Filly", raceDate: today, raceNumber: 1, sex: "filly", earningsToTag: 4, ownBlackType: true }),
    entry({ horseName: "Open Gelding", raceDate: today, raceNumber: 2, sex: "gelding", earningsToTag: 3, ownBlackType: true }),
  ];
  const selected = picks.selectClaimPicks(board, [], today, 20, rules.DEFAULT_SCOUT_RULES);
  assert.equal(selected.rulesSummary.hasActiveRules, false);
  assert.deepEqual(selected.nearMisses, []);
  assert.equal(selected.picks.length, 2);
  assert.equal(selected.exactMatchCount, 2);
  assert.equal(selected.picks.every((pick) => pick.matchType === "exact"), true);
});

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  for (const [id, email, first, last] of [
    [ann, "ann@example.test", "Ann", "Archer"],
    [jay, "jay@example.test", "Jay", "Admin"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
  }
  await db.query(
    `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
     values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
    [ann],
  );
  member = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const session of [member, admin]) auth.destroySession(session);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(path, { method = "GET", body, who = member } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + who, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}

test("preferences endpoints persist scout rules and picks honor a query override", async () => {
  const accepted = await call("/api/claim-game/consent", { method: "POST", body: { accepted: true } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));

  const defaults = await call("/api/claim-game/preferences");
  assert.equal(defaults.status, 200, JSON.stringify(defaults.data));
  assert.deepEqual(defaults.data.defaults.allowedSexes, ["colt_horse", "filly_mare", "gelding"]);
  assert.equal(defaults.data.rules.blackType, "any");
  assert.equal(defaults.data.rules.minPicks, 10);

  const saved = await call("/api/claim-game/preferences", {
    method: "PUT",
    body: {
      allowedSexes: ["colt_horse", "filly_mare"],
      blackType: "own_or_dam",
      maxStarts: 10,
      maxAge: null,
      minClaimPrice: null,
      maxClaimPrice: 25000,
      minPicks: 8,
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.saved, true);
  assert.deepEqual(saved.data.rules.allowedSexes, ["colt_horse", "filly_mare"]);
  assert.equal(saved.data.rules.blackType, "own_or_dam");
  assert.equal(saved.data.rules.maxStarts, 10);
  assert.equal(saved.data.rules.maxClaimPrice, 25000);
  assert.equal(saved.data.rules.minPicks, 8);

  const again = await call("/api/claim-game/preferences");
  assert.equal(again.status, 200);
  assert.equal(again.data.rules.maxStarts, 10);

  const bad = await call("/api/claim-game/preferences", {
    method: "PUT",
    body: { allowedSexes: [], blackType: "own_only" },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "rules_invalid");

  const raceDate = game.addDays(today, 1);
  const imported = await call("/api/claim-game/value-reports", {
    method: "POST",
    who: admin,
    body: {
      meta: { title: "Scout rules picks", generated: "2026-12-19 09:15 AM MT", counts: { claiming_races: 1 } },
      counts: { total_entries: 2, unique_horses_cached: 2 },
      standouts_by_tier: {},
      inventory: {
        "$10k-$24k": [
          {
            horse: "Rule Filly",
            why_value: "own black type",
            age_2026: 3,
            entry: {
              track: "Delta Downs",
              date: raceDate,
              race: 2,
              claiming_price: 20000,
              tier: "$10k-$24k",
              purse: "$40,000",
              race_conditions: "$20,000 Claiming",
              scratched_on_entries: false,
            },
            sex: { value: "filly", breeding_future_category: "breeding_future", is_gelding: false },
            pedigree: { sire: "Sire", dam: "Dam", dam_sire: "Dam Sire" },
            value_evidence: {
              own_black_type: { confirmed: true, text: "At 3: 3rd Mike Lee S" },
              first_dam: { dam_name: "Dam", dam_black_type_confirmed: false, dam_black_type_text: null, checked: true },
              record_and_earnings: { record: "5 sts: 1-0-0", earnings_usd: 80000 },
              sales_history: { sales_pq: null, max_sale_price_usd: null },
            },
            layoff: { checked: false },
            vets_list: { checked: false },
          },
          {
            horse: "Rule Gelding",
            why_value: "earnings",
            age_2026: 5,
            entry: {
              track: "Delta Downs",
              date: raceDate,
              race: 4,
              claiming_price: 18000,
              tier: "$10k-$24k",
              purse: "$35,000",
              race_conditions: "$18,000 Claiming",
              scratched_on_entries: false,
            },
            sex: { value: "gelding", breeding_future_category: "gelding", is_gelding: true },
            pedigree: { sire: "Sire", dam: "Dam", dam_sire: "Dam Sire" },
            value_evidence: {
              own_black_type: { confirmed: true, text: "At 4: 2nd Stakes" },
              first_dam: { dam_name: "Dam", dam_black_type_confirmed: false, dam_black_type_text: null, checked: true },
              record_and_earnings: { record: "8 sts: 2-1-0", earnings_usd: 90000 },
              sales_history: { sales_pq: null, max_sale_price_usd: null },
            },
            layoff: { checked: false },
            vets_list: { checked: false },
          },
        ],
      },
    },
  });
  assert.equal(imported.status, 201, JSON.stringify(imported.data));

  const listed = await call("/api/claim-game/picks?limit=20");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.rulesSummary.hasActiveRules, true);
  assert.equal(listed.data.picks.some((pick) => pick.horseName === "Rule Filly"), true);
  assert.equal(listed.data.picks.some((pick) => pick.horseName === "Rule Gelding"), false);
  assert.equal(listed.data.nearMisses.some((pick) => pick.horseName === "Rule Gelding"), true);
  assert.equal(listed.data.exactMatchCount, listed.data.picks.length);
  assert.equal(listed.data.updatedAt, listed.data.generatedAt);

  const preview = await call("/api/claim-game/picks?limit=20&allowedSexes=colt_horse,filly_mare,gelding&blackType=any&maxStarts=&maxClaimPrice=");
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.rulesSummary.activeRules.blackType, "any");
  assert.equal(preview.data.picks.some((pick) => pick.horseName === "Rule Gelding"), true);
});

test("preferences and picks fall back cleanly when the scout rules table is absent", async () => {
  await db.query("drop table if exists public.claim_game_scout_rules");
  const prefs = await call("/api/claim-game/preferences");
  assert.equal(prefs.status, 200, JSON.stringify(prefs.data));
  assert.equal(prefs.data.rules.minPicks, 10);
  assert.deepEqual(prefs.data.defaults.allowedSexes, ["colt_horse", "filly_mare", "gelding"]);

  const put = await call("/api/claim-game/preferences", {
    method: "PUT",
    body: { allowedSexes: ["filly_mare"], blackType: "any", minPicks: 10 },
  });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal(put.data.saved, false);
  assert.deepEqual(put.data.rules.allowedSexes, ["filly_mare"]);

  const listed = await call("/api/claim-game/picks?limit=5&allowedSexes=filly_mare&blackType=any");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.rulesSummary.activeRules.allowedSexes.includes("filly_mare"), true);
  assert.equal(Array.isArray(listed.data.picks), true);
});
