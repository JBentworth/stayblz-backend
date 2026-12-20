const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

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
      `insert into claim_game_value_entries (report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price, sire, dam, record_text, earnings_usd, own_black_type_text)
       values ($1, 'papered-mare-brief', 'Papered Mare', 'Under $10k', 1, 'Los Alamitos', '2026-12-20', 3, 8000, 'Real Sire', 'Real Dam', '4-1-1-0', 22000, 'Stakes placed on file.')`,
      [report],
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
    assert.equal(papered.history.sales.length, 0);
    assert.ok(papered.history.missing.includes("auction sales history not on file"));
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
});
