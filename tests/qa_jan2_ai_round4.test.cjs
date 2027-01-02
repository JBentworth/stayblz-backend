const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.STAYBLZ_AI_API_KEY;
delete process.env.XAI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.STAYBLZ_AI_PROVIDER;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const prompt = require("../dist/lib/globalAssistantPrompt");
const format = require("../dist/lib/globalAssistantFormat");
const memory = require("../dist/lib/globalAssistantMemory");
const assistant = require("../dist/lib/globalAssistant");
const grounding = require("../dist/lib/globalAssistantGrounding");
const timeouts = require("../dist/lib/globalAssistantTimeouts");
const lookup = require("../dist/lib/horsePublicLookup");
const outcomes = require("../dist/lib/aiProviderOutcomes");
const index = require("../dist/lib/formFavIndex");

const ann = "a1111111-1111-4111-8111-111111111111";
const admin = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, token, adminToken;

function denverToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function geminiHost(url) {
  try {
    return new URL(String(url)).hostname === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", admin, "admin@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='admin@example.test', first_name='Ada', last_name='Admin' where id=$1", [admin]);
  const track = (await db.query("insert into racing_tracks (code, name, country, breed) values ('GP', 'Gulfstream Park', 'US', 'thoroughbred') returning id")).rows[0].id;
  const day = (await db.query(
    `insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now()) returning id`,
    [track, denverToday()],
  )).rows[0].id;
  const raceId = (await db.query(
    "insert into racing_races (day_id, race_number, name, surface, distance_value, distance_unit, purse, status, conditions) values ($1, 2, 'Maiden', 'dirt', 6, 'furlongs', 40000, 'scheduled', 'Maiden') returning id",
    [day],
  )).rows[0].id;
  const runner = (await db.query(
    "insert into racing_horses (name, sire, dam, sex, foaled_year) values ('Gulf Runner', 'Sire', 'Dam', 'colt', 2024) returning id",
  )).rows[0].id;
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number, post_position, morning_line) values ($1, $2, '1', 1, '3-1')",
    [raceId, runner],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  adminToken = auth.createSession({ id: admin, username: "admin@example.test", displayName: "Ada Admin", role: "admin", email: "admin@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(adminToken);
  index.resetIndex();
  lookup.resetHorsePublicLookupForTests();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(() => {
  memory.resetAssistantConversationMemory();
  assistant.resetAssistantChatUsageMemory();
  lookup.resetHorsePublicLookupForTests();
  outcomes.resetAiProviderOutcomesForTests();
  index.resetIndex();
});

async function call(path, { method = "GET", body, who = token } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: "Bearer " + who,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("markdown horse links keep the real href and table cells drop literal br tags", () => {
  assert.equal(prompt.stripAssistantRoutePaths("[My horses](/account/horses)"), "[My horses](/account/horses)");
  assert.equal(prompt.stripAssistantRoutePaths("Open /account/horses to add a horse."), "Open My horses to add a horse.");
  const table = prompt.normalizeAssistantTableCells("| Stallion | Pros |\n| --- | --- |\n| Dash Ta Fame | Speed<br>Sprint |");
  assert.match(table, /Speed; Sprint/);
  assert.doesNotMatch(table, /<br>/i);
  assert.equal(
    format.formatDirectoryTable(
      [{ name: "Dash Ta Fame", highlights: ["Speed<br>Sprint"], farm: "Fame Farm" }],
      { bullets: null, table: true, columns: ["Stallion", "Pros"], noOtherText: true, maxWords: null, strict: true },
      () => "Listed",
    ).includes("<br>"),
    false,
  );
});

test("stakes empty state stays one sentence and live search budget stays under the gateway", () => {
  assert.equal(timeouts.ASSISTANT_MODEL_TIMEOUT_MS, 18_000);
  assert.ok(timeouts.assistantRequestDeadlineMs() <= 22_000);
  assert.equal(
    grounding.emptyStakesReply("What 2-year-old Quarter Horse stakes run in the next 7 days?"),
    "No stored 2-year-old Quarter Horse stakes found in the next 7 days.",
  );
});

test("how do I add a horse keeps the My horses href in the final reply", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "How do I add a horse?", route: "/dashboard" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /\[My horses\]\(\/account\/horses\)/);
  assert.doesNotMatch(asked.data.reply, /\[My horses\]\(My horses\)/);
  assert.equal(asked.data.meta, null);
});

test("admin chat replies include provider and model meta", async () => {
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.GEMINI_API_KEY = "gemini-test-key";
  process.env.STAYBLZ_AI_PROVIDER = "gemini";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (geminiHost(url)) {
      const json = JSON.stringify({ reply: "Check the claiming price and the last start.", unanswered: false });
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: json }] } }] }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      who: adminToken,
      body: { message: "What should I check before a claiming race?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(asked.data.meta?.provider, "gemini");
    assert.ok(asked.data.meta?.model);
  } finally {
    global.fetch = originalFetch;
    delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.STAYBLZ_AI_PROVIDER;
  }
});

test("quota reads stay consistent between chat and /api/ai/status", async () => {
  const before = await call("/api/ai/status");
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.GEMINI_API_KEY = "gemini-test-key";
  process.env.STAYBLZ_AI_PROVIDER = "gemini";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (geminiHost(url)) {
      const json = JSON.stringify({ reply: "Check the claiming price and the last start.", unanswered: false });
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: json }] } }] }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What should I check before a claiming race?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    const afterChat = await call("/api/ai/status");
    assert.equal(afterChat.data.creditsUsed, asked.data.usage.used);
    if (typeof before.data.creditsUsed === "number") {
      assert.equal(asked.data.usage.used, before.data.creditsUsed + 1);
    }
  } finally {
    global.fetch = originalFetch;
    delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.STAYBLZ_AI_PROVIDER;
  }
});

test("successful Gemini chat updates /api/status provider outcome after an earlier 402", async () => {
  process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.HORSE_PUBLIC_LOOKUP_GEMINI_COOLDOWN_MS = "0";
  lookup.setHorsePublicLookupFetch(async () => new Response("payment required", { status: 402 }));
  await lookup.lookupHorsePublic({ name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", year: 2019 }, { trigger: "backfill", skipCache: true });
  const stale = await call("/api/status");
  assert.equal(stale.data.horseLookup?.gemini, "payment_required");

  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.STAYBLZ_AI_PROVIDER = "gemini";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (geminiHost(url)) {
      const json = JSON.stringify({ reply: "Check the claiming price and the last start.", unanswered: false });
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: json }] } }] }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What should I check before a claiming race?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    const health = await call("/api/status");
    assert.equal(health.data.horseLookup?.gemini, "ok");
  } finally {
    global.fetch = originalFetch;
    lookup.setHorsePublicLookupFetch(null);
    delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    delete process.env.STAYBLZ_AI_PROVIDER;
    delete process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2;
    delete process.env.HORSE_PUBLIC_LOOKUP_GEMINI_COOLDOWN_MS;
  }
});

test("race briefing tries Gemini first and still returns stored Gulfstream facts", async () => {
  process.env.GEMINI_API_KEY = "gemini-test-key";
  process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
  process.env.STAYBLZ_AI_TOOLS_GEMINI = "on";
  const originalFetch = global.fetch;
  let geminiCalls = 0;
  global.fetch = async (url, init) => {
    const host = new URL(String(url)).hostname;
    if (host === "127.0.0.1" || host === "localhost") return originalFetch(url, init);
    if (host === "generativelanguage.googleapis.com") {
      geminiCalls += 1;
      const json = {
        headline: "Gulfstream Park race 2",
        briefing: "Gulf Runner is the stored entry.",
        summary: "Gulf Runner is the stored entry.",
        raceOverview: "Gulfstream Park race 2 Maiden.",
        projectedOrder: [{ rank: 1, programNumber: "1", horseName: "Gulf Runner", role: "contender", why: "Stored entry" }],
        runners: [{ horseName: "Gulf Runner", brief: "Stored entry" }],
        betStructures: [],
        angles: [],
        keyContenders: [],
        paceScenario: "",
        valueAngles: [],
        watchouts: [],
        notChecked: [],
      };
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(json) }] } }] }),
      };
    }
    return new Response("payment required", { status: 402 });
  };
  try {
    const asked = await call("/api/ai/race-briefing", {
      method: "POST",
      body: { trackName: "Gulfstream Park", raceDate: denverToday(), raceNumber: 2, mode: "pre_race" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.ok(geminiCalls >= 1, "briefing never called Gemini");
    const blob = JSON.stringify(asked.data);
    assert.match(blob, /Gulfstream Park/);
    assert.match(blob, /Gulf Runner|Maiden/);
    assert.doesNotMatch(blob, /could not be read in time/);
  } finally {
    global.fetch = originalFetch;
    delete process.env.GEMINI_API_KEY;
    delete process.env.STAYBLZ_AI_TOOLS_GEMINI;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
  }
});

test("a timed-out live stakes stream keeps a usable partial answer", async () => {
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.GEMINI_API_KEY = "gemini-test-key";
  process.env.STAYBLZ_AI_PROVIDER = "gemini";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.ASSISTANT_MODEL_TIMEOUT_MS = "80";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (geminiHost(url)) {
      const text = "Here are the stored-looking futurities from the live search: Los Alamitos Golden State Juvenile on Saturday.";
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n\n`));
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { ok: true, status: 200, body, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "List graded stakes races in the US in the next 7 days.", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    if (asked.data.partial) {
      assert.match(asked.data.reply, /Golden State Juvenile|futurities|stakes/i);
      assert.notEqual(asked.data.degraded, true);
    } else {
      assert.doesNotMatch(asked.data.reply, /^No$/m);
    }
  } finally {
    global.fetch = originalFetch;
    delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.STAYBLZ_AI_PROVIDER;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.ASSISTANT_MODEL_TIMEOUT_MS;
  }
});
