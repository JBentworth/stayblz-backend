const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
// Today in Utah: scoring only looks at races that have been run in the last few weeks.
const raceDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(new Date());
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
      if (scripted.httpStatus) {
        return new Response(JSON.stringify({ error: "model down" }), {
          status: scripted.httpStatus,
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
      `insert into racing_days (track_id, race_date, status, published_at) values ($1, '${raceDay}', 'published', now()) returning id`,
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
       values ($1, 'papered-mare-brief', 'Papered Mare', 'Under $10k', 1, 'Los Alamitos', '${raceDay}', 3, 8000, 'Real Sire', 'Real Dam', 'Real Damsire', '4-1-1-0', 22000, 'Stakes placed on file.', '{"dam_record":"8-2-1-1","dam_earnings_usd":41000,"dam_black_type_text":"Dam stakes placed on file.","dam_produce_note":"One winner from two foals on file."}')`,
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
    let status = response.status;
    let data = await response.json();
    for (let attempt = 0; status === 202 && attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, data.retryAfterMs ?? 50));
      const poll = await fetch(origin + (data.poll || "/api/ai/race-briefing"), {
        headers: { Authorization: "Bearer " + admin },
      });
      status = poll.status;
      data = await poll.json();
    }
    return { status, data };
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
        betStructures: [
          { type: "Win / Place Key", riskLevel: "moderate", ticket: "4 Papered Mare", rationale: "Top projected horse." },
          { type: "Trifecta", riskLevel: "higher", ticket: "6-1-3-2", rationale: "Straight order from the projected finish." },
          { type: "Trifecta Box", riskLevel: "higher", ticket: "6-1-3-2", rationale: "Boxed order." },
          { type: "Trifecta", riskLevel: "higher", ticket: "6,1,3,2", rationale: "Comma ticket stays labeled." },
        ],
        keyContenders: [{ horseName: "Papered Mare", note: "Post 4 on file." }],
        paceScenario: "A made-up pace.",
        notChecked: [],
      },
    };
    const race = await call({ trackName: "Los Alamitos", raceDate: raceDay, raceNumber: 3, mode: "pre_race" });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.equal(race.data.summary, "Papered Mare is on the stored card.");
    assert.equal(race.data.disclosure, DISCLOSURE);
    assert.equal(race.data.projectedOrder[0].horseName, "Papered Mare");
    assert.equal(race.data.projectedOrder.some((row) => row.horseName === "Invented Horse"), false);
    assert.equal(race.data.runners.length, 2);
    assert.deepEqual(race.data.runners.map((row) => row.programNumber), ["2", "4"]);
    const papered = race.data.runners.find((row) => row.horseName === "Papered Mare");
    assert.equal(papered.programNumber, "4");
    assert.equal(papered.sire, "Real Sire");
    assert.equal(papered.connections.trainer, "Ann Trainer");
    assert.equal(papered.connections.trainerSampleSize, 1);
    assert.equal(papered.connections.trainerWinPct, 100);
    assert.equal(papered.history.facts.some((fact) => fact.value === "4-1-1-0"), true);
    assert.equal(papered.history.facts.some((fact) => /\$22,000/.test(fact.value)), true);
    assert.equal(papered.history.sales.length, 1);
    assert.equal(typeof papered.history.record, "string");
    assert.equal(papered.history.record.includes("[object Object]"), false);
    assert.equal(typeof papered.record, "string");
    assert.equal(JSON.stringify(race.data).includes("[object Object]"), false);
    assert.equal(race.data.fallback, false);
    assert.match(papered.brief, /1 start/);
    assert.match(papered.brief, /has a 100% win rate and a 100% in-the-money rate from 1 start/);
    assert.match(papered.brief, /Post position 4\. /);
    assert.match(papered.brief, /Dirt surface\. /);
    assert.equal(/Post position 4 [A-Z]/.test(papered.brief), false);
    assert.match(race.data.projectedOrder[0].why, /\. /);
    assert.equal((papered.brief.match(/Dirt surface/g) || []).length, 1);
    assert.equal(/Stored mare with a 5-2 morning line/.test(papered.brief), false);
    assert.equal(/surface dirt|post 4|weight \d/i.test(papered.brief), false);
    const whySentences = String(race.data.projectedOrder[0].why).split(/(?<=\.)\s+/).filter(Boolean);
    assert.equal(whySentences.length >= 1 && whySentences.length <= 3, true, race.data.projectedOrder[0].why);
    assert.equal(/Morning line 5-2 is on file/.test(race.data.projectedOrder[0].why), false);
    assert.match(race.data.raceOverview, /6 furlongs/);
    assert.match(race.data.raceOverview, /\$25,000/);
    assert.equal(/Running styles are not on file/.test(race.data.raceOverview), false);
    assert.equal(/\b1 finishes\b/.test(JSON.stringify(race.data)), false);
    assert.equal(/\.\./.test(race.data.raceOverview + papered.brief + race.data.markdown), false);
    assert.equal(race.data.sections.some((section) => section.label === "Pace setup"), true);
    assert.equal(race.data.sections.some((section) => section.label === "Horse history"), true);
    assert.equal(race.data.sections.some((section) => section.label === "Trainer and jockey"), true);
    assert.equal(race.data.sections.some((section) => section.label === "Breeding and family"), true);
    assert.equal(papered.bloodstock.sireName, "Real Sire");
    assert.match(papered.bloodstock.sireStudFee, /\$2,500/);
    assert.match(papered.bloodstock.sireStudFee, /Papered Farm/);
    assert.equal(papered.bloodstock.damName, "Real Dam");
    assert.equal(papered.bloodstock.broodmareSire, "Real Damsire");
    assert.match(papered.bloodstock.salesData, /\$18,000/);
    assert.match(papered.bloodstock.blackTypeFamily, /stakes-placed record/);
    assert.equal(/on file/i.test(papered.bloodstock.blackTypeFamily), false);
    assert.match(papered.brief, /\$2,500/);
    assert.match(papered.brief, /\$18,000/);
    assert.match(papered.brief, /stakes-placed record/);
    assert.equal(/on file/i.test(papered.brief), false);
    assert.equal(/\$2500|\$18000|\$22000/.test(papered.brief + papered.bloodstock.sireStudFee + papered.bloodstock.salesData), false);
    assert.equal(/Trainer Ann Trainer|Real Sire x Real Dam|Winter Mixed Sale/.test(race.data.projectedOrder[0].why), false);
    assert.match(race.data.projectedOrder[0].why, /Finished first|Morning line|Recent finishes/);
    assert.match(papered.bloodstock.highEarningFamily, /\$22,000/);
    assert.match(papered.bloodstock.firstDamHistory, /8-2-1-1/);
    assert.match(papered.bloodstock.secondDamHistory, /Second Dam/);
    const second = race.data.runners.find((row) => row.horseName === "Second Horse");
    assert.equal(second.bloodstock.sireStudFee, "Not on file");
    assert.equal(second.bloodstock.salesData, "Not on file");
    assert.equal(second.bloodstock.firstDamHistory, "Not on file");
    assert.equal(race.data.betStructures[0].type, "Win / Place Key");
    assert.equal(race.data.betStructures[1].type, "Superfecta");
    assert.equal(race.data.betStructures[1].ticket, "6-1-3-2");
    assert.equal(race.data.betStructures[2].type, "Trifecta Box");
    assert.equal(race.data.betStructures[3].type, "Trifecta");
    assert.equal(race.data.betStructures[3].ticket, "6,1,3,2");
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
    const race = await call({ trackName: "Los Alamitos", raceDate: raceDay, raceNumber: 3, mode: "post_race" });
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
    const race = await call({ trackName: "Los Alamitos", raceDate: raceDay, raceNumber: 3, mode: "pre_race" });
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
      const race = await call({ trackName: "Los Alamitos", raceDate: raceDay, raceNumber: 3, mode: "pre_race" });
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

  test("a thin FormFav entry is filled from the saved race form and the brief cites those facts", async () => {
    await db.query(
      "insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, distance, prize_money, start_time, timezone, status) values ('gallops', '2026-12-19', 'los-alamitos', 6, 'Los Alamitos', 'Allowance', 'ALLOWANCE', '320m', '13500', '2026-12-20T04:05:00Z', 'America/Los_Angeles', 'pending')",
    );
    await db.query(
      "insert into formfav_entries (code, race_date, slug, race_number, horse_key, program, horse_name, jockey_name, trainer_name, barrier, weight, details) values ('gallops', '2026-12-19', 'los-alamitos', 6, 'gallops|jo lee', 1, 'Jo Lee', 'J. Smith Jr.', 'Elena Andrade', 1, 57, '{}'::jsonb), ('gallops', '2026-12-19', 'los-alamitos', 6, 'gallops|notre dame', 2, 'Notre Dame', 'Gerardo Vera', 'Elena Andrade', 2, 57, '{}'::jsonb)",
    );
    const form = {
      date: "2026-12-19",
      track: "Los Alamitos",
      raceNumber: 6,
      raceName: "Allowance",
      raceClass: "ALLOWANCE",
      distance: "320m",
      timezone: "America/Los_Angeles",
      startTime: "2026-12-20T04:05:00Z",
      runners: [
        {
          name: "Jo Lee",
          number: 1,
          barrier: 1,
          sire: "Valiant Hero",
          dam: "Cr Sugar N Spice",
          age: 5,
          sex: "Mare",
          weight: 57,
          form: "7331X",
          last20Starts: "2639X17245X2X31417331X",
          jockey: "J. Smith Jr.",
          trainer: "Elena Andrade",
          speedMap: { runningStyle: "P", earlySpeedIndex: 7.44, settlingPosition: 2.6 },
          stats: { track: { wins: 4, places: 11, starts: 17 }, distance: { wins: 2, places: 3, starts: 4 }, trackDistance: { wins: 2, places: 3, starts: 4 }, overall: { wins: 4, places: 11, starts: 18 }, firstUp: { wins: 1, starts: 2 } },
          careerPrizeMoney: "$57512.00",
          decorators: [
            { label: "Last Start Winner", detail: "Won last start" },
            { label: "Course & Distance", detail: "2 C&D wins" },
            { label: "Freshened", detail: "69 days since last start" },
          ],
        },
        {
          name: "Notre Dame",
          number: 2,
          barrier: 2,
          sire: "Favorite Cartel",
          dam: "Indie Anna",
          age: 3,
          sex: "Filly",
          weight: 57,
          form: "8X4X1",
          last20Starts: "35X128X4X1",
          jockey: "Gerardo Vera",
          trainer: "Elena Andrade",
          speedMap: { runningStyle: "P", earlySpeedIndex: 5.5, settlingPosition: 4.5 },
          stats: { distance: { wins: 0, places: 0, starts: 1 } },
          decorators: [{ label: "Last Start Winner", detail: "Won last start" }],
        },
      ],
    };
    await db.query(
      "insert into formfav_archive (endpoint, request_params, response, status_code, entity_key, race_date, track, country, sha256) values ('/form', '{}'::jsonb, $1::jsonb, 200, '2026-12-19|los-alamitos|6|gallops|us', '2026-12-19', 'los-alamitos', 'us', $2)",
      [JSON.stringify(form), "a".repeat(64)],
    );
    scripted = {
      json: {
        headline: "Thin model note.",
        briefing: "Trainer 40% win rate from stored sample.",
        summary: "Trainer 40% win rate from stored sample.",
        raceOverview: "320m allowance.",
        projectedOrder: [{ horseName: "Notre Dame", role: "Top Pick", why: "Trainer 40% win rate from stored sample." }],
        runners: [{ horseName: "Jo Lee", brief: "Jockey 33.3% win rate from stored sample." }],
        notChecked: [],
      },
    };
    const started = Date.now();
    const race = await call({ trackName: "Los Alamitos", raceDate: "2026-12-19", raceNumber: 6, mode: "pre_race" });
    const elapsed = Date.now() - started;
    assert.equal(race.status, 200, JSON.stringify(race.data));
    const jo = race.data.runners.find((row) => row.horseName === "Jo Lee");
    assert.equal(jo.sire, "Valiant Hero");
    assert.equal(jo.dam, "Cr Sugar N Spice");
    assert.equal(jo.form, "7331X");
    assert.equal(jo.weight, 126);
    assert.equal(jo.weightUnit, "lb");
    assert.equal(jo.weightLabel, "126 lb");
    assert.match(jo.brief, /Recent finishes \(oldest first\)/);
    assert.match(jo.brief, /7th, 3rd, 3rd, 1st, \(break\)/);
    assert.match(jo.brief, /J\. Smith Jr\./);
    assert.match(jo.brief, /Carries 126 lb\./);
    assert.equal(jo.weight, 126);
    assert.equal(
      jo.brief,
      "Recent finishes (oldest first): 7th, 3rd, 3rd, 1st, (break). Last Start Winner: Won last start. Early speed index is 7.44. Settling position is 2.6. This is an on-pace presser. Career earnings are $57,512. At this distance the record is 2 wins and 3 in-the-money finishes from 4 starts. At this track the record is 4 wins and 11 in-the-money finishes from 17 starts. At this course and distance the record is 2 wins and 3 in-the-money finishes from 4 starts. Course & Distance: 2 C&D wins. Post position 1. Freshened: 69 days since last start. First-up record is 1 win from 2 starts. Carries 126 lb. Trainer Elena Andrade. Jockey J. Smith Jr. This trainer and jockey have no stored finishes together. Valiant Hero x Cr Sugar N Spice. Today's trip is about 350 yards.",
    );
    const notreDame = race.data.runners.find((row) => row.horseName === "Notre Dame");
    assert.match(notreDame.brief, /No wins from 1 start at this distance\./);
    const notreWhy = race.data.projectedOrder.find((row) => row.horseName === "Notre Dame")?.why ?? "";
    assert.equal(/No wins from 1 start/.test(notreWhy), false, notreWhy);
    assert.match(notreWhy, /Recent finishes|on-pace presser/);
    const joWhy = race.data.projectedOrder.find((row) => row.horseName === "Jo Lee")?.why ?? "";
    assert.match(joWhy, /Recent finishes \(oldest first\)/);
    assert.match(joWhy, /on-pace presser/);
    assert.equal((joWhy.match(/Recent finishes/g) || []).length, 1);
    assert.equal(/Each figure is a finish position/.test(jo.brief), false);
    assert.match(jo.brief, /Last Start Winner/);
    assert.match(jo.brief, /Valiant Hero/);
    assert.equal(/stored sample/i.test(jo.brief), false);
    assert.equal(jo.considerations.some((item) => item.name === "Recent form" && item.applied), true);
    assert.equal(jo.considerations.some((item) => item.name === "Pace" && item.applied), true);
    assert.match(race.data.projectedOrder[0].why, /Recent finishes|Last Start Winner|on-pace presser/);
    assert.equal(String(race.data.projectedOrder[0].why).split(/(?<=\.)\s+/).filter(Boolean).length <= 3, true);
    assert.equal(/stored sample/i.test(race.data.projectedOrder[0].why), false);
    assert.match(race.data.raceOverview, /pace|early speed|on-pace/i);
    assert.match(race.data.postTimeLocal ?? race.data.storedRace.postTimeLocal ?? "", /MST|MDT/);
    assert.match(race.data.raceOverview, /MST|MDT/);
    assert.equal(/EST|EDT|PST|PDT/.test(race.data.raceOverview), false);
    assert.equal(race.data.sections.some((section) => section.label === "Pace setup"), true);
    assert.equal(race.data.sections.some((section) => section.label === "Breeding and family"), true);
    assert.equal(elapsed < 8000, true, "briefing took " + elapsed + "ms");
    const facts = lastFacts();
    assert.equal(facts.storedRace.runners.find((row) => row.horseName === "Jo Lee").form, "7331X");
    assert.equal(jo.last20, "2639X17245X2X31417331X");
    assert.equal(jo.runningStyle, "P");
    assert.equal(jo.badgeDetails.some((badge) => badge.label === "Last Start Winner"), true);
    assert.equal(/Allowance\.\s*ALLOWANCE/i.test(race.data.raceOverview), false);
    assert.equal((race.data.raceOverview.match(/not on file/gi) || []).length <= 1, true);
  });

  test("a failed model call returns a stored-fact briefing instead of 503", async () => {
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, program, horse_name, jockey_name, trainer_name, barrier, position, scratched) values ('gallops', '${raceDay}', 'los-alamitos', 3, 'gallops|papered mare', 4, 'Papered Mare', 'Ann Rider', 'Ann Trainer', 4, 0, false)`,
    );
    scripted = { httpStatus: 500 };
    const race = await call({ trackName: "Los Alamitos", raceDate: raceDay, raceNumber: 3, mode: "pre_race" });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.equal(race.data.fallback, true);
    assert.equal(race.data.source, "stored_facts");
    assert.match(race.data.fallbackNote, /could not finish writing this briefing/);
    assert.equal(race.data.briefing, race.data.fallbackNote);
    assert.notEqual(race.data.summary, race.data.briefing);
    assert.equal(/model write/i.test(JSON.stringify(race.data)), false);
    assert.match(race.data.headline, /stored-fact briefing/);
    assert.equal(race.data.runners.length >= 2, true);
    const papered = race.data.runners.find((row) => row.horseName === "Papered Mare");
    assert.equal(typeof papered.history.record, "string");
    assert.equal(papered.history.starts.some((start) => start.finish === 0), false);
    assert.equal(/finish 0/.test(JSON.stringify(race.data)), false);
    assert.equal(papered.considerations.some((item) => item.name === "Recent form" && item.applied), true);
    assert.equal(papered.considerations.some((item) => item.name === "Connections" && item.applied), true);
    assert.equal(papered.considerations.some((item) => item.name === "Pedigree and bloodstock" && item.applied), true);
    assert.equal(papered.considerations.some((item) => item.name === "Market" && item.applied), true);
    assert.equal(race.data.sections.some((section) => section.label === "Pace setup"), true);
    assert.equal(JSON.stringify(race.data).includes("[object Object]"), false);
    assert.equal(race.data.usage.creditsUsedThisRun, 0);
    const paperedBrief = String(papered.brief ?? "");
    assert.equal(/Recent form is 703\. The last 20 starts are 703/.test(paperedBrief), false);
    assert.equal(/Each figure is a finish position/.test(paperedBrief), false);
    assert.equal((paperedBrief.match(/claiming price/gi) || []).length, 0);
    assert.equal(/and,\s+finished/.test(paperedBrief), false);
    assert.equal(/and finished/.test(paperedBrief), false);
    assert.match(paperedBrief, /in-the-money rate/);
  });

  test("an empty model briefing falls back to stored facts and is not metered", async () => {
    scripted = { json: { headline: "", briefing: "", summary: "" } };
    const before = await db.query("select count(*)::int as n from stayblz_ai_usage_logs where feature = 'race_briefing'");
    const race = await call({ trackName: "Los Alamitos", raceDate: raceDay, raceNumber: 3, mode: "pre_race" });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.equal(race.data.fallback, true);
    assert.equal(race.data.usage.creditsUsedThisRun, 0);
    const after = await db.query("select count(*)::int as n from stayblz_ai_usage_logs where feature = 'race_briefing'");
    assert.equal(after.rows[0].n, before.rows[0].n);
  });

  test("a card with stored form skips public search, and a repeat briefing can reuse the recent answer", async () => {
    process.env.STAYBLZ_AI_WEB_SEARCH = "on";
    process.env.STAYBLZ_AI_BRIEFING_CACHE = "on";
    const { clearBriefingCache } = require("../dist/lib/stayblzAiRaceBriefing");
    clearBriefingCache();
    scripted = { json: { headline: "Form card.", briefing: "Jo Lee is on the stored form.", summary: "Jo Lee is on the stored form.", notChecked: [] } };
    const before = calls.length;
    const first = await call({ trackName: "Los Alamitos", raceDate: "2026-12-19", raceNumber: 6, mode: "pre_race" });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(calls.slice(before).some((item) => item.url.endsWith("/responses")), false);
    const modelCalls = calls.slice(before).filter((item) => item.url.includes("/chat/completions")).length;
    const second = await call({ trackName: "Los Alamitos", raceDate: "2026-12-19", raceNumber: 6, mode: "pre_race" });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(second.data.summary, first.data.summary);
    assert.equal(calls.slice(before).filter((item) => item.url.includes("/chat/completions")).length, modelCalls);
    clearBriefingCache();
    delete process.env.STAYBLZ_AI_BRIEFING_CACHE;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
  });

  test("an HRN entries-ahead race briefs from the stored card without FormFav predictions", async () => {
    const races = [
      {
        number: 1,
        name: null,
        distance: "6 1/2F",
        surface: "Dirt",
        raceClass: "$5,000 Claiming",
        conditions: "Open | 3 Year Olds And Up",
        wagers: "Daily Double / Exacta",
        startTime: `${raceDay}T17:05:00.000Z`,
        timezone: "America/New_York",
        purse: 18000,
        claimingPrice: 5000,
        runners: [
          {
            number: 1,
            name: "Jackson Road",
            jockey: "Sebastian Orellana",
            trainer: "Miguel Penaloza",
            barrier: 1,
            sire: "Good Magic",
            dam: "Dark Before Dawn",
            damSire: "Ghostzapper",
            scratched: false,
            morningLine: "4/1",
            claimingPrice: 5000,
            weight: "115 lb",
            recentFigures: [71, 56, 67],
          },
          {
            number: 2,
            name: "Action Hero",
            jockey: "Jatniel Ramos",
            trainer: "Scott A. Lake",
            barrier: 2,
            sire: "Union Rags",
            dam: "Tapped Twice",
            damSire: "Curlin",
            scratched: false,
            morningLine: "8/1",
            claimingPrice: 5000,
          },
        ],
      },
    ];
    await db.query(
      `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races, fetched_at)
       values ($1, 'gallops', 'parx-racing', 'us', 'Parx Racing', $2::jsonb, now())`,
      [raceDay, JSON.stringify(races)],
    );
    const before = calls.length;
    const race = await call({ trackName: "Parx Racing", raceDate: raceDay, raceNumber: 1, mode: "pre_race", factsOnly: true });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.equal(race.data.factsOnly, true);
    assert.equal(race.data.runners.some((row) => row.horseName === "Jackson Road"), true);
    assert.equal(race.data.runners.find((row) => row.horseName === "Jackson Road").dam, "Dark Before Dawn");
    assert.equal(race.data.runners.find((row) => row.horseName === "Jackson Road").weight, 115);
    assert.match(race.data.runners.find((row) => row.horseName === "Jackson Road").brief, /Carries 115 lb\./);
    assert.equal(/Carries 254 lb|Carries 115\.|265/.test(race.data.runners.find((row) => row.horseName === "Jackson Road").brief), false);
    assert.equal(calls.slice(before).some((item) => item.url.includes("/chat/completions")), false);
  });

  test("a published race keeps FormFav kilograms and shows pounds in the brief", async () => {
    const day = (await db.query("select id from racing_days where race_date = $1", [raceDay])).rows[0].id;
    const race8 = (await db.query(
      "insert into racing_races (day_id, race_number, name, surface, distance_value, distance_unit, purse, status, conditions) values ($1, 8, 'Allowance', 'dirt', 6, 'furlongs', 18000, 'scheduled', 'Allowance') returning id",
      [day],
    )).rows[0].id;
    await db.query(
      "insert into racing_runners (race_id, horse_id, program_number, post_position, morning_line) values ($1, $2, '4', 4, '5-2')",
      [race8, horseId],
    );
    await db.query(
      `insert into formfav_cards (code, race_date, slug, race_number, track, country, race_name, race_class, distance, prize_money, start_time, timezone, status) values ('gallops', '${raceDay}', 'los-alamitos', 8, 'Los Alamitos', 'us', 'Allowance', 'ALLOWANCE', '1207m', '18000', '2026-12-30T04:05:00Z', 'America/Los_Angeles', 'pending')`,
    );
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, program, horse_name, jockey_name, trainer_name, barrier, weight, details) values ('gallops', '${raceDay}', 'los-alamitos', 8, 'gallops|papered mare', 4, 'Papered Mare', 'Ann Rider', 'Ann Trainer', 4, 54.5, '{}'::jsonb)`,
    );
    const race = await call({ trackName: "Los Alamitos", raceDate: raceDay, raceNumber: 8, mode: "pre_race", factsOnly: true });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    const papered = race.data.runners.find((row) => row.horseName === "Papered Mare");
    assert.equal(papered.morningLine, "5-2");
    assert.equal(papered.weight, 120);
    assert.equal(papered.weightUnit, "lb");
    assert.equal(papered.weightLabel, "120 lb");
    assert.match(papered.brief, /Carries 120 lb\./);
    assert.equal(/Carries 54\.5 lb/.test(papered.brief), false);
  });

  test("a US claiming briefing writes furlongs, formatted money, and local post time", async () => {
    await db.query(
      "insert into formfav_cards (code, race_date, slug, race_number, track, country, race_name, race_class, distance, prize_money, claiming, start_time, timezone, status) values ('gallops', '2026-12-21', 'parx-racing', 4, 'Parx Racing', 'us', 'Claiming', 'Claiming', '1308m', '18000', '5000', '2026-12-21T17:05:00Z', 'America/New_York', 'pending')",
    );
    await db.query(
      "insert into formfav_entries (code, race_date, slug, race_number, horse_key, program, horse_name, jockey_name, trainer_name, barrier, weight, form, details) values ('gallops', '2026-12-21', 'parx-racing', 4, 'gallops|parx horse', 1, 'Parx Horse', 'Ann Rider', 'Ann Trainer', 1, 57, '1231', '{}'::jsonb)",
    );
    scripted = {
      json: {
        headline: "Parx Claiming 1308m preview",
        briefing: "Parx Horse is entered at 1308 meters.",
        summary: "Parx Horse is entered at 1308 meters.",
        raceOverview: "1308m claiming at Parx. Purse 18000. Conditions claim 5000. Post time Dec 21, 2026 17:05.",
        projectedOrder: [{ horseName: "Parx Horse", role: "Top Pick", why: "Recent form is 1231." }],
        notChecked: [],
      },
    };
    const race = await call({ trackName: "Parx Racing", raceDate: "2026-12-21", raceNumber: 4, mode: "pre_race" });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.match(race.data.headline, /6\.5 furlongs/);
    assert.equal(/\b1308\s*m(?:eters)?\b/i.test(race.data.headline), false);
    assert.match(race.data.raceOverview, /6\.5 furlongs/);
    assert.match(race.data.raceOverview, /\$18,000/);
    assert.match(race.data.raceOverview, /\$5,000/);
    assert.match(race.data.raceOverview, /10:05 AM/);
    assert.match(race.data.raceOverview, /MST/);
    assert.equal(/\b1308\s*m(?:eters)?\b/i.test(race.data.raceOverview), false);
    assert.equal(/\bmeters\b/i.test(race.data.raceOverview), false);
    assert.equal(/\b17:05\b/.test(race.data.raceOverview), false);
    assert.equal(/Purse 18000/.test(race.data.raceOverview), false);
    assert.equal(/1308m claiming at Parx/.test(race.data.raceOverview), false);
    assert.equal(/\b1308\s*m(?:eters)?\b/i.test(race.data.markdown), false);
    const facts = lastFacts();
    assert.equal(facts.storedRace.distance, "6.5 furlongs");
    assert.equal(/\b1308m\b/.test(JSON.stringify(facts.storedRace)), false);
    const prompt = [...calls].reverse().find((item) => item.url.includes("/chat/completions"));
    assert.match(prompt.body.messages[0].content, /furlongs or miles/);
    assert.match(prompt.body.messages[0].content, /Never write meters/);
  });

  test("factsOnly returns the stored race facts without calling the model", async () => {
    const before = calls.length;
    const race = await call({ trackName: "Los Alamitos", raceDate: raceDay, raceNumber: 3, mode: "pre_race", factsOnly: true });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.equal(race.data.factsOnly, true);
    assert.equal(race.data.source, "stored_facts");
    assert.match(race.data.fallbackNote, /full briefing can follow/);
    assert.equal(race.data.runners.length >= 2, true);
    assert.match(race.data.raceOverview, /6 furlongs/);
    assert.equal(calls.slice(before).some((item) => item.url.includes("/chat/completions")), false);
    assert.equal(race.data.usage.creditsUsedThisRun, 0);
  });
});

test("a pick without a program number is never counted as a hit by number", () => {
  const { samePick } = require("../dist/lib/stayblzAiOutcomes");
  assert.equal(samePick({ horseName: "Red Oak", programNumber: null }, { horseName: "Blue Ash", programNumber: null }), false);
  assert.equal(samePick({ horseName: "Red Oak", programNumber: "4" }, { horseName: "Blue Ash", programNumber: "4" }), true);
  assert.equal(samePick({ horseName: "Red Oak", programNumber: null }, { horseName: " red oak ", programNumber: "2" }), true);
  assert.equal(samePick(null, undefined), false);
});
