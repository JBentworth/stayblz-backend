const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
// Tomorrow, so the race is always upcoming whatever day the tests run.
const raceDay = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const jay = "c3333333-3333-4333-8333-333333333333";

describe("Stayblz AI grounding", { concurrency: 1 }, () => {
  let database, db, server, origin, token, admin, papered, clientId;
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
    await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", jay, "jay@example.test"]);
    await db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
    await db.query("update accounts set email=$2, first_name='Jay', last_name='Admin' where id=$1", [jay, "jay@example.test"]);
    await db.query(
      `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
       values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
      [ann],
    );
    const stable = (await db.query("insert into member_stables (name, owner_id) values ('Ann Barn', $1) returning id", [ann])).rows[0].id;
    await db.query("insert into stable_memberships (stable_id, user_id, display_name, role) values ($1, $2, 'Ann', 'owner')", [stable, ann]);
    papered = (await db.query(
      "insert into owner_horses (owner_id, name, sire, dam) values ($1, 'Papered Mare', 'Real Sire', 'Real Dam') returning id",
      [ann],
    )).rows[0].id;
    clientId = (await db.query("insert into billing_clients (stable_id, name, created_by) values ($1, 'Ada Client', $2) returning id", [stable, ann])).rows[0].id;
    await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, status, client_id, total_cents, amount_paid_cents, bill_to)
       values ('stable', $1, 'stable', 'draft', $2, 4000, 0, '{"name":"Ada Client"}')`,
      [stable, clientId],
    );
    await db.query(
      `insert into stayblz_ai_consents (user_id, price_cents, included_credits, overage_cents, consent_text)
       values ($1, 1900, 100, 25, 'Stayblz AI is $19/month.')`,
      [ann],
    );
    const track = (await db.query("insert into racing_tracks (code, name, country, breed) values ('LRC', 'Los Alamitos', 'US', 'quarter_horse') returning id")).rows[0].id;
    const day = (await db.query(
      `insert into racing_days (track_id, race_date, status, published_at) values ($1, '${raceDay}', 'published', now()) returning id`,
      [track],
    )).rows[0].id;
    const race = (await db.query(
      "insert into racing_races (day_id, race_number, name, surface, distance_value, distance_unit, purse, status) values ($1, 3, 'Allowance', 'dirt', 6, 'furlongs', 25000, 'scheduled') returning id",
      [day],
    )).rows[0].id;
    const horse = (await db.query(
      "insert into racing_horses (name, sire, dam, dam_sire) values ('Papered Mare', 'Real Sire', 'Real Dam', 'Real Damsire') returning id",
    )).rows[0].id;
    const jockey = (await db.query("insert into racing_people (name, kind) values ('Ann Rider', 'jockey') returning id")).rows[0].id;
    const trainer = (await db.query("insert into racing_people (name, kind) values ('Ann Trainer', 'trainer') returning id")).rows[0].id;
    await db.query(
      "insert into racing_runners (race_id, horse_id, program_number, post_position, jockey_id, trainer_id, morning_line) values ($1, $2, '4', 4, $3, $4, '5-2')",
      [race, horse, jockey, trainer],
    );
    const report = (await db.query(
      "insert into claim_game_value_reports (source_key, title) values ($1, 'Grounding report') returning id",
      ["a".repeat(64)],
    )).rows[0].id;
    await db.query(
      `insert into claim_game_value_entries (report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price, sire, dam, dam_sire, why_value)
       values ($1, 'papered-mare-${raceDay}-lrc-3', 'Papered Mare', 'Under $10k', 1, 'Los Alamitos', '${raceDay}', 3, 8000, 'Real Sire', 'Real Dam', 'Real Damsire', 'Stored claiming note.')`,
      [report],
    );
    token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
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
    for (const session of [token, admin]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, body, who = token) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + who, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  function lastFacts() {
    const sent = calls.at(-1);
    assert.ok(sent, "expected a model call");
    return JSON.parse(sent.body.messages[1].content);
  }

  test("status returns hasConsent for a consented member and for an admin", async () => {
    const member = await fetch(origin + "/api/ai/status", { headers: { Authorization: "Bearer " + token } });
    const memberBody = await member.json();
    assert.equal(member.status, 200);
    assert.equal(memberBody.consented, true);
    assert.equal(memberBody.hasConsent, true);
    assert.equal(memberBody.hasAccess, true);
    const staff = await fetch(origin + "/api/ai/status", { headers: { Authorization: "Bearer " + admin } });
    const staffBody = await staff.json();
    assert.equal(staffBody.complimentary, true);
    assert.equal(staffBody.consented, true);
    assert.equal(staffBody.hasConsent, true);
  });

  test("race briefing uses the stored card and says when a fact is missing", async () => {
    scripted = {
      json: {
        headline: "Los Alamitos race 3.",
        briefing: "Papered Mare is on the stored card.",
        angles: ["Morning line on file"],
        keyContenders: [{ horseName: "Invented Horse", note: "Should be dropped." }, { horseName: "Papered Mare", note: "Post 4 on file." }],
        paceScenario: "A made-up pace.",
        valueAngles: ["Claiming note on file"],
        watchouts: [],
        notChecked: [],
      },
    };
    const race = await call("/api/ai/race-briefing", {
      horseName: "Papered Mare",
      trackName: "Los Alamitos",
      raceDate: raceDay,
      raceNumber: 3,
      mode: "pre_race",
    });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.equal(race.data.keyContenders.length, 1);
    assert.equal(race.data.keyContenders[0].horseName, "Papered Mare");
    assert.equal(race.data.keyContenders[0].postPosition, 4);
    assert.equal(race.data.keyContenders[0].jockey, "Ann Rider");
    assert.equal(race.data.keyContenders[0].trainer, "Ann Trainer");
    assert.equal(race.data.keyContenders[0].morningLine, "5-2");
    assert.equal(race.data.storedRace.surface, "dirt");
    assert.equal(race.data.storedRace.distance, "6 f");
    assert.equal(race.data.storedRace.purse, 25000);
    assert.equal(race.data.paceScenario, "Past performances are not on file yet, so a pace scenario is not on file.");
    assert.ok(race.data.watchouts.includes("Past performances are not on file yet."));
    assert.deepEqual(race.data.valueAngles, ["Claiming note on file"]);
    const facts = lastFacts();
    assert.equal(facts.storedRace.runners[0].horseName, "Papered Mare");
    assert.equal(facts.storedRace.runners[0].morningLine, "5-2");
    assert.equal(facts.claimSignals[0].claimingPrice, 8000);
    assert.equal(JSON.stringify(facts).includes("Invented Horse"), false);

    scripted = { json: { headline: "No card.", briefing: "This race card is not on file yet.", angles: [], notChecked: [] } };
    const missing = await call("/api/ai/race-briefing", {
      trackName: "Unknown Downs",
      raceDate: "2026-12-21",
      raceNumber: 1,
      mode: "pre_race",
    });
    assert.equal(missing.status, 200, JSON.stringify(missing.data));
    assert.equal(missing.data.storedRace, null);
    assert.deepEqual(missing.data.keyContenders, []);
    assert.ok(missing.data.watchouts.includes("This race card is not on file yet."));
    assert.ok(missing.data.watchouts.includes("Morning-line odds are not on file yet."));
    assert.equal(lastFacts().storedRace, null);
  });

  test("note-to-invoice keeps cents and matches the barn horse and client without sending", async () => {
    const before = await db.query("select count(*)::int as n from billing_invoices");
    scripted = {
      json: {
        items: [{ description: "Farrier reset", quantity: 2, unitCents: 4000, category: "farrier" }],
        clientMessageDraft: "Draft only.",
        notChecked: [],
      },
    };
    const draft = await call("/api/ai/note-to-invoice", { note: "Farrier reset for Papered Mare, bill Ada Client, $40 twice." });
    assert.equal(draft.status, 200, JSON.stringify(draft.data));
    assert.equal(draft.data.items[0].unitCents, 4000);
    assert.equal(draft.data.items[0].unitPriceCents, 4000);
    assert.equal(draft.data.items[0].totalCents, 8000);
    assert.equal(draft.data.horseId, papered);
    assert.equal(draft.data.horseName, "Papered Mare");
    assert.equal(draft.data.clientId, clientId);
    assert.equal(draft.data.clientName, "Ada Client");
    assert.equal(draft.data.sent, false);
    assert.equal(draft.data.requiresOwnerApproval, true);
    const after = await db.query("select count(*)::int as n from billing_invoices");
    assert.equal(after.rows[0].n, before.rows[0].n);
  });

  test("barn copilot loads upcoming entries and open invoices, and returns structured actions", async () => {
    scripted = {
      json: {
        answer: "Papered Mare is entered at Los Alamitos.",
        suggestedActions: [
          { type: "open_horse", label: "Open Papered Mare", payload: { horseId: papered } },
          { type: "create_draft_invoice", label: "Draft the farrier bill", payload: { horseId: papered, clientId } },
          { type: "send_invoice", label: "Send it", payload: {} },
        ],
        notChecked: [],
      },
    };
    const result = await call("/api/ai/barn-copilot", { prompt: "Who is entered, and which invoices are still open?" });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    const facts = lastFacts();
    assert.equal(facts.upcomingEntries[0].horseName, "Papered Mare");
    assert.equal(facts.upcomingEntries[0].raceNumber, 3);
    assert.equal(facts.openInvoices[0].status, "draft");
    assert.equal(facts.openInvoices[0].clientName, "Ada Client");
    assert.equal(result.data.suggestedActions.some((action) => action.type === "open_horse" && action.payload.horseId === papered), true);
    assert.equal(result.data.suggestedActions.some((action) => action.type === "create_draft_invoice"), true);
    assert.equal(result.data.suggestedActions.some((action) => action.type === "send_invoice"), false);
    assert.equal(result.data.suggestedActions.every((action) => action.label && action.payload), true);
  });
});
