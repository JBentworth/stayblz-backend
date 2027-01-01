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
const siblings = require("../dist/lib/claimGameSiblings");
const upside = require("../dist/lib/claimGameUpside");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

function boardNames(board) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...new Set([...(board.entries || []), ...valued, ...rest].map((entry) => entry.horseName))];
}

function boardEntry(board, name) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  return [...(board.entries || []), ...valued, ...rest].find((entry) => entry.horseName === name) || null;
}

function pickEntry(fields) {
  return {
    horseKey: fields.horseName,
    horseName: fields.horseName,
    sire: fields.sire || "Sire",
    dam: fields.dam === undefined ? "Dam" : fields.dam,
    damSire: "Dam Sire",
    sex: fields.sex || "filly",
    age: 4,
    trackName: "Delta Downs",
    raceDate: fields.raceDate || "2026-12-19",
    claimingPrice: fields.claimingPrice ?? 16000,
    purse: fields.purse ?? 20000,
    raceConditions: fields.raceConditions || "$16,000 Claiming",
    isClaiming: true,
    isOptionalClaiming: false,
    ownBlackType: fields.ownBlackType === true,
    ownBlackTypeText: fields.ownBlackTypeText || (fields.ownBlackType ? "At 3: 1st Test Stakes" : null),
    damBlackType: fields.damBlackType === true,
    damBlackTypeText: fields.damBlackType ? "At 2: 1st Valley View S" : null,
    firstDamText: fields.damBlackType ? "At 2: 1st Valley View S" : null,
    classDrop: fields.classDrop === true,
    hasStakesSibling: fields.hasStakesSibling === true,
    notableSiblings: fields.notableSiblings || [],
    stakesSiblingSummary: fields.stakesSiblingSummary || null,
    value: {
      isGelding: fields.sex === "gelding",
      breedingFutureCategory: fields.sex === "gelding" ? "gelding" : "breeding_future",
      sex: fields.sex || "filly",
      record: fields.record ?? null,
      earningsUsd: fields.earningsUsd ?? null,
      earningsToTag: fields.earningsToTag ?? null,
      saleToTag: fields.saleToTag ?? null,
      ownBlackType: { confirmed: fields.ownBlackType === true, text: fields.ownBlackTypeText || null },
      firstDam: { damBlackTypeConfirmed: fields.damBlackType === true, damBlackTypeText: fields.damBlackType ? "At 2: 1st Valley View S" : null },
      salesHistory: { maxSalePriceUsd: fields.salePrice ?? null },
      race: { claimingPrice: fields.claimingPrice ?? 16000, purseAmount: fields.purse ?? 20000, conditions: fields.raceConditions || "$16,000 Claiming", alsoEligible: false, optionalClaiming: false },
      standout: false,
      layoff: { isLongLayoff: false },
    },
  };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-upside@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-upside@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-upside@example.test", displayName: "Jay Admin", role: "admin", email: "jay-upside@example.test" });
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

async function call(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return { status: response.status, data: await response.json() };
}

test("dam matching excludes the claiming horse and ignores a blank dam", () => {
  const index = siblings.buildSiblingIndex([
    { name: "Claim Kid", dam: "Shared Dam", sire: "Sire One", stakesWinner: true, gradedStakes: true, stakesNote: "1st Test G1", earningsUsd: 400000, salePriceUsd: null, saleLabel: null },
    { name: "Art Star", dam: "Shared Dam (IRE)", sire: "Sire Two", stakesWinner: true, gradedStakes: true, stakesNote: "1st Pegasus World Cup G1", earningsUsd: 4200000, salePriceUsd: null, saleLabel: null },
    { name: "Quiet Foal", dam: "Shared Dam", sire: "Sire Two", stakesWinner: false, gradedStakes: false, stakesNote: null, earningsUsd: 12000, salePriceUsd: 8000, saleLabel: null },
  ]);
  const matched = siblings.matchSiblingsForRunner({ horseName: "Claim Kid", dam: "Shared Dam", sire: "Sire One" }, index);
  assert.equal(matched.hasStakesSibling, true);
  assert.deepEqual(matched.notableSiblings.map((row) => row.name), ["Art Star"]);
  assert.equal(matched.notableSiblings[0].relation, "half-sibling");
  assert.match(matched.stakesSiblingSummary, /Half-sibling to Art Star/);
  assert.match(matched.stakesSiblingSummary, /G1W/);

  const blank = siblings.matchSiblingsForRunner({ horseName: "No Dam", dam: "  ", sire: "Sire One" }, index);
  assert.equal(blank.hasStakesSibling, false);
  assert.deepEqual(blank.notableSiblings, []);
  assert.equal(blank.stakesSiblingSummary, null);

  const missing = siblings.matchSiblingsForRunner({ horseName: "No Dam", dam: null, sire: "Sire One" }, index);
  assert.equal(missing.hasStakesSibling, false);
});

test("notable siblings rank stakes winners ahead of high earners and high sellers", () => {
  const index = siblings.buildSiblingIndex([
    { name: "Sale Star", dam: "Rank Dam", sire: "Sire A", stakesWinner: false, gradedStakes: false, stakesNote: null, earningsUsd: 20000, salePriceUsd: 450000, saleLabel: "KEESEP $450K" },
    { name: "Earn Star", dam: "Rank Dam", sire: "Sire A", stakesWinner: false, gradedStakes: false, stakesNote: null, earningsUsd: 310000, salePriceUsd: null, saleLabel: null },
    { name: "Stake Star", dam: "Rank Dam", sire: "Sire B", stakesWinner: true, gradedStakes: false, stakesNote: "1st Local Stakes", earningsUsd: 90000, salePriceUsd: null, saleLabel: null },
    { name: "Grade Star", dam: "Rank Dam", sire: "Sire C", stakesWinner: true, gradedStakes: true, stakesNote: "1st Test S. [G2]", earningsUsd: 180000, salePriceUsd: null, saleLabel: null },
  ]);
  const matched = siblings.matchSiblingsForRunner({ horseName: "Rank Kid", dam: "Rank Dam", sire: "Sire Z" }, index);
  assert.deepEqual(matched.notableSiblings.map((row) => row.name), ["Grade Star", "Stake Star", "Earn Star"]);
  assert.equal(matched.notableSiblings.length, 3);
  assert.equal(matched.notableSiblings[2].earningsUsd, 310000);
  const saleOnly = siblings.matchSiblingsForRunner({ horseName: "Sale Kid", dam: "Other Dam", sire: "Sire Z" }, siblings.buildSiblingIndex([
    { name: "Sale Star", dam: "Other Dam", sire: "Sire A", stakesWinner: false, gradedStakes: false, stakesNote: null, earningsUsd: null, salePriceUsd: 450000, saleLabel: "KEESEP $450K" },
  ]));
  assert.equal(saleOnly.hasStakesSibling, true);
  assert.match(saleOnly.stakesSiblingSummary, /KEESEP \$450K/);
});

test("family sibling names resolve only when stored facts make that horse notable", () => {
  const index = siblings.buildSiblingIndex([
    { name: "Art Collector", dam: null, sire: "Lookin At Lucky", stakesWinner: true, gradedStakes: true, stakesNote: "1st Pegasus World Cup G1", earningsUsd: 4200000, salePriceUsd: null, saleLabel: null },
  ]);
  const matched = siblings.matchSiblingsForRunner({
    horseName: "Classic Legacy",
    dam: null,
    sire: "Into Mischief",
    familySiblings: ["Art Collector"],
  }, index);
  assert.equal(matched.hasStakesSibling, true);
  assert.equal(matched.notableSiblings[0].name, "Art Collector");
});

test("pickScore adds a modest stakes-sibling boost without overpowering black type", () => {
  const base = picks.scoreClaimPick(pickEntry({ horseName: "Plain Kid", earningsToTag: 2 }));
  const boosted = picks.scoreClaimPick(pickEntry({
    horseName: "Family Kid",
    earningsToTag: 2,
    hasStakesSibling: true,
    notableSiblings: [{
      name: "Art Star",
      relation: "half-sibling",
      stakesWinner: true,
      gradedStakes: true,
      stakesNote: "1st Test G1",
      earningsUsd: 4200000,
      salePriceUsd: null,
      saleLabel: null,
      summary: "Half-sibling to Art Star (G1W, $4.2M)",
    }],
    stakesSiblingSummary: "Half-sibling to Art Star (G1W, $4.2M)",
  }));
  assert.equal(boosted.score, base.score + 8);
  assert.equal(boosted.signal, true);
  assert.ok(boosted.score < base.score + 25);
  const built = picks.buildClaimPick(pickEntry({
    horseName: "Family Kid",
    earningsToTag: 2,
    hasStakesSibling: true,
    notableSiblings: boosted.score ? [{
      name: "Art Star",
      relation: "half-sibling",
      stakesWinner: true,
      gradedStakes: true,
      stakesNote: "1st Test G1",
      earningsUsd: 4200000,
      salePriceUsd: null,
      saleLabel: null,
      summary: "Half-sibling to Art Star (G1W, $4.2M)",
    }] : [],
    stakesSiblingSummary: "Half-sibling to Art Star (G1W, $4.2M)",
  }), [], 1);
  assert.equal(built.hasStakesSibling, true);
  assert.equal(built.notableSiblings[0].name, "Art Star");
  assert.equal(typeof built.raceUpsideScore, "number");
  assert.equal(typeof built.auctionUpsideScore, "number");
  assert.ok(["race", "auction", "dual", "watch"].includes(built.upsideStrategy));
});

test("upside scores classify race-only, auction-flip, dual, and sparse horses", () => {
  const raceHorse = upside.computeUpsideFacts(pickEntry({
    horseName: "Race Gelding",
    sex: "gelding",
    earningsUsd: 96000,
    earningsToTag: 6,
    record: "18 sts: 6-4-3",
    classDrop: true,
    raceConditions: "Allowance",
    purse: 50000,
    claimingPrice: 16000,
  }));
  assert.ok(raceHorse.raceUpsideScore >= 50);
  assert.ok(raceHorse.raceUpsideScore >= raceHorse.auctionUpsideScore + 8);
  assert.equal(raceHorse.upsideStrategy, "race");
  assert.equal(raceHorse.upsideStrategyLabel, "Race Upside");
  assert.match(raceHorse.upsideSummary, /Race-keep angle/);
  assert.match(raceHorse.upsideSummary, /\$16,000 tag/);

  const auctionHorse = upside.computeUpsideFacts(pickEntry({
    horseName: "Flip Filly",
    sex: "filly",
    claimingPrice: 16000,
    damBlackType: true,
    saleToTag: 3,
    salePrice: 48000,
    hasStakesSibling: true,
    notableSiblings: [{
      name: "Art Star",
      relation: "half-sibling",
      stakesWinner: true,
      gradedStakes: true,
      stakesNote: "1st Test G1",
      earningsUsd: 4200000,
      salePriceUsd: null,
      saleLabel: null,
      summary: "Half-sibling to Art Star (G1W, $4.2M)",
    }],
    stakesSiblingSummary: "Half-sibling to Art Star (G1W, $4.2M)",
  }));
  assert.ok(auctionHorse.auctionUpsideScore >= 50);
  assert.ok(auctionHorse.auctionUpsideScore >= auctionHorse.raceUpsideScore + 8);
  assert.equal(auctionHorse.upsideStrategy, "auction");
  assert.equal(auctionHorse.upsideStrategyLabel, "Auction Flip");
  assert.match(auctionHorse.upsideSummary, /Auction\/broodmare flip angle/);
  assert.match(auctionHorse.upsideSummary, /half-sibling to Art Star/i);

  const dualHorse = upside.computeUpsideFacts(pickEntry({
    horseName: "Dual Filly",
    sex: "filly",
    claimingPrice: 16000,
    earningsUsd: 88000,
    earningsToTag: 5.5,
    record: "12 sts: 4-3-2",
    classDrop: true,
    ownBlackType: true,
    ownBlackTypeText: "At 3: 1st Test S. [G3]",
    damBlackType: true,
    saleToTag: 2.5,
    salePrice: 40000,
    hasStakesSibling: true,
    notableSiblings: [{
      name: "Art Star",
      relation: "half-sibling",
      stakesWinner: true,
      gradedStakes: true,
      stakesNote: "1st Test G1",
      earningsUsd: 4200000,
      salePriceUsd: null,
      saleLabel: null,
      summary: "Half-sibling to Art Star (G1W, $4.2M)",
    }],
    stakesSiblingSummary: "Half-sibling to Art Star (G1W, $4.2M)",
  }));
  assert.ok(dualHorse.raceUpsideScore >= 55);
  assert.ok(dualHorse.auctionUpsideScore >= 55);
  assert.equal(dualHorse.upsideStrategy, "dual");
  assert.equal(dualHorse.upsideStrategyLabel, "Dual Upside (Race + Flip)");
  assert.match(dualHorse.upsideSummary, /Dual upside/);

  const sparse = upside.computeUpsideFacts(pickEntry({
    horseName: "Thin Card",
    sex: "gelding",
    claimingPrice: 8000,
    purse: 9000,
    raceConditions: "$8,000 Claiming",
  }));
  assert.equal(sparse.upsideStrategy, "watch");
  assert.equal(sparse.upsideStrategyLabel, "Value Watch");
  assert.ok(sparse.raceUpsideScore < 50);
  assert.ok(sparse.auctionUpsideScore < 50);
  assert.match(sparse.upsideSummary, /Value watch/);
});

test("board filter stakes_sibling keeps only claiming horses with a verified notable sibling", async () => {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, conditions, claiming, country, status, start_time, timezone)
     values ('gallops', $1, 'parx', 4, 'Parx Racing', 'Claimer', 'Claiming $16,000', '$16,000 Claiming', '$16,000', 'us', 'open', $2, 'America/New_York')`,
    [soon, soon + "T20:00:00Z"],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched) values
     ('gallops', $1, 'parx', 4, 'gallops|claim kid', 'Claim Kid', 'filly', 4, 'Sire One', 'Shared Dam', false),
     ('gallops', $1, 'parx', 4, 'gallops|plain kid', 'Plain Kid', 'gelding', 5, 'Sire Two', 'Other Dam', false),
     ('gallops', $1, 'parx', 4, 'gallops|blank dam', 'Blank Dam', 'colt', 3, 'Sire Three', null, false)`,
    [soon],
  );
  await db.query(
    `insert into racing_horses (name, sex, sire, dam, foaled_year) values
     ('Claim Kid', 'filly', 'Sire One', 'Shared Dam', 2022),
     ('Art Star', 'horse', 'Sire Two', 'Shared Dam', 2018),
     ('Plain Kid', 'gelding', 'Sire Two', 'Other Dam', 2021)`,
  );
  await db.query(
    `insert into claim_game_horse_black_type (horse_key, horse_name, own_stakes_winner, own_stakes_placed, own_black_type_text, source)
     values ('art star', 'Art Star', true, true, '1st Pegasus World Cup G1', 'test')`,
  );
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, career_prize, details)
     values ('gallops|art star', 'gallops', 'Art Star', 'horse', 'Sire Two', 'Shared Dam', '$4,200,000', '{"family":{"siblings":[]}}'::jsonb)`,
  );

  game.setClaimGameNow(new Date(today + "T16:00:00Z"));
  game.clearClaimBoardCache();
  siblings.forgetStakesSiblingCache();

  const board = await call("/api/claim-game/board?limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const claimKid = boardEntry(board.data, "Claim Kid");
  const plainKid = boardEntry(board.data, "Plain Kid");
  const blankDam = boardEntry(board.data, "Blank Dam");
  assert.ok(claimKid, "Claim Kid should be on the board");
  assert.equal(claimKid.hasStakesSibling, true);
  assert.equal(claimKid.notableSiblings[0].name, "Art Star");
  assert.equal(claimKid.notableSiblings.some((row) => row.name === "Claim Kid"), false);
  assert.match(claimKid.stakesSiblingSummary, /Art Star/);
  assert.equal(typeof claimKid.raceUpsideScore, "number");
  assert.equal(typeof claimKid.auctionUpsideScore, "number");
  assert.ok(["race", "auction", "dual", "watch"].includes(claimKid.upsideStrategy));
  assert.equal(plainKid.hasStakesSibling, false);
  assert.equal(blankDam.hasStakesSibling, false);

  const filtered = await call("/api/claim-game/board?signal=stakes_sibling&limit=50");
  assert.equal(filtered.status, 200, JSON.stringify(filtered.data));
  assert.deepEqual(boardNames(filtered.data), ["Claim Kid"]);
  const legacy = await call("/api/claim-game/board?signals=stakesSibling&limit=50");
  assert.equal(boardNames(legacy.data).includes("Claim Kid"), true);
  assert.equal(boardNames(legacy.data).includes("Plain Kid"), false);

  const weekly = await call("/api/claim-game/picks?limit=20");
  assert.equal(weekly.status, 200, JSON.stringify(weekly.data));
  const pick = [...(weekly.data.picks || []), ...(weekly.data.nearMisses || [])].find((row) => row.horseName === "Claim Kid");
  assert.ok(pick, JSON.stringify(weekly.data));
  assert.equal(pick.hasStakesSibling, true);
  assert.equal(pick.notableSiblings[0].name, "Art Star");
  assert.equal(typeof pick.raceUpsideScore, "number");
  assert.ok(pick.upsideSummary);
  assert.equal(pick.siblingsAvailable, true);
  assert.match(pick.siblingsNote, /notable sibling/);
  const family = (pick.scoreBreakdown.factors || []).find((factor) => factor.key === "female_family");
  assert.ok(family);
  assert.match(String(family.note || family.displayValue || ""), /notable sibling/);
});
