// Private Look up my horse. Flag off is 404. Tests never call live Gemini.
// Grounded text is returned unmodified. Source URLs are the original destinations.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.GEMINI_API_KEY = "test-gemini-key";
process.env.GEMINI_MODEL = "gemini-3.8-flash";
process.env.HORSE_LOOKUP_GEMINI_TIMEOUT_MS = "5000";
delete process.env.FEATURE_HORSE_LOOKUP;
delete process.env.FEATURE_HORSE_AI_FILL;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const {
  parseHorseLookupBody,
  setHorseLookupFetch,
  resetHorseLookupSpendForTests,
  horseLookupUsage,
} = require("../dist/lib/horseLookup");
const { horseLookupOn, horseAiFillOn } = require("../dist/lib/features");

const ann = "a1111111-1111-4111-8111-111111111111";
const SOURCE_URL = "https://example.test/horses/hard-to-politic";
const SUGGESTIONS_HTML = "<div class=\"google-search-suggestions\">Search suggestions</div>";
const GROUNDED_TEXT = "Hard to Politic is listed as a Quarter Horse. Search results disagree on career earnings.";

function geminiBody() {
  return {
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: "internal thought that must not be returned" },
            { text: GROUNDED_TEXT },
          ],
        },
        groundingMetadata: {
          webSearchQueries: ["Hard to Politic"],
          searchEntryPoint: { renderedContent: SUGGESTIONS_HTML },
          groundingChunks: [{ web: { uri: SOURCE_URL, title: "Example horse page" } }],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 30 },
  };
}

describe("horse lookup", { concurrency: 1 }, () => {
  let database;
  let db;
  let server;
  let origin;
  let owner;
  let geminiCalls = 0;
  let lastGeminiBody = null;
  const originalFetch = global.fetch;
  const logs = [];
  const originalInfo = console.info;

  before(async () => {
    console.info = (...args) => {
      logs.push(args);
      originalInfo(...args);
    };
    global.fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.hostname === "127.0.0.1" || target.hostname === "localhost") return originalFetch(url, init);
      if (target.hostname === "generativelanguage.googleapis.com") {
        geminiCalls += 1;
        lastGeminiBody = JSON.parse(String(init.body ?? "{}"));
        assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
        assert.deepEqual(lastGeminiBody.tools, [{ google_search: {} }]);
        const prompt = String(lastGeminiBody.contents?.[0]?.parts?.[0]?.text ?? "");
        assert.doesNotMatch(prompt, /Equibase|AQHA|Prefer /i);
        assert.equal(lastGeminiBody.generationConfig?.responseMimeType, undefined);
        return new Response(JSON.stringify(geminiBody()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("unexpected host " + target.hostname);
    };
    setHorseLookupFetch(global.fetch);
    database = await installDatabase(supabase);
    db = database.db;
    await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [
      ann,
      "ann@example.test",
      "Ann",
      "Archer",
    ]);
    owner = auth.createSession({
      id: ann,
      username: "ann@example.test",
      displayName: "Ann Archer",
      role: "member",
      email: "ann@example.test",
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    console.info = originalInfo;
    global.fetch = originalFetch;
    setHorseLookupFetch(null);
    resetHorseLookupSpendForTests();
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.HORSE_LOOKUP_GEMINI_TIMEOUT_MS;
    delete process.env.FEATURE_HORSE_LOOKUP;
    delete process.env.HORSE_LOOKUP_USER_DAILY_CAP;
    delete process.env.HORSE_LOOKUP_GLOBAL_DAILY_CAP;
    auth.destroySession(owner);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function post(path, who, body) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { ...(who ? { Authorization: "Bearer " + who } : {}), "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    return {
      status: response.status,
      cache: response.headers.get("cache-control"),
      data: await response.json().catch(() => null),
    };
  }

  test("the flag stays off unless FEATURE_HORSE_LOOKUP is exactly on", async () => {
    delete process.env.FEATURE_HORSE_LOOKUP;
    assert.equal(horseLookupOn(), false);
    process.env.FEATURE_HORSE_LOOKUP = "ON";
    assert.equal(horseLookupOn(), false);
    process.env.FEATURE_HORSE_LOOKUP = "true";
    assert.equal(horseLookupOn(), false);
    const flags = await (await fetch(origin + "/api/features")).json();
    assert.equal(flags.horseLookup, false);
    geminiCalls = 0;
    const hidden = await post("/api/horses/lookup", owner, { name: "Hard to Politic" });
    assert.equal(hidden.status, 404, JSON.stringify(hidden.data));
    assert.equal(hidden.data.code, "route_not_found");
    assert.equal(geminiCalls, 0);
    process.env.FEATURE_HORSE_LOOKUP = "on";
    assert.equal(horseLookupOn(), true);
    assert.equal((await (await fetch(origin + "/api/features")).json()).horseLookup, true);
    assert.equal(horseAiFillOn(), false);
  });

  test("lookup needs a name and a signed-in owner", async () => {
    process.env.FEATURE_HORSE_LOOKUP = "on";
    const parsed = parseHorseLookupBody({ name: "  Hard to Politic  ", sire: "Apollitical Jess" });
    assert.equal(parsed.ok, true);
    const missing = await post("/api/horses/lookup", owner, {});
    assert.equal(missing.status, 400);
    const signedOut = await post("/api/horses/lookup", null, { name: "Hard to Politic" });
    assert.equal(signedOut.status, 401);
  });

  test("returns unmodified grounded text, Search Suggestions HTML, and direct source links", async () => {
    process.env.FEATURE_HORSE_LOOKUP = "on";
    resetHorseLookupSpendForTests();
    geminiCalls = 0;
    logs.length = 0;
    const beforeHorses = await db.query("select count(*)::int as n from owner_horses");
    const result = await post("/api/horses/lookup", owner, {
      name: "Hard to Politic",
      sire: "Apollitical Jess",
      dam: "Hardtoget",
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.cache, "private, no-store");
    assert.equal(geminiCalls, 1);
    assert.equal(result.data.text, GROUNDED_TEXT);
    assert.equal(result.data.searchSuggestionsHtml, SUGGESTIONS_HTML);
    assert.deepEqual(result.data.sources, [{ url: SOURCE_URL, title: "Example horse page" }]);
    assert.equal(result.data.profile, undefined);
    assert.equal(result.data.candidates, undefined);
    assert.equal(result.data.fields, undefined);
    assert.equal(JSON.stringify(result.data).includes("/api/"), false);
    assert.equal(JSON.stringify(result.data).includes("redirect"), false);
    const afterHorses = await db.query("select count(*)::int as n from owner_horses");
    assert.equal(afterHorses.rows[0].n, beforeHorses.rows[0].n);
    const recorded = logs.filter((args) => args[0] === "[horse-lookup] lookup recorded");
    assert.equal(recorded.length, 1);
    const payload = recorded[0][1];
    assert.equal(payload.lookups, 1);
    assert.equal(typeof payload.estimatedUsd, "number");
    assert.equal(JSON.stringify(payload).includes(GROUNDED_TEXT), false);
    assert.equal(JSON.stringify(payload).includes(SOURCE_URL), false);
    assert.equal(JSON.stringify(payload).includes("Hard to Politic"), false);
    const usage = horseLookupUsage();
    assert.equal(usage.lookups, 1);
    assert.ok(usage.estimatedUsd > 0);
  });

  test("there is no click or redirect route for lookup results", async () => {
    process.env.FEATURE_HORSE_LOOKUP = "on";
    const click = await fetch(origin + "/api/horses/lookup/click", {
      method: "POST",
      headers: { Authorization: "Bearer " + owner, "Content-Type": "application/json" },
      body: JSON.stringify({ url: SOURCE_URL }),
    });
    assert.notEqual(click.status, 200);
    assert.equal(click.headers.get("location"), null);
    const go = await fetch(origin + "/api/horses/lookup/go?url=" + encodeURIComponent(SOURCE_URL), {
      headers: { Authorization: "Bearer " + owner },
      redirect: "manual",
    });
    assert.notEqual(go.status, 200);
    assert.notEqual(go.status, 301);
    assert.notEqual(go.status, 302);
    assert.equal(go.headers.get("location"), null);
  });

  test("per-user and global caps stop extra lookups", async () => {
    process.env.FEATURE_HORSE_LOOKUP = "on";
    process.env.HORSE_LOOKUP_USER_DAILY_CAP = "1";
    process.env.HORSE_LOOKUP_GLOBAL_DAILY_CAP = "10";
    resetHorseLookupSpendForTests();
    const first = await post("/api/horses/lookup", owner, { name: "Hard to Politic" });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const second = await post("/api/horses/lookup", owner, { name: "Hard to Politic" });
    assert.equal(second.status, 429);
    assert.equal(second.data.code, "horse_lookup_user_cap");

    process.env.HORSE_LOOKUP_USER_DAILY_CAP = "10";
    process.env.HORSE_LOOKUP_GLOBAL_DAILY_CAP = "1";
    resetHorseLookupSpendForTests();
    const allowed = await post("/api/horses/lookup", owner, { name: "Legyndary Dynasty" });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
    const blocked = await post("/api/horses/lookup", owner, { name: "Notin Missing Here" });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.data.code, "horse_lookup_global_cap");
  });

  test("lookup is free and does not require a card", async () => {
    process.env.FEATURE_HORSE_LOOKUP = "on";
    resetHorseLookupSpendForTests();
    const result = await post("/api/horses/lookup", owner, { name: "Hard to Politic" });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.billing, undefined);
  });
});
