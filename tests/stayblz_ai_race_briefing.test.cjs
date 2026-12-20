const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { scorePendingBriefings } = require("../dist/lib/stayblzAiOutcomes");
const { BRIEFING_MODEL_TIMEOUT_MS } = require("../dist/lib/stayblzAiRaceBriefing");

const jay = "c3333333-3333-4333-8333-333333333333";
const DISCLOSURE =
  "For entertainment and informational purposes only — not financial, legal, or wagering advice. Verify official track odds, scratches, and program changes before wagering.";

describe("Stayblz AI race briefing", { concurrency: 1 }, () => {
  let database, db, server, origin, admin, raceId, horseId;
  const originalFetch = global.fetch;
  const calls = [];
  let scripted = { json: {} };

  before(async () => {
    process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    global.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
      calls.push({ url: target, body: JSON.parse(init.body) });
      if (target.endsWith("/responses")) {
        return new Response(JSON.stringify({ output_text: "Public note from a non-Equibase page." }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(scripted.json) } }],
          usage: { prompt_tokens: 8, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    database = await installDatabase(supabase);
    db = database.db;
    await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay@example.test"]);
    await db.query("update accounts set email=$2, first_name='Jay', last_name='Admin', platform_role='admin' where id=$1", [jay, "jay@example.test"]);
    const track = (await db.query("insert into racing_tracks (code, name, country, breed) values ('LRC', 'Los Alamitos', 'US', 'quarter_horse') returning id")).rows[0].id;
    const day = (await db.query(
      "insert into racing_days (track_id, race_date, status, published_at) values ($1, '2026-12-20', 'published', now()) returning id",
      [track],
    )).rows[0].id;
    raceId = (await db.query(
      "insert into racing_races (day_id, race_number, name, surface, distance_value, distance_unit, purse, status, conditions) values ($1, 3, 'Allowance', 'dirt', 6, 'furlongs', 25000, 'scheduled', 'Allowance') returning id",
      [day],
    )).rows[0].id;
    horseId = (await db.query(
      "insert into racing_horses (name, sire, dam, dam_sire, sex, foaled_year) values ('Papered Mare', 'Real Sire', 'Real Dam', 'Real Damsire', 'mare', 2021) returning id",
    )).rows[0].id;
    const other = (await db.query(
      "insert into racing_horses (name, sire, dam, sex, foaled_year) values ('Second Horse', 'Other Sire', 'Other Dam', 'gelding', 2020) returning id",
    )).rows[0].id;
    const jockey = (await db.query("insert into racing_people (name, kind) values ('Ann Rider', 'jockey') returning id")).rows[0].id;
    const trainer = (await db.query("insert into racing_people (name, kind) values ('Ann Trainer', 'trainer') returning id")).rows[0].id;
    await db.query(
      "insert into racing_runners (race_id, horse_id, program_number, post_position, jockey_id, trainer_id, morning_line) values ($1, $2, '4', 4, $3, $4, '5-2'), ($1, $5, '2', 2, $3, $4, '3-1')",
      [raceId, horseId, jockey, trainer, other],
    );
    const priorDay = (await db.query(
      "insert into racing_days (track_id, race_date, status, published_at) values ($1, '2026-12-01', 'published', now()) returning id",
      [track],
    )).rows[0].id;
    const priorRace = (await db.query(
      "insert into racing_races (day_id, race_number, name, surface, distance_value, distance_unit, purse, status) values ($1, 1, 'Claimer', 'dirt', 6, 'furlongs', 12000, 'official') returning id",
      [priorDay],
    )).rows[0].id;
    await db.query(
      "insert into racing_runners (race_id, horse_id, program_number, post_position, jockey_id, trainer_id, morning_line, finish_position) values ($1, $2, '1', 1, $3, $4, '2-1', 1)",
      [priorRace, horseId, jockey, trainer],
    );
    const report = (await db.query(
      "insert into claim_game_value_reports (source_key, title) values ($1, 'Briefing report') returning id",
      ["b".repeat(64)],
    )).rows[0].id;
    await db.query(
      `insert into claim_game_value_entries (report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price, sire, dam, dam_sire, record_text, earnings_usd, own_black_type_text, first_dam)
       values ($1, 'papered-mare-brief', 'Papered Mare', 'Under $10k', 1, 'Los Alamitos', '2026-12-20', 3, 8000, 'Real Sire', 'Real Dam', 'Real Damsire', '4-1-1-0', 22000, 'Stakes placed on file.', '{"dam_record":"8-2-1-1","dam_earnings_usd":41000,"dam_black_type_text":"Dam stakes placed on file.","dam_produce_note":"One winner from two foals on file."}')`,
      [report],
    );
    await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, published_at)
       values ($1, 'Jay Admin', now(), 'published', 'Real Sire', 'quarter_horse', 'Papered Farm', 'Los Alamitos CA', 'US-CA', 2026, 250000, now())`,
      [jay],
    );
    await db.query("insert into racing_horses (name, sire, dam, dam_sire) values ('Real Dam', 'Real Damsire', 'Second Dam', 'Second Damsire')");
    const house = (await db.query("insert into auction_houses (name, slug, breed) values ('Los Alamitos Sale', 'la-sale', 'QH') returning id")).rows[0].id;
    const sale = (await db.query(
      "insert into auction_sales (house_id, breed, sale_code, name, year, source) values ($1, 'QH', 'mixed-26', 'Winter Mixed Sale', 2026, 'test') returning id",
      [house],
    )).rows[0].id;
    const hip = (await db.query(
      `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sire, dam, damsire, family_black_type, dam_produce)
       values ($1, 'QH', '12', 12, 'Papered Mare', 'Real Sire', 'Real Dam', 'Real Damsire', '["Family stakes horse on file."]', '{"note":"Dam produced one winner on file."}') returning id`,
      [sale],
    )).rows[0].id;
    await db.query(
      "insert into sales_history (hip_id, sale_id, hip, status, price, buyer, source) values ($1, $2, '12', 'sold', 18000, 'Stored Buyer', 'test')",
      [hip, sale],
    );
    admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    global.fetch = originalFetch;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    if (admin) auth.destroySession(admin);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(body) {
    const response = await fetch(origin + "/api/ai/race-briefing", {
      method: "POST",
      headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  function lastFacts() {
    const sent = [...calls].reverse().find((item) => item.url.includes("/chat/completions"));
    assert.ok(sent, "expected a model call");
    return JSON.parse(sent.body.messages[1].content);
  }

  test("briefing returns structured handicapping fields from stored facts only", async () => {
    scripted = {
      json: {
        headline: "Los Alamitos race 3.",
        briefing: "Papered Mare is on the stored card.",
        summary: "Papered Mare is on the stored card.",
        raceOverview: "Allowance at 6 furlongs on dirt.",
        projectedOrder: [
          { rank: 1, programNumber: "4", horseName: "Papered Mare", role: "Top Pick", why: "Morning line 5-2 is on file." },
          { rank: 2, programNumber: "9", horseName: "Invented Horse", role: "Primary Threat", why: "Should be dropped." },
        ],
        runners: [{ horseName: "Papered Mare", brief: "Stored mare with a 5-2 morning line." }],
        betStructures: [{ type: "Win / Place Key", riskLevel: "moderate", ticket: "4 Papered Mare", rationale: "Top projected horse." }],
        keyContenders: [{ horseName: "Papered Mare", note: "Post 4 on file." }],
        paceScenario: "A made-up pace.",
        notChecked: [],
      },
    };
    const race = await call({ trackName: "Los Alamitos", raceDate: "2026-12-20", raceNumber: 3, mode: "pre_race" });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.equal(race.data.summary, "Papered Mare is on the stored card.");
    assert.equal(race.data.disclosure, DISCLOSURE);
    assert.equal(race.data.projectedOrder[0].horseName, "Papered Mare");
    assert.equal(race.data.projectedOrder.some((row) => row.horseName === "Invented Horse"), false);
    assert.equal(race.data.runners.length, 2);
    const papered = race.data.runners.find((row) => row.horseName === "Papered Mare");
    assert.equal(papered.programNumber, "4");
    assert.equal(papered.sire, "Real Sire");
    assert.equal(papered.connections.trainer, "Ann Trainer");
    assert.equal(papered.connections.trainerSampleSize, 1);
    assert.equal(papered.connections.trainerWinPct, 100);
    assert.equal(papered.history.facts.some((fact) => fact.value === "4-1-1-0"), true);
    assert.equal(papered.history.facts.some((fact) => /22000/.test(fact.value)), true);
    assert.equal(papered.history.sales.length, 1);
    assert.equal(papered.bloodstock.sireName, "Real Sire");
    assert.match(papered.bloodstock.sireStudFee, /\$2500/);
    assert.match(papered.bloodstock.sireStudFee, /Papered Farm/);
    assert.equal(papered.bloodstock.damName, "Real Dam");
    assert.equal(papered.bloodstock.broodmareSire, "Real Damsire");
    assert.match(papered.bloodstock.salesData, /18000/);
    assert.match(papered.bloodstock.blackTypeFamily, /Stakes placed on file/);
    assert.match(papered.bloodstock.highEarningFamily, /22000/);
    assert.match(papered.bloodstock.firstDamHistory, /8-2-1-1/);
    assert.match(papered.bloodstock.secondDamHistory, /Second Dam/);
    const second = race.data.runners.find((row) => row.horseName === "Second Horse");
    assert.equal(second.bloodstock.sireStudFee, "Not on file");
    assert.equal(second.bloodstock.salesData, "Not on file");
    assert.equal(second.bloodstock.firstDamHistory, "Not on file");
    assert.equal(race.data.betStructures[0].type, "Win / Place Key");
    assert.ok(Array.isArray(race.data.sections) && race.data.sections.length >= 4);
    assert.match(race.data.markdown, /Papered Mare/);
    assert.equal(race.data.modelTrackRecord, null);
    assert.equal(race.data.keyContenders.length, 2);
    const facts = lastFacts();
    assert.equal(facts.storedRace.runners.length, 2);
    assert.equal(JSON.stringify(facts).includes("Invented Horse"), false);
    const saved = await db.query("select top_pick_name from stayblz_ai_race_briefing_outcomes");
    assert.equal(saved.rows[0].top_pick_name, "Papered Mare");
  });

  test("a finished race scores the stored projection and returns a real track record", async () => {
    await db.query("update racing_races set status='official' where id=$1", [raceId]);
    await db.query("update racing_runners set finish_position=1 where race_id=$1 and horse_id=$2", [raceId, horseId]);
    await db.query("update racing_runners set finish_position=2 where race_id=$1 and horse_id<>$2", [raceId, horseId]);
    assert.equal(await scorePendingBriefings() >= 1, true);
    scripted = {
      json: {
        headline: "Result is in.",
        briefing: "Papered Mare won the stored race.",
        projectedOrder: [{ horseName: "Papered Mare", role: "Top Pick", why: "Won last time on file." }],
        notChecked: [],
      },
    };
    const race = await call({ trackName: "Los Alamitos", raceDate: "2026-12-20", raceNumber: 3, mode: "post_race" });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.ok(race.data.modelTrackRecord);
    assert.equal(race.data.modelTrackRecord.gradedRaces >= 1, true);
    assert.equal(race.data.modelTrackRecord.topPickWinPct, 100);
    assert.match(race.data.modelTrackRecord.summary, /graded Stayblz AI race briefings/);
  });

  test("web search can add a public note and still skips Equibase", async () => {
    process.env.STAYBLZ_AI_WEB_SEARCH = "on";
    scripted = { json: { headline: "Search note.", briefing: "Stored card plus a public note.", notChecked: [] } };
    const before = calls.length;
    const race = await call({ trackName: "Los Alamitos", raceDate: "2026-12-20", raceNumber: 3, mode: "pre_race" });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    const search = calls.slice(before).find((item) => item.url.endsWith("/responses"));
    assert.ok(search, "expected a web search call");
    assert.deepEqual(search.body.tools[0].filters.excluded_domains, ["equibase.com", "www.equibase.com"]);
    assert.equal(lastFacts().publicNotes, "Public note from a non-Equibase page.");
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
  });

  test("a seven-runner card loads stored facts in a bounded number of reads and answers before the website timeout", async () => {
    assert.equal(BRIEFING_MODEL_TIMEOUT_MS <= 25000, true);
    const extra = [];
    for (let i = 3; i <= 7; i += 1) {
      extra.push(
        (
          await db.query("insert into racing_horses (name, sire, dam, dam_sire, sex, foaled_year) values ($1, $2, $3, $4, 'gelding', 2019) returning id", [
            "Runner " + i,
            "Sire " + i,
            "Dam " + i,
            "Damsire " + i,
          ])
        ).rows[0].id,
      );
    }
    const jockey = (await db.query("select id from racing_people where name='Ann Rider'")).rows[0].id;
    const trainer = (await db.query("select id from racing_people where name='Ann Trainer'")).rows[0].id;
    for (let i = 0; i < extra.length; i += 1) {
      await db.query(
        "insert into racing_runners (race_id, horse_id, program_number, post_position, jockey_id, trainer_id, morning_line) values ($1, $2, $3, $4, $5, $6, '8-1')",
        [raceId, extra[i], String(i + 5), i + 5, jockey, trainer],
      );
    }
    let reads = 0;
    const originalFrom = supabase.from.bind(supabase);
    supabase.from = (table) => {
      reads += 1;
      return originalFrom(table);
    };
    scripted = {
      json: {
        headline: "Seven runners on file.",
        briefing: "The stored card has seven runners.",
        summary: "The stored card has seven runners.",
        projectedOrder: [{ horseName: "Papered Mare", role: "Top Pick", why: "Morning line 5-2 is on file." }],
        notChecked: [],
      },
    };
    const started = Date.now();
    try {
      const race = await call({ trackName: "Los Alamitos", raceDate: "2026-12-20", raceNumber: 3, mode: "pre_race" });
      const elapsed = Date.now() - started;
      assert.equal(race.status, 200, JSON.stringify(race.data));
      assert.equal(race.data.runners.length, 7);
      assert.equal(race.data.runners.find((row) => row.horseName === "Runner 3").bloodstock.sireStudFee, "Not on file");
      assert.equal(reads < 60, true, "expected batched stored-fact reads, got " + reads);
      assert.equal(elapsed < 8000, true, "briefing took " + elapsed + "ms");
    } finally {
      supabase.from = originalFrom;
    }
  });
});
