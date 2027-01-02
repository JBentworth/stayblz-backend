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
process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "ann@example.test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { searchPublicHorseProfile, resetHorseWebSpendForTests } = require("../dist/lib/horseWebEnrich");

const ann = "a1111111-1111-4111-8111-111111111111";
const jay = "c3333333-3333-4333-8333-333333333333";

function parsedUrl(url) {
  return new URL(String(url));
}

function geminiBody(profile) {
  return {
    candidates: [
      {
        content: { parts: [{ text: JSON.stringify(profile) }] },
        groundingMetadata: { groundingChunks: [] },
      },
    ],
  };
}

const webProfile = {
  breed: "Quarter Horse",
  sire: "Cached Sire",
  breeder: "Cached Ranch",
  referenceLinks: [{ label: "Equibase", url: "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=9" }],
  sources: ["Equibase"],
};

const fallbackProfile = {
  breed: "Quarter Horse",
  sire: "Fallback Sire",
  breeder: "Fallback Ranch",
  sources: ["AQHA"],
};

describe("horse web spend guards", { concurrency: 1 }, () => {
  describe("cache, in-flight dedup, and provider caps", { concurrency: 1 }, () => {
    const originalFetch = global.fetch;
    const originalWarn = console.warn;
    let geminiMode = "profile";
    let xaiMode = "profile";
    let calls = [];
    let hold = null;

    before(() => {
      console.warn = () => {};
      global.fetch = async (url, init) => {
        const target = parsedUrl(url);
        calls.push({ hostname: target.hostname, pathname: target.pathname, search: target.search });
        if (hold) await hold;
        if (target.hostname === "generativelanguage.googleapis.com") {
          assert.equal(target.search, "");
          assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
          if (geminiMode === "fail") {
            return new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503, headers: { "content-type": "application/json" } });
          }
          if (geminiMode === "empty") {
            return new Response(JSON.stringify(geminiBody({})), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify(geminiBody(webProfile)), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (target.hostname === "api.x.ai") {
          assert.equal(target.pathname, "/v1/responses");
          if (xaiMode === "fail") {
            return new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503, headers: { "content-type": "application/json" } });
          }
          if (xaiMode === "empty") {
            return new Response(JSON.stringify({ output_text: "{}" }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ output_text: JSON.stringify(fallbackProfile) }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error("unexpected host " + target.hostname);
      };
    });

    after(() => {
      global.fetch = originalFetch;
      console.warn = originalWarn;
      delete process.env.HORSE_WEB_USER_DAILY_CAP;
      delete process.env.HORSE_WEB_GEMINI_DAILY_CAP;
      delete process.env.HORSE_WEB_XAI_DAILY_CAP;
      resetHorseWebSpendForTests();
    });

    function hosts(name) {
      return calls.filter((call) => call.hostname === name);
    }

    function reset(next = {}) {
      resetHorseWebSpendForTests();
      geminiMode = next.gemini ?? "profile";
      xaiMode = next.xai ?? "profile";
      calls = [];
      hold = null;
      delete process.env.HORSE_WEB_USER_DAILY_CAP;
      delete process.env.HORSE_WEB_GEMINI_DAILY_CAP;
      delete process.env.HORSE_WEB_XAI_DAILY_CAP;
    }

    test("a cached horse makes no second web call", async () => {
      reset();
      webProfile.sire = "Cached Sire";
      const first = await searchPublicHorseProfile({ name: "Cache Horse", breed: "Quarter Horse", registrationNumber: "AQHA 100" });
      assert.equal(first.used, true);
      assert.equal(first.searchSource, "gemini");
      assert.equal(first.sire, "Cached Sire");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].hostname, "generativelanguage.googleapis.com");
      assert.equal(calls[0].pathname, "/v1beta/models/gemini-3.8-flash:generateContent");
      webProfile.sire = "Changed Sire";
      const second = await searchPublicHorseProfile({ name: "cache horse", breed: "quarter-horse", registrationNumber: "aqha-100" });
      assert.equal(second.sire, "Cached Sire");
      assert.equal(second.searchSource, "gemini");
      assert.equal(calls.length, 1);
      const otherReg = await searchPublicHorseProfile({ name: "Cache Horse", breed: "Quarter Horse", registrationNumber: "200" });
      assert.equal(otherReg.sire, "Changed Sire");
      assert.equal(calls.length, 2);
      const otherSire = await searchPublicHorseProfile({ name: "Cache Horse", breed: "Quarter Horse", sire: "Other Sire" });
      assert.equal(calls.length, 3);
      assert.equal(hosts("api.x.ai").length, 0);
    });

    test("a transient provider failure is not cached as a miss", async () => {
      reset({ gemini: "empty", xai: "empty" });
      geminiMode = "fail";
      xaiMode = "fail";
      const first = await searchPublicHorseProfile({ name: "Broken Horse", sire: "Hennesey" });
      assert.equal(first.used, false);
      assert.equal(first.transient, true);
      const callsAfterFirst = calls.length;
      const second = await searchPublicHorseProfile({ name: "Broken Horse", sire: "Hennesey" });
      assert.equal(second.used, false);
      assert.equal(second.transient, true);
      assert.equal(calls.length > callsAfterFirst, true);
    });

    test("an empty web result is cached so the same horse is not fetched again", async () => {
      reset({ gemini: "empty", xai: "empty" });
      const first = await searchPublicHorseProfile({ name: "Missing Horse", dam: "Missing Dam" });
      assert.equal(first.used, false);
      assert.equal(first.skippedReason, null);
      assert.deepEqual(calls.map((call) => call.hostname), ["generativelanguage.googleapis.com", "api.x.ai"]);
      const second = await searchPublicHorseProfile({ name: "Missing Horse", dam: "Missing Dam" });
      assert.equal(second.used, false);
      assert.equal(calls.length, 2);
    });

    test("two parallel lookups for one horse share a single web call", async () => {
      reset();
      webProfile.sire = "Parallel Sire";
      let release = () => {};
      hold = new Promise((resolve) => {
        release = resolve;
      });
      try {
        const pending = Promise.all([
          searchPublicHorseProfile({ name: "Parallel Horse" }),
          searchPublicHorseProfile({ name: "Parallel Horse" }),
        ]);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].hostname, "generativelanguage.googleapis.com");
        release();
        const [left, right] = await pending;
        assert.equal(calls.length, 1);
        assert.equal(left.used, true);
        assert.equal(right.sire, "Parallel Sire");
        assert.equal(left.searchSource, "gemini");
        assert.equal(right.searchSource, "gemini");
      } finally {
        release();
        hold = null;
      }
    });

    test("the xAI daily cap, including zero, blocks paid fallback calls", async () => {
      reset({ gemini: "empty", xai: "profile" });
      process.env.HORSE_WEB_XAI_DAILY_CAP = "1";
      const first = await searchPublicHorseProfile({ name: "Paid One" });
      assert.equal(first.searchSource, "xai");
      assert.equal(first.sire, "Fallback Sire");
      const second = await searchPublicHorseProfile({ name: "Paid Two" });
      assert.equal(second.used, false);
      assert.equal(hosts("api.x.ai").length, 1);
      assert.equal(hosts("generativelanguage.googleapis.com").length, 2);
      assert.equal(calls.filter((call) => call.hostname === "api.x.ai" && call.pathname === "/v1/responses").length, 1);

      reset({ gemini: "empty", xai: "profile" });
      process.env.HORSE_WEB_XAI_DAILY_CAP = "0";
      const blocked = await searchPublicHorseProfile({ name: "Paid Zero" });
      assert.equal(blocked.used, false);
      assert.equal(hosts("api.x.ai").length, 0);
      assert.deepEqual(calls.map((call) => call.hostname), ["generativelanguage.googleapis.com"]);
    });

    test("the Gemini daily cap blocks further Gemini calls", async () => {
      reset();
      process.env.HORSE_WEB_GEMINI_DAILY_CAP = "1";
      const first = await searchPublicHorseProfile({ name: "Gem One" });
      assert.equal(first.searchSource, "gemini");
      const second = await searchPublicHorseProfile({ name: "Gem Two" });
      assert.equal(second.searchSource, "xai");
      assert.equal(hosts("generativelanguage.googleapis.com").length, 1);
      assert.equal(hosts("api.x.ai").length, 1);

      reset();
      process.env.HORSE_WEB_GEMINI_DAILY_CAP = "0";
      const skipped = await searchPublicHorseProfile({ name: "Gem Zero" });
      assert.equal(skipped.searchSource, "xai");
      assert.equal(hosts("generativelanguage.googleapis.com").length, 0);
      assert.equal(hosts("api.x.ai").length, 1);
    });
  });

  describe("lookup routes keep Stayblz records when live web is capped", { concurrency: 1 }, () => {
    const originalFetch = global.fetch;
    const originalWarn = console.warn;
    let database;
    let db;
    let server;
    let origin;
    let owner;
    let admin;
    let horseId;
    let calls;

    before(async () => {
      console.warn = () => {};
      calls = [];
      global.fetch = async (url, init) => {
        const target = parsedUrl(url);
        if (target.hostname === "127.0.0.1" || target.hostname === "localhost") return originalFetch(url, init);
        calls.push({ hostname: target.hostname, pathname: target.pathname });
        if (target.hostname === "generativelanguage.googleapis.com") {
          assert.equal(target.search, "");
          return new Response(
            JSON.stringify(
              geminiBody({
                breed: "Quarter Horse",
                sire: "Web Sire",
                breeder: "Web Ranch",
                sources: ["Equibase"],
              }),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (target.hostname === "api.x.ai") {
          assert.equal(target.pathname, "/v1/responses");
          return new Response(JSON.stringify({ output_text: JSON.stringify({ breeder: "Paid Ranch" }) }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error("unexpected host " + target.hostname);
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
         values ('Cap Filly', 'US', 2020, 'filly', 'bay', 'Internal Sire', 'Internal Dam', '', 'quarter_horse'),
                ('Cap Colt', 'US', 2021, 'colt', 'chestnut', 'Second Sire', 'Second Dam', '', 'quarter_horse')`,
      );
      horseId = (
        await db.query(`insert into owner_horses (owner_id, name, breed) values ($1, 'Cap Filly', 'Quarter Horse') returning id`, [ann])
      ).rows[0].id;
      owner = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
      admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
      server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      origin = "http://127.0.0.1:" + server.address().port;
    });

    after(async () => {
      global.fetch = originalFetch;
      console.warn = originalWarn;
      delete process.env.HORSE_WEB_USER_DAILY_CAP;
      delete process.env.HORSE_WEB_GEMINI_DAILY_CAP;
      delete process.env.HORSE_WEB_XAI_DAILY_CAP;
      delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
      resetHorseWebSpendForTests();
      for (const session of [owner, admin]) auth.destroySession(session);
      if (server) await new Promise((resolve) => server.close(resolve));
      if (database) await database.close();
    });

    async function post(path, who, body) {
      const response = await fetch(origin + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + who, "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      return { status: response.status, data: await response.json(), retryAfter: response.headers.get("retry-after") };
    }

    test("the per-user daily cap stops live web calls and still returns Stayblz matches", async () => {
      process.env.HORSE_WEB_USER_DAILY_CAP = "1";
      delete process.env.HORSE_WEB_GEMINI_DAILY_CAP;
      delete process.env.HORSE_WEB_XAI_DAILY_CAP;
      resetHorseWebSpendForTests();
      calls = [];
      const first = await post("/api/horses/lookup-public", owner, { name: "Cap Filly" });
      assert.equal(first.status, 200, JSON.stringify(first.data));
      assert.equal(first.data.profileFields.sire, "Internal Sire");
      assert.equal(first.data.breeder, "Web Ranch");
      assert.equal(first.data.searchSource, "gemini");
      assert.equal(first.data.liveWebSkipped, null);
      assert.equal(first.data.liveWebNote, null);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].hostname, "generativelanguage.googleapis.com");
      assert.equal(calls[0].pathname, "/v1beta/models/gemini-3.8-flash:generateContent");

      const second = await post("/api/horses/lookup-public", owner, { name: "Cap Colt" });
      assert.equal(second.status, 200, JSON.stringify(second.data));
      assert.equal(second.data.error, undefined);
      assert.equal(second.data.profileFields.sire, "Second Sire");
      assert.ok(second.data.facts.some((fact) => fact.label === "Sire" && fact.value === "Second Sire"));
      assert.equal(second.data.breeder, null);
      assert.equal(second.data.searchSource, null);
      assert.equal(second.data.liveWebSkipped, "user_daily_cap");
      assert.match(second.data.liveWebNote, /Stayblz records are still included/);
      assert.equal(calls.length, 1);

      const preview = await post(`/api/horses/${horseId}/public-facts`, owner, {});
      assert.equal(preview.status, 200, JSON.stringify(preview.data));
      assert.equal(preview.data.saved, false);
      assert.equal(preview.data.liveWebSkipped, "user_daily_cap");
      const sire = preview.data.suggestions.find((row) => row.field === "sire");
      assert.equal(sire.suggested, "Internal Sire");
      assert.equal(calls.length, 1);
      assert.equal(calls.some((call) => call.hostname === "api.x.ai"), false);
    });

    test("a global provider cap skips the web call and still returns the Stayblz match", async () => {
      process.env.HORSE_WEB_USER_DAILY_CAP = "25";
      process.env.HORSE_WEB_GEMINI_DAILY_CAP = "0";
      process.env.HORSE_WEB_XAI_DAILY_CAP = "0";
      resetHorseWebSpendForTests();
      calls = [];
      const blocked = await post("/api/horses/lookup-public", owner, { name: "Cap Colt" });
      assert.equal(blocked.status, 200, JSON.stringify(blocked.data));
      assert.equal(blocked.data.error, undefined);
      assert.equal(blocked.data.profileFields.sire, "Second Sire");
      assert.equal(blocked.data.breeder, null);
      assert.equal(blocked.data.searchSource, null);
      assert.equal(blocked.data.liveWebSkipped, "provider_daily_cap");
      assert.match(blocked.data.liveWebNote, /Stayblz records are still included/);
      assert.equal(calls.length, 0);
    });

    test("lookup-public allows 5 requests a minute and then returns 429", async () => {
      process.env.HORSE_WEB_USER_DAILY_CAP = "100";
      process.env.HORSE_WEB_GEMINI_DAILY_CAP = "500";
      process.env.HORSE_WEB_XAI_DAILY_CAP = "50";
      resetHorseWebSpendForTests();
      calls = [];
      const statuses = [];
      for (let i = 0; i < 6; i += 1) {
        const result = await post("/api/horses/lookup-public", admin, { name: "Burst Horse" });
        statuses.push(result.status);
        if (i === 5) {
          assert.equal(result.status, 429);
          assert.equal(result.data.code, "auth_rate_limited");
          assert.equal(result.data.error, "Too many attempts. Please try again later.");
          assert.equal(typeof result.data.retryAfterSeconds, "number");
          assert.ok(Number(result.retryAfter) >= 1);
        }
      }
      assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].hostname, "generativelanguage.googleapis.com");
    });
  });
});
