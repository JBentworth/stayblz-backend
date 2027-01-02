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
const engine = require("../dist/lib/stayblzAiEngine");
const gemini = require("../dist/lib/stayblzAiGeminiChat");
const prompt = require("../dist/lib/globalAssistantPrompt");
const grounding = require("../dist/lib/globalAssistantGrounding");
const memory = require("../dist/lib/globalAssistantMemory");
const contextLib = require("../dist/lib/globalAssistantContext");

const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA, stableB;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Supreme Q Racing', $1) returning id", [ann])).rows[0].id;
  stableB = (await db.query("insert into member_stables(name, owner_id) values ('LG Racing', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner'), ($3, $2, 'Ann Archer', 'owner')", [stableA, ann, stableB]);
  const clientA = (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Ada', 'ada@example.test', $2) returning id", [stableA, ann])).rows[0].id;
  const clientB = (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Bea', 'bea@example.test', $2) returning id", [stableB, ann])).rows[0].id;
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'SQ-1', $2, 10000, 0, '2026-11-01', '{"name":"Ada"}'),
            ('stable', $3, 'stable', 'open', 'LG-1', $4, 20000, 0, '2026-11-01', '{"name":"Bea"}')`,
    [stableA, clientA, stableB, clientB],
  );
  await db.query(
    `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, registry, registration, published_at, highlights)
     values ($1, 'Ann Archer', now(), 'published', 'Directory Star', 'quarter_horse', 'Star Farm', 'Texas', 'US-TX', 2026, 250000, 'AQHA', 'Q-100', now(), '{Sprint winner}'),
            ($1, 'Ann Archer', now(), 'published', 'Too Dear', 'thoroughbred', 'High Farm', 'Kentucky', 'US-KY', 2026, 5000000, 'JC', 'T-1', now(), '{}')`,
    [ann],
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

async function call(path, { method = "GET", body, stable } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

function geminiRequest(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.hostname === "generativelanguage.googleapis.com" ? parsed : null;
  } catch {
    return null;
  }
}

test("Gemini stays off for Stayblz AI chat until provider or model is switched", () => {
  const previous = {
    key: process.env.GEMINI_API_KEY,
    provider: process.env.STAYBLZ_AI_PROVIDER,
    model: process.env.STAYBLZ_AI_MODEL,
    xai: process.env.XAI_API_KEY,
  };
  process.env.GEMINI_API_KEY = "gemini-test-key";
  process.env.XAI_API_KEY = "xai-test";
  delete process.env.STAYBLZ_AI_PROVIDER;
  process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
  try {
    assert.equal(engine.assistantUsesGemini(), false);
    assert.equal(engine.geminiAssistantConnection(), null);
    assert.equal(engine.aiConnection().model, "grok-3-mini");
    process.env.STAYBLZ_AI_PROVIDER = "gemini";
    assert.equal(engine.assistantUsesGemini(), true);
    assert.equal(engine.geminiAssistantConnection().model, "gemini-3.8-flash");
    process.env.STAYBLZ_AI_MODEL = "gemini-3.8-flash";
    assert.equal(engine.geminiAssistantConnection().model, "gemini-3.8-flash");
  } finally {
    if (previous.key == null) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous.key;
    if (previous.provider == null) delete process.env.STAYBLZ_AI_PROVIDER;
    else process.env.STAYBLZ_AI_PROVIDER = previous.provider;
    if (previous.model == null) delete process.env.STAYBLZ_AI_MODEL;
    else process.env.STAYBLZ_AI_MODEL = previous.model;
    if (previous.xai == null) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previous.xai;
  }
});

test("Gemini chat body keeps photos, JSON replies, and optional Google Search", () => {
  const body = gemini.geminiChatBody({
    messages: [
      { role: "system", content: "Return JSON only." },
      { role: "user", content: "What do you see?" },
    ],
    attachments: [{ type: "image", dataUrl: JPEG }],
    search: false,
  });
  assert.equal(body.generationConfig.responseMimeType, "application/json");
  assert.equal(body.tools, undefined);
  assert.equal(body.contents[0].parts[1].inlineData.mimeType, "image/jpeg");
  const searched = gemini.geminiChatBody({
    messages: [{ role: "user", content: "Who won the race?" }],
    search: true,
  });
  assert.deepEqual(searched.tools, [{ google_search: {} }]);
  assert.equal(searched.generationConfig.responseMimeType, undefined);
});

test("Stayblz AI chat calls Gemini streamGenerateContent when the provider is switched", async () => {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    gemini: process.env.GEMINI_API_KEY,
    provider: process.env.STAYBLZ_AI_PROVIDER,
    model: process.env.STAYBLZ_AI_MODEL,
    search: process.env.STAYBLZ_AI_WEB_SEARCH,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.GEMINI_API_KEY = "gemini-test-key";
  process.env.STAYBLZ_AI_PROVIDER = "gemini";
  process.env.STAYBLZ_AI_MODEL = "gemini-3.8-flash";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  const seen = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (geminiRequest(url)) {
      seen.push({ url: String(url), headers: init.headers, body: JSON.parse(String(init.body)) });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ reply: "Gun Runner stands in Kentucky. Ask me for the Stayblz stallion listing if you want the farm on file.", navigateTo: "/stallions", highlight: "stallions", chips: [], unanswered: false }) }] } }],
        }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "Where does Gun Runner stand?", route: "/stallions" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /Gun Runner/);
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /gemini-3\.(5-flash-lite|8-flash):streamGenerateContent/);
    assert.match(seen[0].url, /alt=sse/);
    assert.equal(seen[0].headers["x-goog-api-key"], "gemini-test-key");
    assert.equal(seen[0].headers.Authorization, undefined);
    assert.equal(seen[0].body.tools, undefined);
    const userText = seen[0].body.contents.at(-1).parts[0].text;
    const payload = prompt.parseAssistantUserPayload(userText);
    assert.equal(payload.message, "Where does Gun Runner stand?");
  } finally {
    global.fetch = originalFetch;
    if (previous.ai == null) delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    else process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = previous.ai;
    if (previous.gemini == null) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous.gemini;
    if (previous.provider == null) delete process.env.STAYBLZ_AI_PROVIDER;
    else process.env.STAYBLZ_AI_PROVIDER = previous.provider;
    if (previous.model == null) delete process.env.STAYBLZ_AI_MODEL;
    else process.env.STAYBLZ_AI_MODEL = previous.model;
    if (previous.search == null) delete process.env.STAYBLZ_AI_WEB_SEARCH;
    else process.env.STAYBLZ_AI_WEB_SEARCH = previous.search;
  }
});

test("Gemini photo chat sends inline image data and streams SSE deltas", async () => {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    gemini: process.env.GEMINI_API_KEY,
    provider: process.env.STAYBLZ_AI_PROVIDER,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.GEMINI_API_KEY = "gemini-test-key";
  process.env.STAYBLZ_AI_PROVIDER = "gemini";
  const seen = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const geminiUrl = geminiRequest(url);
    if (geminiUrl) {
      seen.push({ url: String(url), body: JSON.parse(String(init.body)) });
      if (geminiUrl.pathname.includes("streamGenerateContent")) {
        const json = JSON.stringify({ reply: "I can see a bay mare standing square.", navigateTo: null, highlight: null, chips: [], unanswered: false });
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: json.slice(0, 20) }] } }] })}\n\n`));
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: json.slice(20) }] } }] })}\n\n`));
            controller.close();
          },
        });
        return { ok: true, status: 200, body };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ reply: "I can see a bay mare standing square.", navigateTo: null, highlight: null, chips: [], unanswered: false }) }] } }],
        }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const photo = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What do you see?", route: "/dashboard", attachments: [{ type: "image", dataUrl: JPEG }] },
    });
    assert.equal(photo.status, 200, JSON.stringify(photo.data));
    assert.match(photo.data.reply, /bay mare/);
    assert.equal(seen[0].body.contents.at(-1).parts.some((part) => part.inlineData && part.inlineData.mimeType === "image/jpeg"), true);

    const streamed = await fetch(origin + "/api/ai/assistant/chat/stream", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "What do you see?", route: "/dashboard", attachments: [{ type: "image", dataUrl: JPEG }] }),
    });
    const text = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.match(text, /event: delta/);
    assert.match(text, /bay mare/);
    assert.match(seen[1].url, /streamGenerateContent/);
  } finally {
    global.fetch = originalFetch;
    if (previous.ai == null) delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    else process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = previous.ai;
    if (previous.gemini == null) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous.gemini;
    if (previous.provider == null) delete process.env.STAYBLZ_AI_PROVIDER;
    else process.env.STAYBLZ_AI_PROVIDER = previous.provider;
  }
});

test("assistant barn snapshot stays on the selected stable", async () => {
  const user = { id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test", profile: { firstName: "Ann", lastName: "Archer" } };
  const mixed = await contextLib.loadAssistantAccountContext(user, "/workspace/billing", null, null);
  assert.equal(mixed.unpaidInvoiceCount, null);
  const supreme = await contextLib.loadAssistantAccountContext(user, "/workspace/billing", null, stableA);
  assert.equal(supreme.selectedStableName, "Supreme Q Racing");
  assert.equal(supreme.unpaidInvoiceCount, 1);
  const lg = await contextLib.loadAssistantAccountContext(user, "/workspace/billing", null, stableB);
  assert.equal(lg.selectedStableName, "LG Racing");
  assert.equal(lg.unpaidInvoiceCount, 1);
  const facts = await grounding.loadLiveStayblzFacts({
    userId: ann,
    message: "List my clients",
    context: supreme,
    stableId: stableA,
  });
  assert.equal(facts.barn.selected, "Supreme Q Racing");
  assert.equal(facts.barn.clients.includes("Ada"), true);
  assert.equal(facts.barn.clients.includes("Bea"), false);
});

test("stallion directory grounding recommends published stallions under the asked fee", async () => {
  const user = { id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test", profile: { firstName: "Ann", lastName: "Archer" } };
  const context = await contextLib.loadAssistantAccountContext(user, "/stallions", null, null);
  const ask = grounding.parseStallionAsk("Can you recommend a few stallions in the Stayblz Stallion Directory under a $15,000 stud fee for a sprint mare?");
  assert.equal(ask.directory, true);
  assert.equal(ask.feeMax, 15000);
  assert.equal(ask.sprint, true);
  const facts = await grounding.loadLiveStayblzFacts({
    userId: ann,
    message: "Can you recommend a few stallions in the Stayblz Stallion Directory under a $15,000 stud fee for a sprint mare?",
    context,
    stableId: null,
    route: "/stallions",
  });
  assert.equal(facts.stallions.some((row) => row.name === "Directory Star"), true);
  assert.equal(facts.stallions.some((row) => row.name === "Too Dear"), false);

  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Can you recommend a few stallions in the Stayblz Stallion Directory under a $15,000 stud fee for a sprint mare?", route: "/stallions" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /Directory Star/);
  assert.doesNotMatch(asked.data.reply, /\/stallions/);
});

test("prompt keeps Markdown tables, current date, and does not treat a hypothetical as the stable profile", () => {
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /Markdown table/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /now\.today/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /hypothetical/);
  assert.equal(prompt.stripAssistantRoutePaths("Open /stallions and filter by fee."), "Open Stallions and filter by fee.");
  const now = grounding.assistantNowFacts(new Date("2026-12-25T18:00:00Z"));
  assert.equal(now.today, "2026-12-25");
});

test("plain reminders return a confirm card and save only after confirm", async () => {
  const created = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Remind me tomorrow at 9am to check on our farrier invoice", route: "/dashboard" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.reminder, null);
  assert.match(created.data.reply, /9:00 AM|9:00/);
  assert.equal(created.data.pendingAction.kind, "create_reminder");
  const confirmed = await call("/api/ai/assistant/confirm", { method: "POST", body: { id: created.data.pendingAction.id } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.ok(confirmed.data.reminder.id);
});

test("named stallion stud-fee questions do not take the static Stallion Directory FAQ", async () => {
  const knowledge = require("../dist/lib/globalAssistantKnowledge");
  assert.equal(knowledge.isSubstantiveAssistantAsk("What is Into Mischief's current stud fee and where does he stand?"), true);
  assert.equal(knowledge.expertAssistantAnswer("What is Into Mischief's current stud fee and where does he stand?", "/stallions"), null);
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "What is Into Mischief's current stud fee and where does he stand?", route: "/stallions" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.ok(asked.data.reply && asked.data.reply.trim());
  assert.doesNotMatch(asked.data.reply, /Stayblz Stallions is the public Thoroughbred and Quarter Horse directory/i);
});

test("assistant stream returns a non-empty error payload when the model fails", async () => {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    key: process.env.STAYBLZ_AI_API_KEY,
    base: process.env.STAYBLZ_AI_BASE_URL,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.STAYBLZ_AI_API_KEY = "test-assistant-key";
  process.env.STAYBLZ_AI_BASE_URL = "http://assistant-model.test";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes("/chat/completions")) return { ok: false, status: 503, json: async () => ({}) };
    return originalFetch(url, init);
  };
  try {
    const streamed = await fetch(origin + "/api/ai/assistant/chat/stream", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Compare Tapit and Into Mischief as sires", route: "/dashboard" }),
    });
    const text = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.match(text, /event: (error|done)/);
    assert.match(text, /Retry|isn't ready|couldn't finish|Live search unavailable|stored stallion/i);
    assert.doesNotMatch(text, /"reply":""/);
  } finally {
    global.fetch = originalFetch;
    if (previous.ai == null) delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    else process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = previous.ai;
    if (previous.key == null) delete process.env.STAYBLZ_AI_API_KEY;
    else process.env.STAYBLZ_AI_API_KEY = previous.key;
    if (previous.base == null) delete process.env.STAYBLZ_AI_BASE_URL;
    else process.env.STAYBLZ_AI_BASE_URL = previous.base;
  }
});

test("Gemini routing picks the cheapest tier that fits the question", () => {
  assert.equal(engine.routeGeminiTier({ message: "Remind me tomorrow at 9am to check on our farrier invoice" }).tier, 1);
  assert.equal(engine.routeGeminiTier({ message: "Remind me tomorrow at 9am to check on our farrier invoice" }).search, false);
  assert.equal(engine.routeGeminiTier({ message: "Can you recommend a few stallions in the Stayblz Stallion Directory under a $15,000 stud fee for a sprint mare?" }).tier, 2);
  assert.equal(engine.routeGeminiTier({ message: "Can you recommend a few stallions in the Stayblz Stallion Directory under a $15,000 stud fee for a sprint mare?" }).search, false);
  assert.equal(engine.routeGeminiTier({ message: "How far is it from California to New Mexico?" }).tier, 2);
  assert.equal(engine.routeGeminiTier({ message: "Give me a pros and cons table for claiming versus buying" }).tier, 4);
  const live = engine.routeGeminiTier({ message: "What are the biggest Thoroughbred stakes races coming up this weekend in the US?" });
  assert.equal(live.tier, 3);
  assert.equal(live.search, true);
  const deep = engine.routeGeminiTier({ message: "Analyze this hip photo and pedigree", hasImages: true });
  assert.equal(deep.tier, 4);
  assert.match(engine.geminiUsageModelLabel(live), /\|t3\|gs1$/);
});

test("Google Search grounding stays off for Stayblz directory questions and on for weekend stakes", async () => {
  assert.equal(engine.assistantQuestionNeedsWebSearch("Can you recommend a few stallions in the Stayblz Stallion Directory under a $15,000 stud fee for a sprint mare?"), false);
  assert.equal(engine.assistantQuestionNeedsWebSearch("Remind me tomorrow at 9am to check on our farrier invoice"), false);
  assert.equal(engine.assistantQuestionNeedsWebSearch("What are the biggest Thoroughbred stakes races coming up this weekend in the US?"), true);
  assert.equal(engine.assistantQuestionNeedsWebSearch("What is Into Mischief's current stud fee?"), true);
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    gemini: process.env.GEMINI_API_KEY,
    provider: process.env.STAYBLZ_AI_PROVIDER,
    search: process.env.STAYBLZ_AI_WEB_SEARCH,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.GEMINI_API_KEY = "gemini-test-key";
  process.env.STAYBLZ_AI_PROVIDER = "gemini";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  const seen = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (geminiRequest(url)) {
      seen.push(JSON.parse(String(init.body)));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ reply: "This weekend's stakes card is listed from live search.", navigateTo: null, highlight: null, chips: [], unanswered: false }) }] } }],
        }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What are the biggest Thoroughbred stakes races coming up this weekend in the US?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.deepEqual(seen[0].tools, [{ google_search: {} }]);
    assert.equal(seen[0].generationConfig.thinkingConfig, undefined);
  } finally {
    global.fetch = originalFetch;
    if (previous.ai == null) delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    else process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = previous.ai;
    if (previous.gemini == null) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous.gemini;
    if (previous.provider == null) delete process.env.STAYBLZ_AI_PROVIDER;
    else process.env.STAYBLZ_AI_PROVIDER = previous.provider;
    if (previous.search == null) delete process.env.STAYBLZ_AI_WEB_SEARCH;
    else process.env.STAYBLZ_AI_WEB_SEARCH = previous.search;
  }
});
