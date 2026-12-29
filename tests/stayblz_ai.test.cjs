const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const engine = require("../dist/lib/stayblzAiEngine");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const jay = "c3333333-3333-4333-8333-333333333333";
const bex = "d4444444-4444-4444-8444-444444444444";
const ada = "e5555555-5555-4555-8555-555555555555";
const sue = "f6666666-6666-4666-8666-666666666666";

describe("Stayblz AI", { concurrency: 1 }, () => {
  let database, db, server, origin, token, other, admin, bank, guest, boss;
  let papered, secret, starId;
  const originalFetch = global.fetch;
  const calls = [];
  let scripted = { json: { answer: "Only what is on file." } };

  before(async () => {
    process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    delete process.env.XAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    global.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
      calls.push({ url: target, body: JSON.parse(init.body), authorization: init.headers.Authorization });
      if (scripted.httpStatus) return new Response("no", { status: scripted.httpStatus });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(scripted.json) } }],
          usage: { prompt_tokens: 11, completion_tokens: 7 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    database = await installDatabase(supabase);
    db = database.db;
    const people = [
      [ann, "ann@example.test", "Ann", "Archer"],
      [ben, "ben@example.test", "Ben", "Bishop"],
      [jay, "jay@example.test", "Jay", "Admin"],
      [bex, "bex@example.test", "Bex", "Bank"],
      [ada, "ada@example.test", "Ada", "Allow"],
      [sue, "sue@example.test", "Sue", "Super"],
    ];
    for (const [id, email, first, last] of people) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    }
    await db.query(
      `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
       values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
      [ann],
    );
    await db.query(
      `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, bank_name, test, status)
       values ($1, 'bank', 'test', 'ba_us', 'bank', '6789', 'Test Bank', true, 'active')`,
      [bex],
    );
    const stable = (await db.query("insert into member_stables (name, owner_id) values ('Ann Barn', $1) returning id", [ann])).rows[0].id;
    const otherStable = (await db.query("insert into member_stables (name, owner_id) values ('Ben Barn', $1) returning id", [ben])).rows[0].id;
    await db.query("insert into stable_memberships (stable_id, user_id, display_name, role) values ($1, $2, 'Ann', 'owner')", [stable, ann]);
    await db.query("insert into stable_memberships (stable_id, user_id, display_name, role) values ($1, $2, 'Ben', 'owner')", [otherStable, ben]);
    papered = (await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, dam_sire, ownership_status, registry, registration_number)
       values ($1, 'Papered Mare', 'Thoroughbred', 'mare', 2018, 'Real Sire', 'Real Dam', 'Real Damsire', 'registry_documented', 'JC', '12345678')
       returning id`,
      [ann],
    )).rows[0].id;
    secret = (await db.query(
      "insert into owner_horses (owner_id, name, sire, description) values ($1, 'Secret Colt', 'Hidden Sire', 'SECRET CARE NOTE') returning id",
      [ben],
    )).rows[0].id;
    await db.query(
      "insert into care_records (horse_id, author_id, kind, record_on, notes) values ($1, $2, 'shoeing', '2026-12-01', 'Reset fronts on file.')",
      [papered, ann],
    );
    await db.query(
      "insert into care_records (horse_id, author_id, kind, record_on, notes) values ($1, $2, 'exam', '2026-12-02', 'SECRET VET NOTE')",
      [secret, ben],
    );
    await db.query(
      "insert into owner_horse_records (horse_id, owner_id, race_date, track, race_name, finish, field_size, earnings_cents) values ($1, $2, '2026-11-02', 'Los Alamitos', 'On File Stake', 1, 8, 25000)",
      [papered, ann],
    );
    await db.query(
      "insert into member_horses (stable_id, inventory, tracking, created_by) values ($1, $2, '{}', $3)",
      [stable, JSON.stringify({ horseName: "Barn Mare", sire: "Barn Sire", dam: "Barn Dam" }), ann],
    );
    await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, status, number, total_cents, amount_paid_cents, bill_to)
       values ('stable', $1, 'stable', 'open', 'ANN-1', 5000, 0, '{"name":"Ada"}')`,
      [stable],
    );
    await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, status, number, total_cents, amount_paid_cents, bill_to)
       values ('stable', $1, 'stable', 'open', 'BEN-1', 777777, 0, '{"name":"Bea"}')`,
      [otherStable],
    );
    starId = (await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, location, region, season_year, fee_cents, published_at, pedigree)
       values ($1, 'Ann Archer', now(), 'published', 'Kentucky Star', 'thoroughbred', 'Lexington KY', 'US-KY', 2026, 400000, now(), '{"s":"Real Sire","d":"Star Dam","ds":"Star Damsire"}')
       returning id`,
      [ann],
    )).rows[0].id;
    await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, location, region, season_year, fee_cents, published_at)
       values ($1, 'Ann Archer', now(), 'published', 'Too Dear', 'thoroughbred', 'Lexington KY', 'US-KY', 2026, 2000000, now())`,
      [ann],
    );
    await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, location, region, season_year, published_at)
       values ($1, 'Ann Archer', now(), 'published', 'Ask Me', 'thoroughbred', 'Lexington KY', 'US-KY', 2026, now())`,
      [ann],
    );
    await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, location, region, season_year, fee_cents)
       values ($1, 'Ann Archer', now(), 'draft', 'Draft Star', 'thoroughbred', 'Lexington KY', 'US-KY', 2026, 100000)`,
      [ann],
    );
    token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
    admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
    bank = auth.createSession({ id: bex, username: "bex@example.test", displayName: "Bex Bank", role: "member", email: "bex@example.test" });
    guest = auth.createSession({ id: ada, username: "ada@example.test", displayName: "Ada Allow", role: "member", email: "ada@example.test" });
    boss = auth.createSession({ id: sue, username: "sue@example.test", displayName: "Sue Super", role: "superadmin", email: "sue@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    global.fetch = originalFetch;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
    delete process.env.STAYBLZ_AI_PRICE_CENTS;
    delete process.env.STAYBLZ_AI_INCLUDED_CREDITS;
    delete process.env.STAYBLZ_AI_OVERAGE_CENTS;
    for (const session of [token, other, admin, bank, guest, boss]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, { method = "GET", body, who = token } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const type = response.headers.get("content-type") || "";
    const data = type.includes("json") ? await response.json() : null;
    return { status: response.status, data };
  }

  function lastPrompt() {
    const sent = calls.at(-1);
    assert.ok(sent, "expected a model call");
    return { url: sent.url, system: sent.body.messages[0].content, facts: JSON.parse(sent.body.messages[1].content), model: sent.body.model };
  }

  test("Stayblz AI prices default to $19/month, 100 runs, and $0.25, and the key picks a provider", () => {
    assert.deepEqual(engine.stayblzAiPricing(), { priceCents: 1900, includedCredits: 100, overageCents: 25 });
    assert.equal(engine.money(1900), "$19");
    assert.equal(engine.money(25), "$0.25");
    const copy = engine.consentCopy();
    assert.match(copy, /\$19\/month/);
    assert.match(copy, /100 Stayblz AI runs/);
    assert.match(copy, /\$0\.25/);
    assert.match(copy, /Stayblz price/);
    assert.doesNotMatch(copy, /pass-through|openai|xai|grok|equibase/i);
    assert.match(engine.GUARDRAILS, /NEVER fabricate/);
    assert.match(engine.GUARDRAILS, /Registry papers on file/);
    assert.match(engine.GUARDRAILS, /Verified owner/);
    assert.match(engine.GUARDRAILS, /notChecked/);
    assert.match(engine.GUARDRAILS, /NEVER send/);
    const previous = process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
    process.env.XAI_API_KEY = "xai-test";
    const xai = engine.aiConnection();
    assert.equal(xai.baseUrl, "https://api.x.ai/v1");
    assert.equal(xai.model, "grok-3-mini");
    assert.equal(xai.source, "xai");
    delete process.env.XAI_API_KEY;
    process.env.OPENAI_API_KEY = "openai-test";
    const openai = engine.aiConnection();
    assert.equal(openai.baseUrl, "https://api.openai.com/v1");
    assert.equal(openai.model, "gpt-4o-mini");
    assert.equal(openai.source, "openai");
    delete process.env.OPENAI_API_KEY;
    process.env.STAYBLZ_AI_API_KEY = previous;
    process.env.STAYBLZ_AI_BASE_URL = "https://api.openai.com.evil.example/v1";
    const lookalike = engine.aiConnection();
    assert.equal(lookalike.model, "grok-3-mini");
    assert.notEqual(lookalike.model, "gpt-4o-mini");
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "gemini-3.8-flash";
    const geminiNamed = engine.aiConnection();
    assert.equal(geminiNamed.baseUrl, "https://api.x.ai/v1");
    assert.equal(geminiNamed.model, "grok-3-mini");
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    process.env.STAYBLZ_AI_PRICE_CENTS = "2500";
    process.env.STAYBLZ_AI_INCLUDED_CREDITS = "40";
    process.env.STAYBLZ_AI_OVERAGE_CENTS = "50";
    assert.deepEqual(engine.stayblzAiPricing(), { priceCents: 2500, includedCredits: 40, overageCents: 50 });
    delete process.env.STAYBLZ_AI_PRICE_CENTS;
    delete process.env.STAYBLZ_AI_INCLUDED_CREDITS;
    delete process.env.STAYBLZ_AI_OVERAGE_CENTS;
  });

  test("members use Stayblz AI with no card while Paid access is off", async () => {
    await db.query("update billing_settings set enforce_paywalls = false");
    const blocked = await call("/api/ai/status", { who: other });
    assert.equal(blocked.data.hasPaymentMethod, false);
    assert.equal(blocked.data.complimentary, false);
    assert.equal(blocked.data.hasAccess, true);
    assert.equal(blocked.data.hasConsent, true);
    scripted = { json: { answer: "Paywalls are off.", suggestedActions: [], notChecked: [] } };
    const run = await call("/api/ai/barn-copilot", { method: "POST", who: other, body: { question: "Who is in the barn?" } });
    assert.equal(run.status, 200, JSON.stringify(run.data));
    assert.equal(run.data.usage.overageCents, 0);
  });

  test("status shows the Stayblz price, and a missing card is 402", async () => {
    calls.length = 0;
    await db.query("update billing_settings set enforce_paywalls = true");
    const signedOut = await call("/api/ai/status", { who: "nope" });
    assert.equal(signedOut.status, 401);
    const open = await call("/api/ai/status");
    assert.equal(open.status, 200);
    assert.equal(open.data.priceCents, 1900);
    assert.equal(open.data.includedCredits, 100);
    assert.equal(open.data.overageCents, 25);
    assert.equal(open.data.complimentary, false);
    assert.equal(open.data.hasAccess, false);
    assert.equal(open.data.consented, false);
    assert.equal(open.data.hasConsent, false);
    assert.equal(open.data.creditsUsed, 0);
    assert.equal(open.data.creditsRemaining, 100);
    assert.equal(open.data.overageRuns, 0);
    assert.equal(open.data.overageCentsAccrued, 0);
    assert.equal(open.data.billingReturnPath, "/billing/methods?returnTo=/ai");
    assert.equal(open.data.aiConfigured, true);
    assert.equal(open.data.hasPaymentMethod, true);
    assert.match(open.data.consentText, /\$19\/month/);
    const blocked = await call("/api/ai/status", { who: other });
    assert.equal(blocked.data.hasPaymentMethod, false);
    assert.equal(blocked.data.complimentary, false);
    const refused = await call("/api/ai/consent", { method: "POST", who: other, body: { accepted: true } });
    assert.equal(refused.status, 402);
    assert.deepEqual(refused.data, {
      error: "Add a payment method to use Stayblz AI.",
      code: "PAYMENT_METHOD_REQUIRED",
      returnTo: "/billing/methods?returnTo=/ai",
    });
    const featureBlocked = await call("/api/ai/barn-copilot", { method: "POST", who: other, body: { question: "Who is in the barn?" } });
    assert.equal(featureBlocked.status, 402);
    assert.equal(featureBlocked.data.code, "PAYMENT_METHOD_REQUIRED");
    const needsYes = await call("/api/ai/consent", { method: "POST", body: {} });
    assert.equal(needsYes.status, 400);
    assert.equal(needsYes.data.code, "consent_required");
    const priced = await call("/api/ai/barn-copilot", { method: "POST", body: { question: "Who is in the barn?" } });
    assert.equal(priced.status, 402);
    assert.equal(priced.data.code, "CONSENT_REQUIRED");
    assert.equal(priced.data.priceCents, 1900);
    assert.equal(calls.length, 0);
    await db.query("update billing_settings set enforce_paywalls = false");
  });

  test("consent is stored at the Stayblz price, and a US bank unlocks it", async () => {
    await db.query("update billing_settings set enforce_paywalls = true");
    const accepted = await call("/api/ai/consent", { method: "POST", body: { accepted: true } });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
    assert.equal(accepted.data.consented, true);
    assert.equal(accepted.data.hasConsent, true);
    assert.equal(accepted.data.hasAccess, true);
    assert.equal(accepted.data.priceCents, 1900);
    assert.equal(accepted.data.includedCredits, 100);
    assert.equal(accepted.data.overageCents, 25);
    await call("/api/ai/consent", { method: "POST", body: { accepted: true } });
    const rows = await db.query(
      "select user_id, price_cents, included_credits, overage_cents, consent_text, ip_hash, user_agent from stayblz_ai_consents where user_id=$1 order by created_at",
      [ann],
    );
    assert.equal(rows.rows.length, 2);
    assert.equal(rows.rows[0].price_cents, 1900);
    assert.equal(rows.rows[0].included_credits, 100);
    assert.equal(rows.rows[0].overage_cents, 25);
    assert.match(rows.rows[0].consent_text, /\$19\/month/);
    assert.match(rows.rows[0].ip_hash, /^[a-f0-9]{64}$/);
    assert.equal(rows.rows[0].user_agent, "StayblzTest/1");
    const bankConsent = await call("/api/ai/consent", { method: "POST", who: bank, body: { accepted: true } });
    assert.equal(bankConsent.status, 200, JSON.stringify(bankConsent.data));
    assert.equal(bankConsent.data.hasAccess, true);
  });

  test("barn copilot uses this member's horses, care logs, and billing, and does not invent another barn", async () => {
    calls.length = 0;
    scripted = {
      json: {
        answer: "Papered Mare has Registry papers on file. The shoeing note is the only care log.",
        suggestedActions: [{ type: "open_horse", label: "Open the horse page", payload: { horseId: papered, horseName: "Papered Mare" } }],
        notChecked: ["workouts"],
      },
    };
    const result = await call("/api/ai/barn-copilot", { method: "POST", body: { question: "What care is on file for Papered Mare?", horseId: papered } });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.match(result.data.answer, /Registry papers on file/);
    assert.equal(result.data.suggestedActions[0].type, "open_horse");
    assert.equal(result.data.suggestedActions[0].label, "Open the horse page");
    assert.equal(result.data.suggestedActions[0].payload.horseId, papered);
    assert.ok(lastPrompt().facts.upcomingEntries);
    assert.ok(Array.isArray(lastPrompt().facts.openInvoices));
    assert.ok(result.data.notChecked.includes("workouts"));
    assert.ok(result.data.notChecked.includes("sales results"));
    assert.equal(result.data.usage.feature, "barn_copilot");
    assert.equal(result.data.usage.creditsUsedThisRun, 1);
    assert.equal(result.data.usage.overageCents, 0);
    assert.equal(result.data.usage.inputTokens, 11);
    assert.equal(result.data.usage.outputTokens, 7);
    assert.equal(result.data.usage.model, "grok-3-mini");
    const prompt = lastPrompt();
    assert.equal(prompt.url, "https://api.x.ai/v1/chat/completions");
    assert.equal(prompt.model, "grok-3-mini");
    assert.match(prompt.system, /NEVER fabricate/);
    assert.match(prompt.system, /Registry papers on file/);
    assert.match(prompt.system, /NEVER send/);
    assert.equal(prompt.facts.horses.length, 1);
    assert.equal(prompt.facts.horses[0].name, "Papered Mare");
    assert.equal(prompt.facts.horses[0].ownershipLabel, "Registry papers on file");
    assert.equal(prompt.facts.careLogs[0].notes, "Reset fronts on file.");
    assert.equal(prompt.facts.billingSummary.openInvoices, 1);
    assert.equal(prompt.facts.billingSummary.openBalanceCents, 5000);
    const raw = JSON.stringify(prompt.facts);
    assert.equal(raw.includes("Secret Colt"), false);
    assert.equal(raw.includes("SECRET"), false);
    assert.equal(raw.includes("777777"), false);
    assert.equal(raw.includes("Verified owner"), false);
    const missing = await call("/api/ai/barn-copilot", { method: "POST", body: { question: "Who?", horseId: secret } });
    assert.equal(missing.status, 404);
    assert.equal(missing.data.code, "horse_not_found");
  });

  test("sale hip, stallion match, and race briefing stay inside the facts on file", async () => {
    scripted = { json: { summary: "Hip as entered.", strengths: ["Named sire on the request"], riskFlags: ["No vet on the request"], notChecked: [] } };
    const hip = await call("/api/ai/sale-hip-analyze", {
      method: "POST",
      body: { hipNumber: "42", saleName: "Stayblz Sale", horseName: "Catalog Filly", sire: "Typed Sire", sex: "filly" },
    });
    assert.equal(hip.status, 200, JSON.stringify(hip.data));
    assert.equal(hip.data.summary, "Hip as entered.");
    assert.ok(hip.data.notChecked.includes("dam"));
    assert.ok(hip.data.notChecked.includes("vet"));
    assert.ok(hip.data.notChecked.includes("sales results"));
    const hipFacts = lastPrompt().facts.suppliedByMember;
    assert.equal(hipFacts.horseName, "Catalog Filly");
    assert.equal(hipFacts.dam, null);
    assert.equal(hip.data.usage.feature, "sale_hip_analyze");

    scripted = {
      json: {
        matches: [
          { stallionId: starId, stallionName: "Kentucky Star", fitScore: 82, reasoning: "Within the budget on file.", feeCents: 1 },
          { stallionId: "not-a-real-stallion", reason: "Invented." },
        ],
        reasoning: "Only Kentucky Star is on file inside the budget.",
        summary: "Only Kentucky Star is on file inside the budget.",
        notChecked: [],
      },
    };
    const match = await call("/api/ai/stallion-match", {
      method: "POST",
      body: { mareName: "Papered Mare", mareSire: "Real Sire", mareDamSire: "Real Damsire", maxStudFee: 5000, region: "US-KY", goals: "A dirt mare." },
    });
    assert.equal(match.status, 200, JSON.stringify(match.data));
    assert.equal(match.data.matches.length, 1);
    assert.equal(match.data.matches[0].stallionId, starId);
    assert.equal(match.data.matches[0].name, "Kentucky Star");
    assert.equal(match.data.matches[0].stallionName, "Kentucky Star");
    assert.equal(match.data.matches[0].feeCents, 400000);
    assert.equal(match.data.matches[0].studFee, 4000);
    assert.equal(match.data.matches[0].fitScore, 82);
    assert.match(match.data.matches[0].reasoning, /budget/);
    assert.match(match.data.reasoning, /Kentucky Star/);
    assert.match(match.data.summary, /Kentucky Star/);
    assert.ok(match.data.notChecked.includes("private stud fees"));
    assert.ok(match.data.notChecked.includes("stallions above the stud-fee budget"));
    assert.ok(match.data.notChecked.includes("a name that is not a published stallion on file"));
    const names = lastPrompt().facts.candidates.map((row) => row.name);
    assert.deepEqual(names, ["Kentucky Star"]);
    assert.equal(match.data.usage.feature, "stallion_match");

    scripted = { json: { headline: "Papered Mare, race 3.", briefing: "The only result on file is Los Alamitos.", angles: ["Finish on file"], notChecked: [] } };
    const race = await call("/api/ai/race-briefing", {
      method: "POST",
      body: { horseName: "Papered Mare", trackName: "Los Alamitos", raceDate: "2026-12-20", raceNumber: 3, mode: "pre_race", form: { program: "4" } },
    });
    assert.equal(race.status, 200, JSON.stringify(race.data));
    assert.equal(race.data.headline, "Papered Mare, race 3.");
    assert.deepEqual(race.data.angles, ["Finish on file"]);
    const raceFacts = lastPrompt().facts;
    assert.equal(raceFacts.mode, "pre_race");
    assert.equal(raceFacts.form.program, "4");
    assert.equal(raceFacts.recordsOnFile[0].earningsCents, 25000);
    assert.equal(JSON.stringify(raceFacts).includes("999999"), false);
    assert.equal(race.data.usage.feature, "race_briefing");

    scripted = { json: { headline: "Remington Park, race 1.", briefing: "Maiden Claiming is the race on the card.", angles: [], notChecked: [] } };
    const card = await call("/api/ai/race-briefing", {
      method: "POST",
      body: { trackName: "Remington Park", raceDate: "2026-12-18", raceNumber: 1, mode: "pre_race", form: { raceName: "Maiden Claiming" } },
    });
    assert.equal(card.status, 200, JSON.stringify(card.data));
    assert.equal(card.data.headline, "Remington Park, race 1.");
    assert.equal(card.data.briefing, "Maiden Claiming is the race on the card.");
    assert.equal(lastPrompt().facts.horseName, null);
    assert.equal(lastPrompt().facts.horseOnFile, null);
    assert.ok(card.data.notChecked.includes("no horse was named"));
    const tooLong = "x".repeat(81);
    const rejected = await call("/api/ai/race-briefing", {
      method: "POST",
      body: { horseName: tooLong, trackName: "Remington Park", raceDate: "2026-12-18", raceNumber: 1, mode: "pre_race" },
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.data.code, "race_required");
    assert.equal(lastPrompt().facts.horseName, null);
  });

  test("invoice draft is not saved or sent, and the listing uses the horse on file", async () => {
    const beforeCount = await db.query("select count(*)::int as n from billing_invoices");
    scripted = {
      json: {
        items: [
          { description: "Farrier reset", quantity: 1, unitPriceCents: 4000, category: "farrier" },
          { description: "Mystery", quantity: 1, unitPriceCents: 100, category: "made_up" },
        ],
        clientMessageDraft: "Draft only. Verified owner should look.",
        notChecked: [],
      },
    };
    const draft = await call("/api/ai/invoice-draft", {
      method: "POST",
      body: { note: "Farrier reset for Papered Mare, $40.", clientName: "Ada", horseName: "Papered Mare" },
    });
    assert.equal(draft.status, 200, JSON.stringify(draft.data));
    assert.equal(draft.data.requiresOwnerApproval, true);
    assert.equal(draft.data.items[0].unitPriceCents, 4000);
    assert.equal(draft.data.items[0].unitCents, 4000);
    assert.equal(draft.data.items[0].totalCents, 4000);
    assert.equal(draft.data.items[0].category, "farrier");
    assert.equal(draft.data.horseId, papered);
    assert.equal(draft.data.horseName, "Papered Mare");
    assert.equal(draft.data.sent, false);
    assert.equal(draft.data.items[1].category, "other");
    assert.match(draft.data.clientMessageDraft, /Registry papers on file/);
    assert.doesNotMatch(draft.data.clientMessageDraft, /Verified owner/i);
    assert.equal(draft.data.usage.feature, "invoice_draft");
    const afterCount = await db.query("select count(*)::int as n from billing_invoices");
    assert.equal(afterCount.rows[0].n, beforeCount.rows[0].n);
    const sent = await db.query("select count(*)::int as n from billing_charges");
    assert.equal(sent.rows[0].n, 0);

    scripted = { json: { title: "Papered Mare", body: "Registry papers on file. Earnings on file only.", highlights: ["Los Alamitos"], notChecked: [] } };
    const listing = await call("/api/ai/listing-writer", { method: "POST", body: { horseId: papered, format: "sale_listing" } });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    assert.equal(listing.data.title, "Papered Mare");
    assert.equal(listing.data.body.includes("Verified owner"), false);
    assert.deepEqual(listing.data.highlights, ["Los Alamitos"]);
    const listed = lastPrompt().facts;
    assert.equal(listed.format, "sale_listing");
    assert.equal(listed.onFile.name, "Papered Mare");
    assert.equal(listed.onFile.earningsCentsOnFile, 25000);
    assert.equal(listed.onFile.ownershipLabel, "Registry papers on file");
    assert.equal(listing.data.usage.feature, "listing_writer");
    const syndicate = await call("/api/ai/listing-writer", { method: "POST", body: { format: "syndicate_update", name: "Typed Yearling", sire: "Typed Sire" } });
    assert.equal(syndicate.status, 200, JSON.stringify(syndicate.data));
    assert.equal(lastPrompt().facts.enteredByMember.name, "Typed Yearling");
    assert.equal(lastPrompt().facts.onFile, null);
  });

  test("the 101st run in a month is a $0.25 Stayblz overage, and usage is split by feature", async () => {
    const soFar = await call("/api/ai/status");
    const need = 100 - soFar.data.creditsUsed;
    assert.equal(need > 0 && need < 100, true, `expected room under 100 credits, used ${soFar.data.creditsUsed}`);
    for (let i = 0; i < need; i += 1) {
      await db.query(
        `insert into stayblz_ai_usage_logs (user_id, feature, credits_used, overage_cents, input_tokens, output_tokens, model, status)
         values ($1, 'barn_copilot', 1, 0, 1, 1, 'grok-3-mini', 'succeeded')`,
        [ann],
      );
    }
    await db.query(
      `insert into stayblz_ai_usage_logs (user_id, feature, credits_used, overage_cents, input_tokens, output_tokens, model, status, created_at)
       values ($1, 'barn_copilot', 1, 0, 1, 1, 'grok-3-mini', 'succeeded', now() - interval '40 days')`,
      [ann],
    );
    const before = await call("/api/ai/status");
    assert.equal(before.data.creditsUsed, 100);
    assert.equal(before.data.creditsRemaining, 0);
    assert.equal(before.data.overageRuns, 0);
    scripted = { json: { summary: "Still only the typed hip.", strengths: [], riskFlags: [], notChecked: [] } };
    const extra = await call("/api/ai/sale-hip-analyze", { method: "POST", body: { horseName: "Catalog Filly", hipNumber: "42" } });
    assert.equal(extra.status, 200, JSON.stringify(extra.data));
    assert.equal(extra.data.usage.overageCents, 25);
    assert.equal(extra.data.usage.creditsUsed, 101);
    assert.equal(extra.data.usage.creditsRemaining, 0);
    assert.equal(extra.data.usage.overageRuns, 1);
    assert.equal(extra.data.usage.overageCentsAccrued, 25);
    const usage = await call("/api/ai/usage");
    assert.equal(usage.status, 200, JSON.stringify(usage.data));
    assert.equal(usage.data.creditsUsed, 101);
    assert.equal(usage.data.overageCentsAccrued, 25);
    const sale = usage.data.byFeature.find((row) => row.feature === "sale_hip_analyze");
    assert.ok(sale.runs >= 2);
    assert.equal(usage.data.platform, undefined);
    const statusAfter = await call("/api/ai/status");
    assert.equal(statusAfter.status, 200, JSON.stringify(statusAfter.data));
    assert.ok(Array.isArray(statusAfter.data.usage.byFeature));
    assert.ok(statusAfter.data.usage.byFeature.some((row) => row.feature === "sale_hip_analyze" && row.runs >= 2));
    const staff = await call("/api/ai/usage", { who: admin });
    assert.equal(staff.status, 200, JSON.stringify(staff.data));
    assert.ok(staff.data.platform.accounts >= 1);
    assert.ok(staff.data.platform.runs >= 101);
    assert.ok(staff.data.platform.byFeature.some((row) => row.feature === "sale_hip_analyze"));
  });

  test("admins and the allowlist are complimentary and are not billed an overage", async () => {
    for (let i = 0; i < 100; i += 1) {
      await db.query(
        `insert into stayblz_ai_usage_logs (user_id, feature, credits_used, overage_cents, input_tokens, output_tokens, model, status)
         values ($1, 'listing_writer', 1, 0, 0, 0, 'grok-3-mini', 'succeeded')`,
        [jay],
      );
    }
    const status = await call("/api/ai/status", { who: admin });
    assert.equal(status.data.complimentary, true);
    assert.equal(status.data.hasAccess, true);
    assert.equal(status.data.consented, true);
    assert.equal(status.data.hasConsent, true);
    assert.equal(status.data.hasPaymentMethod, false);
    assert.equal(status.data.creditsRemaining, null);
    assert.equal(status.data.creditsUsed, 100);
    scripted = { json: { answer: "Complimentary.", suggestedActions: [], notChecked: [] } };
    const run = await call("/api/ai/barn-copilot", { method: "POST", who: admin, body: { question: "Anything on my account?" } });
    assert.equal(run.status, 200, JSON.stringify(run.data));
    assert.equal(run.data.usage.overageCents, 0);
    assert.equal(run.data.usage.overageRuns, 0);
    const bossStatus = await call("/api/ai/status", { who: boss });
    assert.equal(bossStatus.data.complimentary, true);
    assert.equal(bossStatus.data.hasAccess, true);
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "someone@example.test, Ada@Example.test";
    const allow = await call("/api/ai/status", { who: guest });
    assert.equal(allow.data.complimentary, true);
    assert.equal(allow.data.hasAccess, true);
    const allowRun = await call("/api/ai/barn-copilot", { method: "POST", who: guest, body: { question: "Is my access complimentary?" } });
    assert.equal(allowRun.status, 200, JSON.stringify(allowRun.data));
    assert.equal(allowRun.data.usage.overageCents, 0);
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("a missing key is 503 and does not invent an answer", async () => {
    const before = calls.length;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const status = await call("/api/ai/status");
    assert.equal(status.data.aiConfigured, false);
    assert.equal(status.data.hasAccess, true);
    scripted = { json: { answer: "This must not be returned." } };
    const run = await call("/api/ai/barn-copilot", { method: "POST", body: { question: "Say something." } });
    assert.equal(run.status, 503);
    assert.equal(run.data.code, "ai_not_configured");
    assert.equal(JSON.stringify(run.data).includes("This must not be returned"), false);
    assert.equal(calls.length, before);
    process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
    scripted = { httpStatus: 500 };
    const down = await call("/api/ai/barn-copilot", { method: "POST", body: { question: "Try again." } });
    assert.equal(down.status, 503);
    assert.equal(down.data.code, "ai_unavailable");
    scripted = { json: { answer: "Back." } };
  });

  test("a missing migration is 503 and status does not 500", async () => {
    await db.query("drop table stayblz_ai_usage_logs, stayblz_ai_consents");
    const status = await call("/api/ai/status");
    assert.equal(status.status, 200);
    assert.equal(status.data.available, false);
    assert.equal(status.data.hasAccess, false);
    assert.equal(status.data.priceCents, 1900);
    assert.equal(status.data.includedCredits, 100);
    assert.equal(status.data.overageCents, 25);
    const consent = await call("/api/ai/consent", { method: "POST", body: { accepted: true } });
    assert.equal(consent.status, 503);
    assert.equal(consent.data.code, "stayblz_ai_unavailable");
    const usage = await call("/api/ai/usage");
    assert.equal(usage.status, 503);
    assert.equal(usage.data.code, "stayblz_ai_unavailable");
    const run = await call("/api/ai/listing-writer", { method: "POST", body: { format: "share_post", horseId: papered } });
    assert.equal(run.status, 503);
    assert.equal(run.data.code, "stayblz_ai_unavailable");
    assert.notEqual(run.status, 500);
  });
});
