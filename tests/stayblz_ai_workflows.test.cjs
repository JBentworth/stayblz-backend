const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { FEATURES } = require("../dist/lib/stayblzAiEngine");
const { FRONTEND_AI_ROUTES, WORKFLOW_PATHS, workflowFeature, normalizeWorkflowBody } = require("../dist/lib/stayblzAiWorkflows");
const { FEATURE_HANDLERS } = require("../dist/lib/stayblzAiFeatures");

const jay = "c3333333-3333-4333-8333-333333333333";

describe("Stayblz AI workflows", { concurrency: 1 }, () => {
  let database, db, server, origin, admin;
  const originalFetch = global.fetch;
  const calls = [];
  let scripted = { json: { summary: "Only the facts on file.", strengths: [], riskFlags: [], notChecked: [] } };

  before(async () => {
    process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    global.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
      calls.push({ url: target, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(scripted.json) } }],
          usage: { prompt_tokens: 9, completion_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    database = await installDatabase(supabase);
    db = database.db;
    await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay@example.test"]);
    await db.query("update accounts set email=$2, first_name='Jay', last_name='Admin' where id=$1", [jay, "jay@example.test"]);
    await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, location, region, season_year, fee_cents, published_at)
       values ($1, 'Jay Admin', now(), 'published', 'Kentucky Star', 'thoroughbred', 'Lexington KY', 'US-KY', 2026, 400000, now())`,
      [jay],
    );
    const house = (await db.query("insert into auction_houses (name, slug, breed) values ('Keeneland', 'keeneland', 'TB') returning id")).rows[0].id;
    const sale = (await db.query(
      "insert into auction_sales (house_id, breed, sale_code, name, year, source, start_date) values ($1, 'TB', 'jan-hoa', 'January Horses of All Ages Sale', 2027, 'test', '2027-01-11') returning id",
      [house],
    )).rows[0].id;
    const hip = (await db.query(
      `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sex, color, foaling_year, sire, dam, damsire, consignor, in_foal_to)
       values ($1, 'TB', '1', 1, 'Haafilah', 'mare', 'bay', 2016, 'Bernardini', 'Fawaarek', 'Into Oblivion', 'Gainesway', 'Yaupon') returning id`,
      [sale],
    )).rows[0].id;
    await db.query(
      "insert into sales_history (hip_id, sale_id, hip, status, price, buyer, source) values ($1, $2, '1', 'sold', 125000, 'Stored Buyer', 'test')",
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
    if (admin) auth.destroySession(admin);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, body) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  function lastFacts() {
    const sent = calls.at(-1);
    assert.ok(sent, "expected a model call");
    return JSON.parse(sent.body.messages[1].content);
  }

  test("every registered Stayblz AI workflow key has a handler and a path", () => {
    for (const feature of FEATURES) {
      assert.equal(typeof FEATURE_HANDLERS[feature], "function", feature);
      assert.equal(WORKFLOW_PATHS.some((row) => row[1] === feature), true, feature);
    }
    assert.deepEqual([...FRONTEND_AI_ROUTES], [
      "/barn-copilot",
      "/sale-hip",
      "/stallion-match",
      "/race-briefing",
      "/note-to-invoice",
      "/listing",
      "/claim-value",
    ]);
    for (const path of FRONTEND_AI_ROUTES) {
      assert.equal(WORKFLOW_PATHS.some((row) => row[0] === path), true, path);
    }
    assert.equal(workflowFeature("/sale-hip/"), "sale_hip_analyze");
    assert.equal(workflowFeature("sale-hip"), "sale_hip_analyze");
    assert.equal(workflowFeature("sale_hip_analyzer"), "sale_hip_analyze");
    assert.equal(workflowFeature("hip-analyzer"), "sale_hip_analyze");
    assert.equal(workflowFeature("note-to-invoice"), "invoice_draft");
    assert.equal(workflowFeature("listing"), "listing_writer");
    assert.equal(workflowFeature("feed-draft"), "listing_writer");
    assert.equal(workflowFeature("claim-game"), "claiming_value");
    assert.equal(workflowFeature("race-brief"), "race_briefing");
    const hip = normalizeWorkflowBody("sale_hip_analyze", { hip: "1", horse: "Haafilah", sale: "January Sale", damsire: "Into Oblivion", coveringSire: "Yaupon" });
    assert.equal(hip.hipNumber, "1");
    assert.equal(hip.horseName, "Haafilah");
    assert.equal(hip.saleName, "January Sale");
    assert.equal(hip.damSire, "Into Oblivion");
  });

  test("the app workflow paths run, including Sale Hip Analyzer", async () => {
    scripted = { json: { answer: "Barn note from the prompt.", suggestedActions: [], notChecked: [] } };
    const barn = await call("/api/ai/barn-copilot", { prompt: "Who is entered from this barn today?" });
    assert.equal(barn.status, 200, JSON.stringify(barn.data));
    assert.equal(barn.data.usage.feature, "barn_copilot");

    scripted = { json: { summary: "Hip 1 is the stored mare.", strengths: ["Bernardini"], riskFlags: [], notChecked: [] } };
    const hip = await call("/api/ai/sale-hip", {
      hip: "1",
      horse: "Haafilah",
      sale: "January Horses of All Ages Sale",
      sire: "Bernardini",
      dam: "Fawaarek",
      consignor: "Gainesway",
      year: "2016",
      sex: "mare",
    });
    assert.equal(hip.status, 200, JSON.stringify(hip.data));
    assert.equal(hip.data.summary, "Hip 1 is the stored mare.");
    assert.equal(hip.data.usage.feature, "sale_hip_analyze");
    const facts = lastFacts();
    assert.equal(facts.storedHip.horseName, "Haafilah");
    assert.equal(facts.storedHip.damsire, "Into Oblivion");
    assert.equal(facts.storedHip.coveringSire, "Yaupon");
    assert.equal(facts.storedHip.broodmareSire, "Into Oblivion");
    assert.equal(facts.storedHip.session, "Session 1");
    assert.equal(hip.data.suggestedWatchNote.length > 0, true);
    assert.ok(Array.isArray(hip.data.questionsToCheck));
    assert.equal(Number(facts.salesHistory[0].price), 125000);
    assert.equal(facts.salesHistory[0].buyer, "Stored Buyer");
    assert.equal(facts.raceRecordsOnFile.length, 0);
    assert.match(calls.at(-1).body.messages[0].content, /no prior sale result is on file/);
    assert.match(calls.at(-1).body.messages[0].content, /no race record is on file/);

    const alias = await call("/api/ai/sale_hip_analyze", { hipNumber: "1", horseName: "Haafilah", saleName: "January Horses of All Ages Sale" });
    assert.equal(alias.status, 200, JSON.stringify(alias.data));

    scripted = { json: { matches: [], reasoning: "Kentucky Star is the published stallion on file.", notChecked: [] } };
    const match = await call("/api/ai/stallion-match", { mare: "Papered Mare", stallion: "Kentucky Star", breed: "Thoroughbred" });
    assert.equal(match.status, 200, JSON.stringify(match.data));
    assert.equal(match.data.usage.feature, "stallion_match");
    assert.equal(lastFacts().candidates[0].name, "Kentucky Star");

    scripted = { json: { headline: "Race 3.", briefing: "Only the card facts were used.", angles: [], notChecked: [] } };
    const race = await call("/api/ai/race-briefing", { horse: "Papered Mare", track: "Los Alamitos", date: "2026-12-20", raceNumber: 3 });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.equal(lastFacts().mode, "pre_race");
    assert.equal(lastFacts().trackName, "Los Alamitos");

    scripted = { json: { items: [{ description: "Farrier", quantity: 1, unitCents: 4000, category: "farrier" }], clientMessageDraft: "Draft only.", notChecked: [] } };
    const invoice = await call("/api/ai/note-to-invoice", { note: "Farrier reset, $40." });
    assert.equal(invoice.status, 200, JSON.stringify(invoice.data));
    assert.equal(invoice.data.usage.feature, "invoice_draft");
    assert.equal(invoice.data.items[0].unitCents, 4000);
    assert.equal(invoice.data.items[0].unitPriceCents, 4000);
    assert.equal(invoice.data.items[0].totalCents, 4000);
    assert.equal(invoice.data.sent, false);

    scripted = { json: { title: "Typed Yearling", body: "Sire and dam as entered.", highlights: [], notChecked: [] } };
    const listing = await call("/api/ai/listing", { horse: "Typed Yearling", sire: "Typed Sire", dam: "Typed Dam", kind: "listing" });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    assert.equal(listing.data.usage.feature, "listing_writer");
    assert.equal(lastFacts().format, "sale_listing");
    assert.equal(lastFacts().enteredByMember.name, "Typed Yearling");

    const imported = await fetch(origin + "/api/claim-game/value-reports", {
      method: "POST",
      headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
      body: JSON.stringify({
        meta: { title: "Stayblz AI workflow test", generated: "2026-12-18 09:15 AM MT", counts: { claiming_races: 1 } },
        counts: { total_entries: 1, unique_horses_cached: 1 },
        standouts_by_tier: {},
        inventory: {
          "$50k+": [
            {
              horse: "Value Filly",
              why_value: "own black type.",
              age_2026: 3,
              is_mto: false,
              equibase_status: "not verified",
              hrn_url: "https://www.horseracingnation.com/horse/Value%20Filly",
              entry: {
                track: "Delta Downs",
                track_slug: "delta-downs",
                date: "2026-12-20",
                race: 3,
                post_mt: "Sun Dec 20 1:40 PM MT",
                claiming_price: 55000,
                tier: "$50k+",
                purse: "$87,000",
                optional_claiming: false,
                also_eligible: false,
                scratched_on_entries: false,
                trainer: "Test Trainer",
                jockey: "Test Jockey",
                flags: [],
                entries_source: "https://entries.horseracingnation.com/entries-results/delta-downs/2026-12-20",
              },
              sex: { value: "filly", sex_line: "Sex: filly.", breeding_future_category: "breeding_future", is_gelding: false },
              pedigree: {
                sire: "Army Mule",
                dam: "Party Like Grandma",
                dam_sire: "Desert Party",
                pedigree_line: "Army Mule x Party Like Grandma, by Desert Party",
                pedigree_source: "https://www.pedigreequery.com/example",
              },
              stayblz: {
                profile_url: "https://stayblz-app.com/h/example?promptFollow=1",
                profile_path: "/h/example?promptFollow=1",
                source: "https://api.stayblz-app.com/api/public/racing-horses/share?code=gallops&name=Value%20Filly",
                last_checked_mt: "2026-12-18 09:15 AM MT",
              },
              value_evidence: {
                own_black_type: { confirmed: true, text: "At 3: 3rd Mike Lee S", source: "https://www.pedigreequery.com/example" },
                first_dam: { dam_name: "Party Like Grandma", dam_black_type_confirmed: true, dam_black_type_text: "At 2: 1st Seeking the Ante S.", checked: true, sources: ["https://www.pedigreequery.com/dam"] },
                record_and_earnings: { record: "11 sts: 3-5-3", earnings_usd: 246446 },
                sales_history: { sales_pq: null, catalog_sales: null, max_sale_price_usd: 9000, sources: [] },
              },
              layoff: { checked: false },
              vets_list: { checked: false, on_list: null, status_note: "Not checked", sources: [] },
            },
          ],
        },
      }),
    });
    assert.equal(imported.status, 201, await imported.text());
    scripted = { json: { headline: "Draft for review", explanation: "Stored claiming facts only.", risks: [], notChecked: [] } };
    const claim = await call("/api/ai/claim-value", { horseName: "Value Filly" });
    assert.equal(claim.status, 200, JSON.stringify(claim.data));
    assert.equal(claim.data.usage.feature, "claiming_value");
    assert.equal(claim.data.explanation, "Stored claiming facts only.");

    for (const path of FRONTEND_AI_ROUTES) {
      const probe = await call("/api/ai" + path, {});
      assert.notEqual(probe.status, 404, path);
      assert.notEqual(probe.status, 501, path);
      assert.notEqual(probe.data?.code, "route_not_found", path);
    }

    const unknown = await call("/api/ai/not-a-workflow", { prompt: "Hello" });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.data.code, "workflow_required");
  });
});
