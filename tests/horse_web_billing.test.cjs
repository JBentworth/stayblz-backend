const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.STAYBLZ_AI_WEB_SEARCH = "on";
process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
process.env.GEMINI_API_KEY = "test-gemini-key";
process.env.GEMINI_MODEL = "gemini-3.8-flash";
process.env.HORSE_WEB_ENRICH_TIMEOUT_MS = "5000";
delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
delete process.env.HORSE_WEB_LOOKUP_PRICE_CENTS;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { searchPublicHorseProfile, resetHorseWebSpendForTests } = require("../dist/lib/horseWebEnrich");
const { resetAuthLimits } = require("../dist/middleware/authLimits");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const cam = "c3333333-3333-4333-8333-333333333333";

function geminiBody(profile) {
  return {
    candidates: [{ content: { parts: [{ text: JSON.stringify(profile) }] }, groundingMetadata: { groundingChunks: [] } }],
  };
}

const webProfile = {
  breed: "Quarter Horse",
  sire: "Web Sire",
  breeder: "Web Ranch",
  sources: ["Equibase"],
};

describe("horse web lookup billing", { concurrency: 1 }, () => {
  let database;
  let db;
  let server;
  let origin;
  let owner;
  let payer;
  let guest;
  let stableId;
  let annHorse;
  let benHorse;
  const originalFetch = global.fetch;
  let calls = [];

  const originalWarn = console.warn;

  before(async () => {
    console.warn = () => {};
    global.fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.hostname === "127.0.0.1" || target.hostname === "localhost") return originalFetch(url, init);
      calls.push(target.hostname);
      if (target.hostname === "generativelanguage.googleapis.com") {
        assert.equal(target.search, "");
        assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
        return new Response(JSON.stringify(geminiBody(webProfile)), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error("unexpected host " + target.hostname);
    };
    database = await installDatabase(supabase);
    db = database.db;
    for (const [id, email, first, last] of [
      [ann, "ann@example.test", "Ann", "Archer"],
      [ben, "ben@example.test", "Ben", "Bishop"],
      [cam, "cam@example.test", "Cam", "Complimentary"],
    ]) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
    }
    stableId = (await db.query("insert into member_stables (name, owner_id) values ('Ben Barn', $1) returning id", [ben])).rows[0].id;
    await db.query("insert into stable_memberships (stable_id, user_id, display_name, role) values ($1, $2, 'Ben Bishop', 'owner')", [stableId, ben]);
    await db.query(
      `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
       values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
      [ben],
    );
    await db.query(
      `insert into racing_horses (name, country, foaled_year, sex, color, sire, dam, dam_sire, breed)
       values ('Capped Filly', 'US', 2020, 'filly', 'bay', 'Stay Sire', 'Stay Dam', '', 'quarter_horse')`,
    );
    annHorse = (await db.query("insert into owner_horses (owner_id, name, breed) values ($1, 'Ann Filly', 'Quarter Horse') returning id", [ann])).rows[0].id;
    benHorse = (await db.query("insert into owner_horses (owner_id, name, breed, sire) values ($1, 'Ben Colt', 'Quarter Horse', 'Typed Sire') returning id", [ben])).rows[0].id;
    owner = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    payer = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
    guest = auth.createSession({ id: cam, username: "cam@example.test", displayName: "Cam Complimentary", role: "member", email: "cam@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    console.warn = originalWarn;
    global.fetch = originalFetch;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.HORSE_WEB_ENRICH_TIMEOUT_MS;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
    delete process.env.HORSE_WEB_USER_DAILY_CAP;
    delete process.env.HORSE_WEB_GEMINI_DAILY_CAP;
    delete process.env.HORSE_WEB_XAI_DAILY_CAP;
    resetHorseWebSpendForTests();
    for (const session of [owner, payer, guest]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  function reset(next = {}) {
    resetHorseWebSpendForTests();
    calls = [];
    webProfile.breeder = next.breeder ?? "Web Ranch";
    delete process.env.HORSE_WEB_GEMINI_DAILY_CAP;
    delete process.env.HORSE_WEB_XAI_DAILY_CAP;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  }

  async function post(path, who, body, headers = {}) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, data: await response.json() };
  }

  async function charges() {
    const { rows } = await db.query("select user_id, stable_id, horse_name, provider, price_cents, billed_cents from horse_web_lookup_charges order by created_at");
    return rows;
  }

  test("a cache hit is free and does not ask for a card or consent", async () => {
    reset({ breeder: "Cached Ranch" });
    const primed = await searchPublicHorseProfile({ name: "Cache Filly", breed: "Quarter Horse" });
    assert.equal(primed.used, true);
    assert.equal(calls.length, 1);
    const lookup = await post("/api/horses/lookup-public", owner, { name: "Cache Filly", breed: "Quarter Horse" });
    assert.equal(lookup.status, 200, JSON.stringify(lookup.data));
    assert.equal(lookup.data.breeder, "Cached Ranch");
    assert.deepEqual(lookup.data.webLookupBilling, { billed: false, priceCents: 10, cached: true, complimentary: false });
    assert.equal(calls.length, 1);
    assert.equal((await charges()).length, 0);
  });

  test("an uncached live lookup without a payment method is 402 and does not call the web", async () => {
    reset();
    const lookup = await post("/api/horses/lookup-public", owner, { name: "Unpaid Colt" });
    assert.equal(lookup.status, 402, JSON.stringify(lookup.data));
    assert.equal(lookup.data.code, "PAYMENT_METHOD_REQUIRED");
    assert.equal(lookup.data.returnTo, "/billing/methods?returnTo=/community/horses");
    assert.equal(lookup.data.billingMethodsPath, "/billing/methods");
    assert.equal(lookup.data.featureKey, "horse_web_lookup");
    assert.equal(lookup.data.priceCents, 10);
    assert.equal(lookup.data.priceSummary, "Stayblz Horse Web Lookup — $0.10 per live web lookup");
    assert.equal(/pass-through/i.test(JSON.stringify(lookup.data)), false);
    assert.equal(calls.length, 0);
    assert.equal((await charges()).length, 0);

    const saved = await post("/api/workspace/billing/feature-consents", owner, {
      featureKey: "horse_web_lookup",
      accepted: true,
      termsVersion: lookup.data.termsVersion,
    }, { "user-agent": "StayblzTest/1.0" });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    assert.equal(saved.data.priceCents, 10);
    assert.equal(saved.data.stableId, null);
    const row = await db.query("select price_summary, price_cents, billing_unit, user_agent, ip_address, stable_id from paid_feature_consents where user_id=$1", [ann]);
    assert.equal(row.rows[0].price_summary, "Stayblz Horse Web Lookup — $0.10 per live web lookup");
    assert.equal(row.rows[0].price_cents, 10);
    assert.equal(row.rows[0].billing_unit, "per_lookup");
    assert.equal(row.rows[0].user_agent, "StayblzTest/1.0");
    assert.ok(row.rows[0].ip_address);
    assert.equal(row.rows[0].stable_id, null);
    const still = await post("/api/horses/lookup-public", owner, { name: "Unpaid Filly" });
    assert.equal(still.status, 402, JSON.stringify(still.data));
    assert.equal(still.data.code, "PAYMENT_METHOD_REQUIRED");
    assert.equal(calls.length, 0);
  });

  test("an uncached live lookup with a card and no consent returns the $0.10 approval", async () => {
    reset();
    const listed = await fetch(origin + "/api/workspace/billing/feature-consents", {
      headers: { Authorization: "Bearer " + payer, "X-Stayblz-Stable": stableId },
    });
    const catalog = await listed.json();
    const feature = catalog.features.find((item) => item.featureKey === "horse_web_lookup");
    assert.equal(feature.priceCents, 10);
    assert.equal(feature.priceSummary, "Stayblz Horse Web Lookup — $0.10 per live web lookup");
    assert.equal(feature.billingUnit, "per_lookup");
    assert.equal(feature.approved, false);
    const lookup = await post("/api/horses/lookup-public", payer, { name: "Consent Colt" }, { "X-Stayblz-Stable": stableId });
    assert.equal(lookup.status, 402, JSON.stringify(lookup.data));
    assert.equal(lookup.data.code, "FEATURE_CONSENT_REQUIRED");
    assert.equal(lookup.data.priceCents, 10);
    assert.equal(lookup.data.priceSummary, "Stayblz Horse Web Lookup — $0.10 per live web lookup");
    assert.equal(lookup.data.featureKey, "horse_web_lookup");
    assert.equal(lookup.data.termsVersion, feature.termsVersion);
    assert.match(lookup.data.error, /\$0\.10 per live web lookup/);
    assert.equal(/pass-through/i.test(JSON.stringify(lookup.data)), false);
    assert.equal(calls.length, 0);
    assert.equal((await charges()).length, 0);
  });

  test("consent plus a payment method runs one live lookup and records 10 cents", async () => {
    reset({ breeder: "Billed Ranch" });
    const listed = await fetch(origin + "/api/workspace/billing/feature-consents", {
      headers: { Authorization: "Bearer " + payer, "X-Stayblz-Stable": stableId },
    });
    const feature = (await listed.json()).features.find((item) => item.featureKey === "horse_web_lookup");
    const saved = await post("/api/workspace/billing/feature-consents", payer, {
      featureKey: "horse_web_lookup",
      accepted: true,
      termsVersion: feature.termsVersion,
    }, { "X-Stayblz-Stable": stableId, "user-agent": "StayblzPayer/1.0" });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    assert.equal(saved.data.priceCents, 10);
    assert.equal(saved.data.stableId, stableId);
    const lookup = await post("/api/horses/lookup-public", payer, { name: "Billed Filly", breed: "Quarter Horse" }, { "X-Stayblz-Stable": stableId });
    assert.equal(lookup.status, 200, JSON.stringify(lookup.data));
    assert.equal(lookup.data.breeder, "Billed Ranch");
    assert.equal(lookup.data.searchSource, "gemini");
    assert.deepEqual(lookup.data.webLookupBilling, { billed: true, priceCents: 10, cached: false, complimentary: false });
    assert.equal(calls.length, 1);
    const rows = await charges();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, ben);
    assert.equal(rows[0].stable_id, stableId);
    assert.equal(rows[0].horse_name, "Billed Filly");
    assert.equal(rows[0].provider, "gemini");
    assert.equal(rows[0].price_cents, 10);
    assert.equal(rows[0].billed_cents, 10);
    const again = await post("/api/horses/lookup-public", payer, { name: "Billed Filly", breed: "Quarter Horse" }, { "X-Stayblz-Stable": stableId });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.deepEqual(again.data.webLookupBilling, { billed: false, priceCents: 10, cached: true, complimentary: false });
    assert.equal(calls.length, 1);
    assert.equal((await charges()).length, 1);
  });

  test("a complimentary email skips the card and the approval and is not billed", async () => {
    reset({ breeder: "Guest Ranch" });
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    const lookup = await post("/api/horses/lookup-public", guest, { name: "Guest Filly" });
    assert.equal(lookup.status, 200, JSON.stringify(lookup.data));
    assert.equal(lookup.data.breeder, "Guest Ranch");
    assert.deepEqual(lookup.data.webLookupBilling, { billed: false, priceCents: 10, cached: false, complimentary: true });
    assert.equal(calls.length, 1);
    const rows = await charges();
    assert.equal(rows.length, 1);
    assert.equal(rows.some((row) => row.user_id === cam), false);
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("a provider cap returns Stayblz records without a card and without a charge", async () => {
    reset();
    process.env.HORSE_WEB_GEMINI_DAILY_CAP = "0";
    process.env.HORSE_WEB_XAI_DAILY_CAP = "0";
    const lookup = await post("/api/horses/lookup-public", owner, { name: "Capped Filly" });
    assert.equal(lookup.status, 200, JSON.stringify(lookup.data));
    assert.equal(lookup.data.profileFields.sire, "Stay Sire");
    assert.equal(lookup.data.liveWebSkipped, "provider_daily_cap");
    assert.equal(lookup.data.webLookupBilling.billed, false);
    assert.equal(lookup.data.webLookupBilling.priceCents, 10);
    assert.equal(calls.length, 0);
    assert.equal((await charges()).length, 1);
  });

  test("Fill from public info asks before a live call and does not change the horse", async () => {
    reset();
    const before = await db.query("select sire, description from owner_horses where id=$1", [annHorse]);
    const preview = await post(`/api/horses/${annHorse}/public-facts`, owner, {});
    assert.equal(preview.status, 402, JSON.stringify(preview.data));
    assert.equal(preview.data.code, "PAYMENT_METHOD_REQUIRED");
    assert.equal(preview.data.returnTo, `/billing/methods?returnTo=/community/horses/${annHorse}`);
    assert.equal(preview.data.priceCents, 10);
    assert.equal(calls.length, 0);
    const afterRow = await db.query("select sire, description from owner_horses where id=$1", [annHorse]);
    assert.deepEqual(afterRow.rows, before.rows);
    const billed = await post(`/api/horses/${benHorse}/public-facts`, payer, {}, { "X-Stayblz-Stable": stableId });
    assert.equal(billed.status, 200, JSON.stringify(billed.data));
    assert.equal(billed.data.saved, false);
    assert.equal(billed.data.webLookupBilling.billed, true);
    assert.equal(billed.data.webLookupBilling.priceCents, 10);
    assert.equal(billed.data.webLookupBilling.cached, false);
    assert.equal(calls.length, 1);
    const rows = await charges();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].billed_cents, 10);
    assert.equal(rows[1].horse_name, "Ben Colt");
    const kept = await db.query("select sire from owner_horses where id=$1", [benHorse]);
    assert.equal(kept.rows[0].sire, "Typed Sire");
  });

  test("an allowlisted lookup-public user is not asked for a card and is not charged", async () => {
    reset({ breeder: "Smoke Ranch" });
    resetAuthLimits();
    delete process.env.BILLING_EXEMPT_EMAILS;
    const smoke = auth.createSession({
      id: ann,
      username: "ann@example.test",
      displayName: "Ann Archer",
      role: "member",
      email: "JASON.BERRY208@MAIL.GROKBOT.COM",
    });
    const before = (await charges()).length;
    const lookup = await post("/api/horses/lookup-public", smoke, { name: "Smoke Filly" });
    auth.destroySession(smoke);
    assert.equal(lookup.status, 200, JSON.stringify(lookup.data));
    assert.equal(lookup.data.webLookupBilling.billed, false);
    assert.equal((await charges()).length, before);

    const unpaidLookup = await post("/api/horses/lookup-public", owner, { name: "Still Unpaid Colt" });
    assert.equal(unpaidLookup.status, 402, JSON.stringify(unpaidLookup.data));
    assert.equal(unpaidLookup.data.code, "PAYMENT_METHOD_REQUIRED");

    process.env.BILLING_EXEMPT_EMAILS = "";
    const empty = auth.createSession({
      id: ann,
      username: "ann@example.test",
      displayName: "Ann Archer",
      role: "member",
      email: "jason.berry208@mail.grokbot.com",
    });
    const blocked = await post("/api/horses/lookup-public", empty, { name: "Empty Allowlist Colt" });
    auth.destroySession(empty);
    assert.equal(blocked.status, 402, JSON.stringify(blocked.data));

    process.env.BILLING_EXEMPT_EMAILS = "@mail.grokbot.com,mail.grokbot.com,jason.berry208";
    const domain = auth.createSession({
      id: ann,
      username: "ann@example.test",
      displayName: "Ann Archer",
      role: "member",
      email: "jason.berry208@mail.grokbot.com",
    });
    const domainBlocked = await post("/api/horses/lookup-public", domain, { name: "Domain Allowlist Colt" });
    auth.destroySession(domain);
    assert.equal(domainBlocked.status, 402, JSON.stringify(domainBlocked.data));
    delete process.env.BILLING_EXEMPT_EMAILS;
  });
});
