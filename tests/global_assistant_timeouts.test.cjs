const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.STAYBLZ_AI_API_KEY;
delete process.env.XAI_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.STAYBLZ_AI_PROVIDER;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const grounding = require("../dist/lib/globalAssistantGrounding");
const contextLib = require("../dist/lib/globalAssistantContext");
const timeouts = require("../dist/lib/globalAssistantTimeouts");
const memory = require("../dist/lib/globalAssistantMemory");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
let database, db, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", ben, "ben@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='ben@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  await db.query(
    `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, registry, registration, published_at, highlights)
     values ($1, 'Ann Archer', now(), 'published', 'Open Me a Corona', 'quarter_horse', 'Home Farm', 'Texas', 'US-TX', 2026, 350000, 'AQHA', 'Q-200', now(), '{Speed}'),
            ($2, 'Ben Bishop', now(), 'published', 'Too Dear', 'thoroughbred', 'High Farm', 'Kentucky', 'US-KY', 2026, 5000000, 'JC', 'T-1', now(), '{}'),
            ($2, 'Ben Bishop', now(), 'published', 'Directory Star', 'quarter_horse', 'Star Farm', 'Texas', 'US-TX', 2026, 250000, 'AQHA', 'Q-100', now(), '{Sprint winner}')`,
    [ann, ben],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(() => {
  memory.resetAssistantConversationMemory();
});

async function chat(message) {
  const response = await fetch(origin + "/api/ai/assistant/chat", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ message, route: "/stallions" }),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("parallel lookup timeout cap returns fallbacks without waiting on a hung query", async () => {
  const started = Date.now();
  const settled = await Promise.allSettled([
    timeouts.boundLookup(() => new Promise(() => {}), "slow", 80),
    timeouts.boundLookup(async () => "ready", "miss", 80),
  ]);
  const elapsed = Date.now() - started;
  assert.equal(settled[0].status, "fulfilled");
  assert.equal(settled[0].value, "slow");
  assert.equal(settled[1].status, "fulfilled");
  assert.equal(settled[1].value, "ready");
  assert.ok(elapsed < 400, `lookup cap took ${elapsed}ms`);
  assert.equal(timeouts.assistantLookupMs() <= 2500, true);
});

test("live Stallion Directory grounding separates owned stallions from public listings", async () => {
  const user = { id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test", profile: { firstName: "Ann", lastName: "Archer" } };
  const context = await contextLib.loadAssistantAccountContext(user, "/stallions", null, null);
  const message = "Recommend a Thoroughbred stallion in the Stayblz Stallion Directory under $15,000 for a speed-oriented mare";
  const ask = grounding.parseStallionAsk(message);
  assert.equal(ask.directory, true);
  assert.equal(ask.breed, "thoroughbred");
  assert.equal(ask.feeMax, 15000);
  assert.equal(ask.speed, true);
  const facts = await grounding.loadLiveStayblzFacts({
    userId: ann,
    message,
    context,
    stableId: null,
    route: "/stallions",
  });
  assert.equal(facts.directory.asked, true);
  assert.equal(facts.directory.publicMatchCount, 0);
  assert.equal(facts.publicStallions.length, 0);
  assert.equal(facts.stallions.some((row) => row.name === "Too Dear"), false);
  assert.equal(facts.ownedStallions.some((row) => row.name === "Open Me a Corona"), true);
  assert.equal(facts.ownedStallions.some((row) => row.name === "Too Dear"), false);
  assert.equal(facts.ownedStallions.find((row) => row.name === "Open Me a Corona").studFee, 3500);
  const grounded = grounding.groundedDirectoryReply(facts);
  assert.match(grounded, /Open Me a Corona/);
  assert.match(grounded, /No public Stayblz Stallion Directory Thoroughbred listings under \$15,000/);
  assert.doesNotMatch(grounded, /Too Dear/);

  const asked = await chat(message);
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /Open Me a Corona/);
  assert.match(asked.data.reply, /No public Stayblz Stallion Directory Thoroughbred listings under \$15,000/);
  assert.doesNotMatch(asked.data.reply, /check the directory|filter Stallions|browse the directory|go filter/i);
  assert.doesNotMatch(asked.data.reply, /Too Dear/);
  assert.doesNotMatch(asked.data.reply, /\$50,000|\$50000/);
});

test("SSE keepalive and a strict deadline end a hung upstream without exceeding the deadline", async () => {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    key: process.env.STAYBLZ_AI_API_KEY,
    base: process.env.STAYBLZ_AI_BASE_URL,
    deadline: process.env.ASSISTANT_REQUEST_DEADLINE_MS,
    model: process.env.ASSISTANT_MODEL_TIMEOUT_MS,
    keepalive: process.env.ASSISTANT_SSE_KEEPALIVE_MS,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.STAYBLZ_AI_API_KEY = "test-assistant-key";
  process.env.STAYBLZ_AI_BASE_URL = "http://assistant-model.test";
  process.env.ASSISTANT_REQUEST_DEADLINE_MS = "700";
  process.env.ASSISTANT_MODEL_TIMEOUT_MS = "5000";
  process.env.ASSISTANT_SSE_KEEPALIVE_MS = "80";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 30_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
      return { ok: true, json: async () => ({}) };
    }
    return originalFetch(url, init);
  };
  try {
    const started = Date.now();
    const streamed = await fetch(origin + "/api/ai/assistant/chat/stream", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "What are the biggest Thoroughbred stakes races coming up this weekend in the US?", route: "/dashboard" }),
    });
    const text = await streamed.text();
    const elapsed = Date.now() - started;
    assert.equal(streamed.status, 200);
    assert.match(String(streamed.headers.get("content-type")), /text\/event-stream/);
    assert.match(text, /event: status/);
    assert.match(text, /"phase":"thinking"/);
    assert.match(text, /: connected/);
    assert.match(text, /: keep-alive/);
    assert.match(text, /event: error/);
    assert.match(text, /assistant_timeout/);
    assert.match(text, /event: done/);
    assert.ok(elapsed < 1500, `hung stream took ${elapsed}ms`);
    assert.ok(elapsed >= 600, `stream ended too early at ${elapsed}ms`);
  } finally {
    global.fetch = originalFetch;
    if (previous.ai == null) delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    else process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = previous.ai;
    if (previous.key == null) delete process.env.STAYBLZ_AI_API_KEY;
    else process.env.STAYBLZ_AI_API_KEY = previous.key;
    if (previous.base == null) delete process.env.STAYBLZ_AI_BASE_URL;
    else process.env.STAYBLZ_AI_BASE_URL = previous.base;
    if (previous.deadline == null) delete process.env.ASSISTANT_REQUEST_DEADLINE_MS;
    else process.env.ASSISTANT_REQUEST_DEADLINE_MS = previous.deadline;
    if (previous.model == null) delete process.env.ASSISTANT_MODEL_TIMEOUT_MS;
    else process.env.ASSISTANT_MODEL_TIMEOUT_MS = previous.model;
    if (previous.keepalive == null) delete process.env.ASSISTANT_SSE_KEEPALIVE_MS;
    else process.env.ASSISTANT_SSE_KEEPALIVE_MS = previous.keepalive;
  }
});
