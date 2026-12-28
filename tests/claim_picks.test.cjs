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

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const jay = "c3333333-3333-4333-8333-333333333333";
const DAM = "Miz Ida won the G3 Valley View S. and G3 Mint Julep H., earning $484,998, and this stored dam line is longer than the board clip so the weekly pick has to keep every word of the stakes record.";

let database, db, server, origin, member, blocked, admin, today;

function entry(fields) {
  return {
    horseKey: fields.horseKey || fields.horseName,
    horseName: fields.horseName,
    sire: fields.sire || "Sire",
    dam: fields.dam || "Dam",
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
    reEntered: fields.reEntered === true,
    reEnteredNote: fields.reEntered ? "Seen in an earlier archived entry." : null,
    notChecked: ["sales", "vet"],
    watchlistItem: null,
    claimingLabel: "CLAIM FOR $20,000",
    summaryNotes: null,
    crossNotes: null,
    scoutAgentName: null,
    scoutBriefId: null,
    reportId: null,
    reviewStatus: null,
    equibaseUrl: fields.equibaseUrl || null,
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
    riskNotes: fields.riskNotes || "Vet not checked",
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
      breedingFutureCategory: fields.sex === "gelding" ? "gelding" : "breeding_future",
      sex: fields.sex || "filly",
      sexLine: fields.sex === "gelding" ? "GELDING — NO BREEDING FUTURE" : "FILLY — breeding-future prospect",
      isGelding: fields.sex === "gelding",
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
      firstDam: { damBlackTypeConfirmed: fields.damBlackType === true, damBlackTypeText: fields.damBlackType ? DAM : null },
      record: "11 sts: 3-5-3",
      earningsUsd: fields.earningsToTag ? 100000 : null,
      earningsToTag: fields.earningsToTag ?? null,
      salesHistory: { salesPq: fields.saleToTag ? "KEESEP'24 $90K" : null, catalogSales: null, maxSalePriceUsd: fields.saleToTag ? 90000 : null },
      saleToTag: fields.saleToTag ?? null,
      whyValue: fields.whyValue || null,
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

test("pick score uses the stored multiples, black type, and honest cautions", () => {
  const today = "2026-12-19";
  const strong = picks.scoreClaimPick(entry({
    horseName: "Value Filly",
    raceDate: today,
    earningsToTag: 6,
    saleToTag: 5,
    ownBlackType: true,
    damBlackType: true,
    standout: true,
    raceConditions: "Allowance",
  }));
  assert.equal(strong.score, 30 + 15 + 25 + 15 + 5 + 10 + 10);
  assert.equal(strong.signal, true);
  const cautioned = picks.scoreClaimPick(entry({
    horseName: "Caution Filly",
    raceDate: today,
    earningsToTag: 3,
    layoff: true,
    alsoEligible: true,
    optional: true,
  }));
  assert.equal(cautioned.score, 15 + 5 + 10 - 5 - 3 - 3);
  const blank = picks.scoreClaimPick(entry({ horseName: "No Signal", raceDate: today, purse: 10000, raceConditions: "$20,000 Claiming" }));
  assert.equal(blank.signal, false);
});

test("weekly picks keep the seven-day window, fall back to 14 days, and never pad", () => {
  const today = "2026-12-19";
  const week = picks.selectClaimPicks([
    entry({ horseName: "This Week", raceDate: today, earningsToTag: 4, ownBlackType: true }),
    entry({ horseName: "Next Week", raceDate: game.addDays(today, 8), earningsToTag: 5, ownBlackType: true }),
    entry({ horseName: "Scratched", raceDate: today, earningsToTag: 6, scratched: true }),
    entry({ horseName: "Yesterday", raceDate: game.addDays(today, -1), earningsToTag: 6 }),
    entry({ horseName: "No Signal", raceDate: today, purse: 10000, raceConditions: "$20,000 Claiming" }),
  ], [], today, 1);
  assert.equal(week.weekEnd, game.addDays(today, 6));
  assert.deepEqual(week.picks.map((pick) => pick.horseName), ["This Week"]);
  assert.equal(week.picks[0].whyPills.length >= 1, true);
  assert.match(week.picks[0].whySummary, /This Week/);
  assert.match(week.picks[0].whySummary, /\$20,000 tag/);
  assert.equal(week.picks[0].claimingLabel.includes("$20,000"), true);
  assert.equal(week.picks[0].firstDamText, null);
  assert.deepEqual(week.picks[0].notChecked, ["sales", "vet"]);
  assert.equal(week.nearMisses.length, 0);
  assert.equal(week.exactMatchCount, week.picks.length);

  const fallback = picks.selectClaimPicks([
    entry({ horseName: "Only Later", raceDate: game.addDays(today, 9), earningsToTag: 4, damBlackType: true }),
  ], [], today, 20);
  assert.equal(fallback.weekEnd, game.addDays(today, 13));
  assert.equal(fallback.picks[0].horseName, "Only Later");
  assert.match(fallback.picks[0].whySummary, /Only Later/);
  assert.match(fallback.picks[0].whySummary, /black-type record/);
});

test("picks keep dam stakes text, drop impossible own lines, and name the claiming dollars", () => {
  const gelding = entry({
    horseName: "Laughing Boy",
    raceDate: "2026-12-19",
    sex: "gelding",
    earningsToTag: 2.4,
    damBlackType: true,
    claimingPrice: 16000,
  });
  gelding.age = 6;
  gelding.value.age = 6;
  gelding.claimingLabel = "CLAIMING";
  gelding.value.ownBlackType = { confirmed: true, text: "At 4: 1st Distaff S. for fillies and mares", source: null };
  gelding.value.firstDam.damBlackTypeText = "At 3: 1st Honeybee S";
  const built = picks.buildClaimPick(gelding, [], 1);
  assert.equal(built.ownBlackTypeText, null);
  assert.doesNotMatch(built.firstDamText, /^Dam's record/);
  assert.match(built.firstDamText, /Honeybee S/);
  assert.equal(built.claimingPrice, 16000);
  assert.match(built.claimingLabel, /\$16,000/);
  assert.match(built.whySummary, /Laughing Boy/);
  assert.match(built.whySummary, /\$16,000/);
  assert.doesNotMatch(built.whySummary, /worth a look in this week's/);

  const young = entry({ horseName: "Be Kozy", raceDate: "2026-12-20", earningsToTag: 3, ownBlackType: true });
  young.age = 4;
  young.value.age = 4;
  young.value.ownBlackType.text = "At 6: 2nd Stakes Race\nAt 3: 3rd Mike Lee S";
  const youngPick = picks.buildClaimPick(young, [], 1);
  assert.equal(youngPick.ownBlackTypeText, "At 3: 3rd Mike Lee S");

  const stale = entry({ horseName: "Iron in the Fire", raceDate: "2026-12-20", earningsToTag: 2, ownBlackType: true });
  stale.age = 5;
  stale.value.age = 5;
  stale.value.ownBlackType.text = "Won debut race 23Jan10 at GP, updated 15Feb10";
  const stalePick = picks.buildClaimPick(stale, [], 1);
  assert.equal(stalePick.ownBlackTypeText, null);
  assert.doesNotMatch(stalePick.scoutBrief || "", /15Feb10/);
});

test("a race contributes at most two picks, ranked by score, when the pool is large", () => {
  const today = "2026-12-19";
  const board = [
    entry({ horseName: "Third", raceDate: today, raceNumber: 4, earningsToTag: 2 }),
    entry({ horseName: "First", raceDate: today, raceNumber: 4, earningsToTag: 6, ownBlackType: true }),
    entry({ horseName: "Second", raceDate: today, raceNumber: 4, earningsToTag: 4, damBlackType: true }),
  ];
  for (let i = 0; i < 18; i++) {
    board.push(entry({
      horseName: `Filler ${i}`,
      raceDate: today,
      raceNumber: 10 + i,
      earningsToTag: 1.2,
    }));
  }
  const selected = picks.selectClaimPicks(board, [], today, 20);
  assert.deepEqual(selected.picks.filter((pick) => pick.raceNumber === 4).map((pick) => pick.horseName), ["First", "Second"]);
  assert.equal(selected.picks.some((pick) => pick.horseName === "Third"), false);
  assert.equal(selected.picks[0].rank, 1);
  assert.equal(selected.picks[0].programNumber, "4");
  assert.equal(selected.picks[0].claimBoxCutoffNote, "Drop claim ~15 min before post");
  assert.equal(selected.picks[0].distanceSurface, "6F, Dirt");
});

test("a small pool relaxes the two-per-race cap and still includes claiming horses without a value signal", () => {
  const today = "2026-12-19";
  const selected = picks.selectClaimPicks([
    entry({ horseName: "Third", raceDate: today, raceNumber: 4, earningsToTag: 2 }),
    entry({ horseName: "First", raceDate: today, raceNumber: 4, earningsToTag: 6, ownBlackType: true }),
    entry({ horseName: "Second", raceDate: today, raceNumber: 4, earningsToTag: 4, damBlackType: true }),
    entry({ horseName: "No Signal", raceDate: today, raceNumber: 5, purse: 10000, raceConditions: "$20,000 Claiming" }),
  ], [], today, 20);
  assert.deepEqual(selected.picks.filter((pick) => pick.raceNumber === 4).map((pick) => pick.horseName), ["First", "Second", "Third"]);
  assert.equal(selected.picks.some((pick) => pick.horseName === "No Signal"), true);
  assert.equal(selected.picks.findIndex((pick) => pick.horseName === "First") < selected.picks.findIndex((pick) => pick.horseName === "No Signal"), true);
});

test("a $0 or missing sale is omitted, and why-claim sentences start with a capital letter", () => {
  const zero = entry({ horseName: "Zero Sale", raceDate: "2026-12-19", earningsToTag: 3, saleToTag: 2, damBlackType: true });
  zero.value.salesHistory.maxSalePriceUsd = 0;
  zero.value.salesHistory.salesPq = null;
  zero.value.earningsUsd = 60000;
  const zeroPick = picks.buildClaimPick(zero, [], 1);
  assert.equal(zeroPick.whyPills.some((pill) => /^Sold /.test(pill)), false);
  assert.doesNotMatch(zeroPick.whySummary, /\$0/);
  assert.doesNotMatch(zeroPick.whySummary, /past auction sale/i);

  const missing = entry({ horseName: "No Sale", raceDate: "2026-12-19", earningsToTag: 3, saleToTag: 2 });
  missing.value.salesHistory.maxSalePriceUsd = null;
  missing.value.salesHistory.salesPq = null;
  const missingPick = picks.buildClaimPick(missing, [], 1);
  assert.equal(missingPick.whyPills.some((pill) => /^Sold /.test(pill)), false);
  assert.doesNotMatch(missingPick.whySummary, /past auction sale/i);

  const paid = entry({ horseName: "Paid Sale", raceDate: "2026-12-19", earningsToTag: 3, saleToTag: 2, damBlackType: true, ownBlackType: true });
  paid.value.earningsUsd = 90000;
  const paidPick = picks.buildClaimPick(paid, [], 1);
  assert.equal(paidPick.whyPills.some((pill) => /Sold \$90k/.test(pill)), true);
  assert.match(paidPick.whySummary, /A past auction sale was \$90,000/);
  const sentences = paidPick.whySummary.split(/(?<=\.)\s+/).filter(Boolean);
  assert.equal(sentences.length >= 3, true);
  assert.equal(sentences.every((sentence) => /^[A-Z0-9$]/.test(sentence)), true);
  assert.doesNotMatch(paidPick.whySummary, /\. [a-z]/);
});

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  for (const [id, email, first, last] of [
    [ann, "ann@example.test", "Ann", "Archer"],
    [ben, "ben@example.test", "Ben", "Bishop"],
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
  blocked = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const session of [member, blocked, admin]) auth.destroySession(session);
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

test("picks use the same unlock gate as the board and keep the full stored scout text", async () => {
  const unpaid = await call("/api/claim-game/picks", { who: blocked });
  assert.equal(unpaid.status, 200, JSON.stringify(unpaid.data));
  const opened = await call("/api/claim-game/picks");
  assert.equal(opened.status, 200, JSON.stringify(opened.data));
  const accepted = await call("/api/claim-game/consent", { method: "POST", body: { accepted: true } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));

  const raceDate = game.addDays(today, 2);
  const imported = await call("/api/claim-game/value-reports", {
    method: "POST",
    who: admin,
    body: {
      meta: { title: "Weekly picks test", generated: "2026-12-18 09:15 AM MT", counts: { claiming_races: 1 } },
      counts: { total_entries: 2, unique_horses_cached: 2 },
      standouts_by_tier: { "$50k+": [{ horse: "Scout Filly", date: raceDate, race: 2, track: "Delta Downs", claiming_price: 55000 }] },
      inventory: {
        "$50k+": [
          {
            horse: "Scout Filly",
            why_value: "own black type; black-type first dam; career earnings $246,446 (4.9x $50,000 tag).",
            age_2026: 3,
            equibase_status: "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1",
            entry: {
              track: "Delta Downs",
              track_slug: "delta-downs",
              date: raceDate,
              race: 2,
              program: "2",
              post_mt: "1:40 PM MT",
              post_track_local: "3:40 PM track local",
              distance_surface: "6F, Dirt",
              race_conditions: "$55,000 Allowance Optional Claiming",
              claiming_price: 55000,
              tier: "$50k+",
              purse: "$87,000",
              optional_claiming: true,
              also_eligible: false,
              scratched_on_entries: false,
              trainer: "Test Trainer",
              jockey: "Test Jockey",
              flags: ["OPTIONAL CLAIMING"],
            },
            sex: { value: "filly", sex_line: "FILLY — breeding-future prospect", breeding_future_category: "breeding_future", is_gelding: false },
            pedigree: { sire: "Army Mule", dam: "Miz Ida", dam_sire: "Desert Party", pedigree_line: "Army Mule x Miz Ida, by Desert Party" },
            stayblz: { profile_url: "https://stayblz-app.com/h/scout-filly", source: "https://api.stayblz-app.com/api/public/racing-horses/share?code=gallops&name=Scout%20Filly" },
            value_evidence: {
              own_black_type: { confirmed: true, text: "At 3: 3rd Mike Lee S", source: "https://www.pedigreequery.com/scout" },
              first_dam: { dam_name: "Miz Ida", dam_black_type_confirmed: true, dam_black_type_text: DAM, checked: true, sources: [] },
              record_and_earnings: { record: "11 sts: 3-5-3", earnings_usd: 246446 },
              sales_history: { sales_pq: "KEESEP'24 hip 12 $90,000", catalog_sales: null, max_sale_price_usd: 90000, sources: [] },
            },
            layoff: { checked: false },
            vets_list: { checked: false, on_list: null, status_note: "Not checked", sources: [] },
          },
          {
            horse: "Plain Horse",
            why_value: "No stored value signal.",
            age_2026: 5,
            entry: {
              track: "Delta Downs",
              date: raceDate,
              race: 5,
              claiming_price: 8000,
              tier: "Under $10k",
              purse: "$9,000",
              race_conditions: "$8,000 Claiming",
              scratched_on_entries: false,
            },
            sex: { value: "gelding", breeding_future_category: "gelding", is_gelding: true },
            pedigree: { sire: "Plain Sire", dam: "Plain Dam", dam_sire: "Plain Damsire" },
            value_evidence: {
              own_black_type: { confirmed: false, text: null },
              first_dam: { dam_name: "Plain Dam", dam_black_type_confirmed: false, dam_black_type_text: null, checked: true },
              record_and_earnings: { record: "4 sts: 0-0-0", earnings_usd: 0 },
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
  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const listed = await call("/api/claim-game/picks?limit=20");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.weekStart, today);
  assert.equal(listed.data.count, 2);
  assert.equal(listed.data.updatedAt, listed.data.generatedAt);
  assert.equal(listed.data.exactMatchCount, 2);
  assert.deepEqual(listed.data.nearMisses, []);
  assert.equal(listed.data.picks[0].horseName, "Scout Filly");
  assert.equal(listed.data.picks[0].photo, null);
  assert.doesNotMatch(listed.data.picks[0].firstDamText, /^Dam's record/);
  assert.match(listed.data.picks[0].firstDamText, /Miz Ida won the G3 Valley View/);
  assert.equal(listed.data.picks[0].firstDamText.length > 180, true);
  assert.match(listed.data.picks[0].scoutBrief, /Miz Ida won the G3 Valley View/);
  assert.match(listed.data.picks[0].claimingLabel, /\$55,000/);
  assert.match(listed.data.picks[0].whySummary, /Scout Filly/);
  assert.match(listed.data.picks[0].whySummary, /\$246,446/);
  assert.equal(listed.data.picks[0].valueEntryId, listed.data.picks[0].id);
  assert.equal(listed.data.picks[0].record, "11 sts: 3-5-3");
  assert.equal(listed.data.picks[0].ownBlackTypeText, "At 3: 3rd Mike Lee S");
  assert.match(listed.data.picks[0].salesHistoryText, /KEESEP'24 hip 12/);
  assert.equal(listed.data.picks[0].equibaseUrl, "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1");
  assert.equal(listed.data.picks[0].notChecked.includes("vet"), true);
  assert.equal(listed.data.picks[0].whyPills.length >= 2, true);
  assert.match(listed.data.picks[0].whySummary, /Scout Filly/);
  assert.equal(listed.data.picks.some((pick) => pick.horseName === "Plain Horse"), true);
  assert.equal(listed.data.picks.findIndex((pick) => pick.horseName === "Scout Filly") < listed.data.picks.findIndex((pick) => pick.horseName === "Plain Horse"), true);
  const tooBig = await call("/api/claim-game/picks?limit=0");
  assert.equal(tooBig.status, 400);

  const pick = listed.data.picks[0];
  const watched = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: {
      entryId: pick.id,
      horseName: pick.horseName,
      raceDate: pick.raceDate,
      track: pick.trackName,
      raceNumber: pick.raceNumber,
      claimingPrice: pick.claimingPrice,
      postTimeAlert: true,
    },
  });
  assert.equal(watched.status, 201, JSON.stringify(watched.data));
  assert.equal(watched.data.item.postTimeAlert, true);
  assert.equal(watched.data.item.entryId, pick.id);
  const listedWatch = await call("/api/claim-game/watchlist");
  assert.equal(listedWatch.data.items[0].postTimeAlert, true);
  assert.equal(listedWatch.data.items[0].entryId, pick.id);

  const alertOff = await call("/api/claim-game/watchlist/" + watched.data.item.id, {
    method: "PATCH",
    body: { alertBeforePost: false },
  });
  assert.equal(alertOff.status, 200, JSON.stringify(alertOff.data));
  assert.equal(alertOff.data.item.postTimeAlert, false);
  assert.equal(alertOff.data.alertBeforePost, false);
  const alertOn = await call("/api/claim-game/watchlist/" + watched.data.item.id, {
    method: "PATCH",
    body: { alertBeforePost: true },
  });
  assert.equal(alertOn.status, 200, JSON.stringify(alertOn.data));
  assert.equal(alertOn.data.item.postTimeAlert, true);

  const targeting = await call("/api/claim-game/scout-briefs/" + watched.data.item.id, {
    method: "PATCH",
    body: { status: "targeting" },
  });
  assert.equal(targeting.status, 200, JSON.stringify(targeting.data));
  assert.equal(targeting.data.brief.status, "shortlisted");
  const passed = await call("/api/claim-game/scout-briefs/" + pick.id, {
    method: "PATCH",
    body: { status: "passed" },
  });
  assert.equal(passed.status, 200, JSON.stringify(passed.data));
  assert.equal(passed.data.brief.status, "dismissed");
  const watching = await call("/api/claim-game/scout-briefs/" + pick.horseKey, {
    method: "PATCH",
    body: { status: "watching" },
  });
  assert.equal(watching.status, 200, JSON.stringify(watching.data));
  assert.equal(watching.data.brief.status, "watching");

  const unwatch = await call("/api/claim-game/watchlist/" + watched.data.item.id, {
    method: "PATCH",
    body: { postTimeAlert: false, alertDayOf: false, alertMinutesBefore: 10 },
  });
  assert.equal(unwatch.status, 200, JSON.stringify(unwatch.data));
  assert.equal(unwatch.data.deleted, true);
  assert.equal(unwatch.data.watching, false);
  const afterUnwatch = await call("/api/claim-game/watchlist");
  assert.deepEqual(afterUnwatch.data.items, []);

  const again = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: {
      entryId: pick.id,
      horseName: pick.horseName,
      raceDate: pick.raceDate,
      track: pick.trackName,
      claimingPrice: pick.claimingPrice,
      postTimeAlert: true,
    },
  });
  assert.equal(again.status, 201, JSON.stringify(again.data));
  const removed = await call("/api/claim-game/watchlist/" + pick.id, { method: "DELETE" });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(removed.data.deleted, true);
  assert.deepEqual((await call("/api/claim-game/watchlist")).data.items, []);
});
