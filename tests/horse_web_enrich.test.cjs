const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { resetHorseWebSpendForTests } = require("../dist/lib/horseWebEnrich");
const { resetAuthLimits } = require("../dist/middleware/authLimits");

const ann = "a1111111-1111-4111-8111-111111111111";
const jay = "c3333333-3333-4333-8333-333333333333";

const poolboy = {
  breed: "Quarter Horse",
  sex: "Gelding",
  color: "Bay",
  foalingDate: "2016-03-12",
  foalingYear: 2016,
  foaledIn: "Wyoming, USA",
  breeder: "KCross Ranch",
  equibaseRefNo: "1234567",
  sire: "Pool Sire",
  dam: "Pool Dam",
  damSire: "Pool Damsire",
  owner: "KCross Owner",
  trainer: "Pat Trainer",
  jockey: "Jo Rider",
  careerStarts: 18,
  careerWins: 6,
  careerSeconds: 4,
  careerThirds: 2,
  careerEarnings: "$84,200",
  peakSpeedFigure: "92",
  seasonSummary: "Won a Los Alamitos allowance.",
  raceHistory: [{ date: "2026-10-04", track: "Los Alamitos", race: "Poolboy Stake", finish: 1, speedFigure: "92", chartUrl: "https://www.equibase.com/static/chart/example.html" }],
  suggestedBio: "KCross Poolboy is a Wyoming-bred Quarter Horse gelding.",
  referenceLinks: [{ label: "Equibase profile", url: "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1234567" }],
  sources: ["Equibase public horse profile"],
};

describe("horse public web enrichment", { concurrency: 1 }, () => {
  let database, db, server, origin, owner, admin;
  const originalFetch = global.fetch;
  let searchMode = "ok";

  before(async () => {
    process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    process.env.STAYBLZ_AI_WEB_SEARCH = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "ann@example.test";
    process.env.HORSE_WEB_ENRICH_TIMEOUT_MS = "80";
    global.fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.hostname === "127.0.0.1" || target.hostname === "localhost") return originalFetch(url, init);
      if (target.hostname === "api.x.ai" && target.pathname === "/v1/responses") {
        if (searchMode === "payment") {
          return new Response(JSON.stringify({ error: { message: "payment required" } }), { status: 402, headers: { "content-type": "application/json" } });
        }
        if (searchMode === "timeout") {
          await new Promise((_, reject) => {
            init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
          });
        }
        if (searchMode === "invalid") {
          return new Response(JSON.stringify({ output_text: "not json" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        const body = JSON.parse(init.body);
        assert.equal(body.tools[0].type, "web_search");
        assert.equal(body.tools[0].filters, undefined);
        assert.match(body.input, /KCross Poolboy|Preview Filly|Typed Poolboy/);
        assert.match(body.input, /Do not invent/);
        return new Response(JSON.stringify({ output_text: JSON.stringify(poolboy) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ title: "KCross Poolboy", body: "Public facts only.", highlights: [], notChecked: [] }) } }],
          usage: { prompt_tokens: 8, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    database = await installDatabase(supabase);
    db = database.db;
    for (const [id, email, first, last] of [
      [ann, "ann@example.test", "Ann", "Archer"],
      [jay, "jay@example.test", "Jay", "Admin"],
    ]) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
    }
    await db.query(
      `insert into racing_horses (name, country, foaled_year, sex, color, sire, dam, dam_sire, breed)
       values ('KCross Poolboy', 'US', 2016, 'gelding', '', 'Stored Sire', 'Stored Dam', '', 'quarter_horse')`,
    );
    owner = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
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
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
    delete process.env.HORSE_WEB_ENRICH_TIMEOUT_MS;
    for (const session of [owner, admin]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, { method = "POST", body, who = owner } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: who ? { Authorization: "Bearer " + who, "Content-Type": "application/json" } : { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json() };
  }

  test("lookup-public is signed-in, free, and merges stored facts with KCross Poolboy web details", async () => {
    const signedOut = await call("/api/horses/lookup-public", { body: { name: "KCross Poolboy" }, who: null });
    assert.equal(signedOut.status, 401);
    searchMode = "ok";
    const lookup = await call("/api/horses/lookup-public", { body: { name: "KCross Poolboy", breed: "Quarter Horse" } });
    assert.equal(lookup.status, 200, JSON.stringify(lookup.data));
    assert.equal(lookup.data.horseName, "KCross Poolboy");
    assert.equal(lookup.data.matched, true);
    assert.equal(lookup.data.profileFields.sire, "Stored Sire");
    assert.equal(lookup.data.profileFields.dam, "Stored Dam");
    assert.equal(lookup.data.profileFields.sex, "gelding");
    assert.equal(lookup.data.profileFields.color, "Bay");
    assert.equal(lookup.data.profileFields.damSire, "Pool Damsire");
    assert.equal(lookup.data.profileFields.stateBred, "WY");
    assert.equal(lookup.data.breeder, "KCross Ranch");
    assert.equal(lookup.data.foaledIn, "Wyoming, USA");
    assert.equal(lookup.data.careerEarnings, "$84,200");
    assert.equal(lookup.data.peakSpeedFigure, "92");
    const chartHost = new URL(lookup.data.raceHistory[0].chartUrl).hostname;
    const linkHost = new URL(lookup.data.referenceLinks[0].url).hostname;
    assert.equal(chartHost === "equibase.com" || chartHost.endsWith(".equibase.com"), true);
    assert.equal(linkHost === "equibase.com" || linkHost.endsWith(".equibase.com"), true);
    assert.match(lookup.data.suggestedBio, /Wyoming-bred/);
    const usage = await db.query("select count(*)::int as n from stayblz_ai_usage_logs");
    assert.equal(usage.rows[0].n, 0);
  });

  test("a transient lookup-public failure is not reported as no public records", async () => {
    searchMode = "timeout";
    resetHorseWebSpendForTests();
    const timed = await call("/api/horses/lookup-public", { body: { name: "Unknown Transient Horse", sire: "Hennesey" } });
    assert.equal(timed.status, 200, JSON.stringify(timed.data));
    assert.equal(timed.data.matched, false);
    assert.equal(timed.data.transient, true);
    assert.equal(timed.data.lookupStatus, "unavailable");
    assert.equal(timed.data.code, "live_lookup_unavailable");
    assert.equal(timed.data.liveLookupUnavailable, true);
    assert.equal(timed.data.source, "none");
    searchMode = "ok";
    resetHorseWebSpendForTests();
  });

  test("lookup-public 402 falls back to stored facts and does not cache the miss", async () => {
    searchMode = "payment";
    resetHorseWebSpendForTests();
    resetAuthLimits();
    const stored = await call("/api/horses/lookup-public", { body: { name: "KCross Poolboy" } });
    assert.equal(stored.status, 200, JSON.stringify(stored.data));
    assert.equal(stored.data.matched, true);
    assert.equal(stored.data.profileFields.sire, "Stored Sire");
    assert.equal(stored.data.liveLookupUnavailable, true);
    assert.equal(stored.data.source, "stayblz_records");
    assert.equal(stored.data.providerFailures.some((row) => row.code === "provider_payment_required"), true);
    const empty = await call("/api/horses/lookup-public", { body: { name: "Unknown Payment Horse" } });
    assert.equal(empty.status, 200, JSON.stringify(empty.data));
    assert.equal(empty.data.matched, false);
    assert.equal(empty.data.code, "live_lookup_unavailable");
    assert.equal(empty.data.liveLookupUnavailable, true);
    searchMode = "ok";
    resetHorseWebSpendForTests();
    const again = await call("/api/horses/lookup-public", { body: { name: "Unknown Payment Horse" } });
    assert.equal(again.data.matched, false);
    assert.notEqual(again.data.lookupStatus, "found");
  });

  test("a timed-out or invalid web search falls back to Stayblz database facts", async () => {
    searchMode = "timeout";
    resetHorseWebSpendForTests();
    const timed = await call("/api/horses/lookup-public", { body: { name: "KCross Poolboy" } });
    assert.equal(timed.status, 200, JSON.stringify(timed.data));
    assert.equal(timed.data.profileFields.sire, "Stored Sire");
    assert.equal(timed.data.breeder, null);
    searchMode = "invalid";
    resetHorseWebSpendForTests();
    const invalid = await call("/api/horses/lookup-public", { body: { name: "KCross Poolboy" } });
    assert.equal(invalid.status, 200, JSON.stringify(invalid.data));
    assert.equal(invalid.data.profileFields.dam, "Stored Dam");
    assert.equal(invalid.data.suggestedBio, null);
    searchMode = "ok";
    resetHorseWebSpendForTests();
  });

  test("creating a horse fills blanks and never overwrites a typed sire", async () => {
    searchMode = "ok";
    const created = await call("/api/community/horses", { body: { name: "KCross Poolboy", breed: "Quarter Horse" } });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const stored = await db.query("select sire, dam, sex, color, dam_sire, trainer, description, state_bred from owner_horses where id=$1", [created.data.horse.id]);
    assert.equal(stored.rows[0].sire, "Stored Sire");
    assert.equal(stored.rows[0].sex, "gelding");
    assert.equal(stored.rows[0].color, "Bay");
    assert.match(stored.rows[0].description, /KCross Ranch/);

    const typed = await call("/api/community/horses", { body: { name: "Typed Poolboy", breed: "Quarter Horse", sire: "Owner Sire" } });
    assert.equal(typed.status, 201, JSON.stringify(typed.data));
    const kept = await db.query("select sire, dam from owner_horses where id=$1", [typed.data.horse.id]);
    assert.equal(kept.rows[0].sire, "Owner Sire");
    assert.equal(kept.rows[0].dam, "Pool Dam");

    const opted = await call("/api/community/horses", { body: { name: "KCross Poolboy", breed: "Quarter Horse", autoEnrich: false } });
    assert.equal(opted.status, 201, JSON.stringify(opted.data));
    const blank = await db.query("select sire, color from owner_horses where id=$1", [opted.data.horse.id]);
    assert.equal(blank.rows[0].sire, "");
    assert.equal(blank.rows[0].color, "");
  });

  test("saving a horse persists the registration number", async () => {
    const created = await call("/api/community/horses", {
      body: {
        name: "Bundle Doe",
        breed: "Quarter Horse",
        sire: "Hennessy",
        dam: "Oh Whatta Knockout",
        registrationNumber: "4847210",
        autoEnrich: false,
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data.horse.registrationNumber, "4847210");
    const stored = await db.query("select registration_number from owner_horses where id=$1", [created.data.horse.id]);
    assert.equal(stored.rows[0].registration_number, "4847210");
    const patched = await call(`/api/community/horses/${created.data.horse.id}`, {
      method: "PATCH",
      body: {
        name: "Bundle Doe",
        breed: "Quarter Horse",
        sire: "Hennessy",
        dam: "Oh Whatta Knockout",
        registrationNumber: "4847210",
        status: "breeding",
        visibility: "inherit",
      },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));
    assert.equal(patched.data.horse.registrationNumber, "4847210");
  });

  test("Fill from public info includes the richer web fields, and listing drafts stay on stored facts", async () => {
    searchMode = "ok";
    const horseId = (await db.query(
      `insert into owner_horses (owner_id, name, breed) values ($1, 'KCross Poolboy', 'Quarter Horse') returning id`,
      [ann],
    )).rows[0].id;
    const preview = await call(`/api/horses/${horseId}/public-facts`);
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(preview.data.saved, false);
    assert.equal(preview.data.breeder, "KCross Ranch");
    assert.equal(preview.data.foalingDate, "2016-03-12");
    assert.equal(preview.data.referenceLinks[0].label, "Equibase profile");
    const memberships = await db.query("select count(*)::int as n from stable_memberships");
    assert.equal(memberships.rows[0].n, 0);
    const listing = await call("/api/ai/listing", { who: admin, body: { horseId, kind: "listing", stableId: null, stable: "" } });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    assert.equal(listing.data.breeder, null);
    assert.match(String(listing.data.body ?? listing.data.description ?? ""), /KCross Poolboy/);
    assert.doesNotMatch(String(listing.data.body ?? ""), /KCross Ranch/);
  });
});
