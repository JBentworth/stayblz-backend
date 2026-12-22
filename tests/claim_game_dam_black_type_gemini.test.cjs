const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.GEMINI_API_KEY = "test-gemini-key";
process.env.GEMINI_MODEL = "gemini-3.8-flash";

const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const gemini = require("../dist/lib/claimGameDamGemini");
const fill = require("../dist/lib/claimGameDamBlackTypeFill");
const pedigree = require("../dist/lib/claimPedigreeEnrich");
const enrich = require("../dist/lib/entriesEnrich");

let database, db, today, soon, later;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 1);
  later = game.addDays(today, 8);
});

after(async () => {
  gemini.setDamGeminiFetch(null);
  if (database) await database.close();
});

async function entry(date, race, horse, dam, claiming = true) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, 'gulfstream', $2, 'Gulfstream Park', $3, $4, 'us', 'open')`,
    [date, race, claiming ? "Claiming $10,000" : "Allowance", claiming ? "$10,000" : null],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, sire, dam, scratched)
     values ('gallops', $1, 'gulfstream', $2, $3, $4, 'filly', 'Fill Sire', $5, false)`,
    [date, race, "gallops|" + horse.toLowerCase(), horse, dam],
  );
}

function geminiBody(payload, queries = ["mare stakes record"]) {
  return {
    candidates: [
      {
        content: { parts: [{ text: JSON.stringify(payload) }] },
        groundingMetadata: {
          webSearchQueries: queries,
          groundingChunks: [{ web: { uri: "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1", title: "Equibase" } }],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 220, thoughtsTokenCount: 80 },
  };
}

test("one dam per call is the reserved cost, and $5 / $25 budgets cover whole dams", () => {
  const each = gemini.reservedLookupUsd();
  assert.equal(each > 0.04 && each < 0.06, true);
  assert.equal(gemini.damsCoveredByBudget(5) >= 80, true);
  assert.equal(gemini.damsCoveredByBudget(25) >= 400, true);
  const billed = gemini.estimateLookupUsd({ inputTokens: 900, outputTokens: 300, groundingQueries: 2 });
  assert.equal(billed > 0.02 && billed < 0.04, true);
});

test("the cataloguing classifier accepts a cited Grade 2 win and rejects a novice stakes", () => {
  const accepted = gemini.verifyDamLookup(gemini.parseDamGeminiJson(JSON.stringify({
    name: "Cited Mare",
    status: "black_type",
    races: [{
      raceName: "Test Stakes",
      grade: "Grade 2",
      finish: 1,
      country: "USA",
      track: "Santa Anita",
      sourceUrl: "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=9",
      snippet: "Cited Mare won the Test Stakes Grade 2",
    }],
    sourceUrls: ["https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=9"],
    snippet: "Cited Mare won the Test Stakes",
  }), "Cited Mare"), ["https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=9"]);
  assert.equal(accepted.status, "true");
  assert.equal(accepted.winner, true);
  assert.match(String(accepted.text), /Test Stakes/);

  const rejected = gemini.verifyDamLookup(gemini.parseDamGeminiJson(JSON.stringify({
    name: "Novice Mare",
    status: "black_type",
    races: [{
      raceName: "Midnite Novice Stakes",
      grade: "Class 3",
      finish: 1,
      country: "GB",
      track: "Wolverhampton (AW)",
      sourceUrl: "https://www.racingpost.com/profile/horse/1",
      snippet: "Novice Mare won the Midnite Novice Stakes",
    }],
    sourceUrls: ["https://www.racingpost.com/profile/horse/1"],
  }), "Novice Mare"), []);
  assert.equal(rejected.status, "unknown");
  assert.equal(rejected.winner, null);
});

test("a sourced no-black-type answer is stored false, and an unsourced claim stays unknown", () => {
  const none = gemini.verifyDamLookup(gemini.parseDamGeminiJson(JSON.stringify({
    name: "Plain Mare",
    status: "no_black_type",
    races: [],
    sourceUrls: ["https://www.pedigreequery.com/plain+mare"],
    snippet: "Plain Mare 12 sts, no stakes wins or places",
  }), "Plain Mare"), ["https://www.pedigreequery.com/plain+mare"]);
  assert.equal(none.status, "false");
  assert.equal(none.winner, false);
  assert.equal(none.placed, false);

  const vague = gemini.verifyDamLookup(gemini.parseDamGeminiJson(JSON.stringify({
    name: "Vague Mare",
    status: "black_type",
    races: [],
    sourceUrls: [],
  }), "Vague Mare"), []);
  assert.equal(vague.status, "unknown");
});

test("Gemini fills an unknown dam once, persists the row, and a later run skips her", async () => {
  await entry(soon, 1, "Gemini Filly", "Gemini Mare");
  await entry(soon, 2, "Gemini Sister", "Gemini Mare");
  const calls = [];
  gemini.setDamGeminiFetch(async (url, init) => {
    const target = new URL(String(url));
    calls.push({ href: target.href, headers: init.headers, body: JSON.parse(init.body) });
    assert.equal(target.hostname, "generativelanguage.googleapis.com");
    assert.equal(target.search, "");
    assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
    assert.deepEqual(JSON.parse(init.body).tools, [{ google_search: {} }]);
    assert.match(JSON.parse(init.body).contents[0].parts[0].text, /Gemini Mare/);
    assert.match(JSON.parse(init.body).contents[0].parts[0].text, /Do not invent/);
    return new Response(JSON.stringify(geminiBody({
      name: "Gemini Mare",
      status: "black_type",
      races: [{
        raceName: "Test Stakes",
        grade: "Grade 2",
        finish: 2,
        country: "USA",
        track: "Santa Anita",
        sourceUrl: "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=22",
        snippet: "Gemini Mare finished 2nd in the Test Stakes Grade 2",
      }],
      sourceUrls: ["https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=22"],
      snippet: "Gemini Mare 2nd Test Stakes",
    })), { status: 200, headers: { "content-type": "application/json" } });
  });
  pedigree.clearClaimPedigreeCache();
  const first = await fill.fillClaimGameDamBlackType({ maxLookups: 10, dryRun: false });
  assert.equal(first.lookedUp, 1);
  assert.equal(first.savedTrue, 1);
  assert.equal(calls.length, 1);
  const cached = (await db.query(
    "select own_black_type, own_checked, own_stakes_placed, own_black_type_text, source, source_urls, checked_at from claim_game_pedigree_cache where name_key = 'gemini mare'",
  )).rows[0];
  assert.equal(cached.own_black_type, true);
  assert.equal(cached.own_checked, true);
  assert.equal(cached.own_stakes_placed, true);
  assert.match(String(cached.own_black_type_text), /Test Stakes/);
  assert.equal(cached.source, "gemini");
  assert.match(String(cached.source_urls), /equibase\.com/);
  assert.ok(cached.checked_at);
  const filly = (await db.query("select dam_stakes_placed, dam_black_type_text from claim_game_horse_black_type where horse_key = 'gemini filly'")).rows[0];
  const sister = (await db.query("select dam_stakes_placed, dam_black_type_text from claim_game_horse_black_type where horse_key = 'gemini sister'")).rows[0];
  assert.equal(filly.dam_stakes_placed, true);
  assert.equal(sister.dam_stakes_placed, true);
  pedigree.clearClaimPedigreeCache();
  const second = await fill.fillClaimGameDamBlackType({ maxLookups: 10, dryRun: false });
  assert.equal(second.lookedUp, 0);
  assert.equal(calls.length, 1);
  gemini.setDamGeminiFetch(null);
});

test("a timeout stays unchecked and can be retried, and a dry run spends nothing", async () => {
  await entry(later, 3, "Retry Filly", "Retry Mare");
  let calls = 0;
  gemini.setDamGeminiFetch(async () => {
    calls += 1;
    const error = new Error("aborted");
    error.name = "AbortError";
    throw error;
  });
  pedigree.clearClaimPedigreeCache();
  const timed = await fill.fillClaimGameDamBlackType({ maxLookups: 5, dryRun: false });
  assert.equal(timed.transient >= 1, true);
  const cached = (await db.query("select own_checked from claim_game_pedigree_cache where name_key = 'retry mare'")).rows[0];
  assert.equal(cached, undefined);
  const dry = await fill.fillClaimGameDamBlackType({ maxLookups: 5, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.lookedUp, 0);
  assert.equal(dry.planned.includes("Retry Mare"), true);
  assert.equal(calls, 1);
  gemini.setDamGeminiFetch(null);
});

test("soonest North American claiming dams with shared runners are planned first", async () => {
  await entry(later, 4, "Later Filly", "Later Mare");
  await entry(soon, 5, "Soon Filly", "Soon Mare");
  await entry(soon, 6, "Soon Sister", "Soon Mare");
  const dry = await fill.fillClaimGameDamBlackType({ maxLookups: 2, dryRun: true });
  assert.equal(dry.planned[0], "Soon Mare");
  assert.equal(dry.planned.includes("Later Mare"), true);
});

test("stored race history skips a Gemini lookup, including a country suffix", async () => {
  const horse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|history mare (la)', 'gallops', 'History Mare (LA)', '2024-08-01') returning id",
  )).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2024-08-01', 'gallops', 'delta', 'Delta Downs', 'us', 8, 'Rosewater Stakes', 'Stakes', '1400m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 2)", [race.id, horse.id]);
  await entry(soon, 7, "History Foal", "History Mare");
  let calls = 0;
  gemini.setDamGeminiFetch(async () => {
    calls += 1;
    return new Response("no", { status: 500 });
  });
  const found = await enrich.storedRaceBlackType(["History Mare"]);
  assert.match(String(enrich.raceBlackTypeFor(found, "History Mare")?.text), /Rosewater Stakes/);
  const result = await fill.fillClaimGameDamBlackType({ maxLookups: 5, dryRun: true });
  assert.equal(result.planned.includes("History Mare"), false);
  assert.equal(calls, 0);
  gemini.setDamGeminiFetch(null);
});

test("the Gemini dam workflow is manual, with lookup and dry-run inputs", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/claim-game-dam-black-type-gemini.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.match(text, /max_lookups:/);
  assert.match(text, /default: "50"/);
  assert.match(text, /dry_run:/);
  assert.match(text, /default: "false"/);
  assert.doesNotMatch(text, /\n\s+schedule:/);
  assert.doesNotMatch(text, /\n\s+push:/);
  assert.match(text, /scripts\/fill-claim-game-dam-black-type\.cjs/);
  assert.match(text, /202612290005_claim_game_dam_lookup\.sql/);
  assert.doesNotMatch(text, /\bpm2\b/);
});
