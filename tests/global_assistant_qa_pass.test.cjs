const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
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
const gemini = require("../dist/lib/stayblzAiGeminiChat");
const prompt = require("../dist/lib/globalAssistantPrompt");
const grounding = require("../dist/lib/globalAssistantGrounding");
const contextLib = require("../dist/lib/globalAssistantContext");
const timeouts = require("../dist/lib/globalAssistantTimeouts");
const memory = require("../dist/lib/globalAssistantMemory");
const streamLib = require("../dist/lib/globalAssistantStream");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stallionReads;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query(
    `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, registry, registration, published_at, highlights)
     values ($1, 'Ann Archer', now(), 'published', 'Directory Star', 'quarter_horse', 'Star Farm', 'Texas', 'US-TX', 2026, 250000, 'AQHA', 'Q-100', now(), '{Sprint winner}'),
            ($1, 'Ann Archer', now(), 'published', 'Majestic Stay', 'quarter_horse', 'Stay Farm', 'Oklahoma', 'US-OK', 2026, 40000, 'AQHA', 'Q-400', now(), '{}'),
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
  grounding.clearAssistantPublishedStallionCache();
  stallionReads = 0;
});

function yaml11Scalar(raw) {
  const value = String(raw ?? "").trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  if (/^(?:y|Y|yes|Yes|YES|true|True|TRUE|on|On|ON)$/.test(value)) return true;
  if (/^(?:n|N|no|No|NO|false|False|FALSE|off|Off|OFF)$/.test(value)) return false;
  return value;
}

function geminiRequest(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.hostname === "generativelanguage.googleapis.com" ? parsed : null;
  } catch {
    return null;
  }
}

async function chat(message, route = "/dashboard") {
  const response = await fetch(origin + "/api/ai/assistant/chat", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ message, route }),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

function watchStallionReads() {
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "stallions") stallionReads += 1;
    return originalFrom(table);
  };
  return () => {
    supabase.from = originalFrom;
  };
}

test("unrelated sire comparison and pedigree prompts skip Stallion Directory lookup and append", async () => {
  const user = { id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test", profile: { firstName: "Ann", lastName: "Archer" } };
  const context = await contextLib.loadAssistantAccountContext(user, "/dashboard", null, null);
  const comparison = "Give me a 3-column Markdown table comparing Into Mischief, Gun Runner, and Curlin as sires";
  const pedigree = "What is Practical Joke's pedigree and Coolmore stud fee?";
  assert.equal(grounding.parseStallionAsk(comparison).directory, false);
  assert.equal(grounding.parseStallionAsk(pedigree).directory, false);
  assert.equal(grounding.wantsStayblzStallionDirectory(comparison), false);
  assert.equal(grounding.wantsStayblzStallionDirectory(pedigree), false);

  const restore = watchStallionReads();
  try {
    const compared = await grounding.loadLiveStayblzFacts({ userId: ann, message: comparison, context, stableId: null, route: "/dashboard" });
    const pedigreed = await grounding.loadLiveStayblzFacts({ userId: ann, message: pedigree, context, stableId: null, route: "/dashboard" });
    assert.equal(compared.directory, null);
    assert.equal(compared.stallions.length, 0);
    assert.equal(compared.publicStallions.length, 0);
    assert.equal(compared.ownedStallions.length, 0);
    assert.equal(pedigreed.directory, null);
    assert.equal(pedigreed.stallions.length, 0);
    assert.equal(grounding.groundedDirectoryReply(compared), null);
    assert.equal(grounding.groundedDirectoryReply(pedigreed), null);
    assert.equal(stallionReads, 0);
  } finally {
    restore();
  }

  const asked = await chat(comparison);
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.doesNotMatch(asked.data.reply, /Public Stayblz Stallion Directory matches|Owned stallions on this account|Majestic Stay/i);
  const feeAsk = await chat(pedigree);
  assert.equal(feeAsk.status, 200, JSON.stringify(feeAsk.data));
  assert.doesNotMatch(feeAsk.data.reply, /Public Stayblz Stallion Directory matches|Owned stallions on this account|Majestic Stay/i);
});

test("explicit Stayblz Stallion Directory prompts still look up and keep owned vs public separation", async () => {
  const user = { id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test", profile: { firstName: "Ann", lastName: "Archer" } };
  const context = await contextLib.loadAssistantAccountContext(user, "/stallions", null, null);
  const message = "Recommend a Thoroughbred stallion in the Stayblz Stallion Directory under $15,000 for a speed-oriented mare";
  const ask = grounding.parseStallionAsk(message);
  assert.equal(ask.directory, true);
  assert.equal(ask.breed, "thoroughbred");
  assert.equal(ask.feeMax, 15000);
  const restore = watchStallionReads();
  try {
    const facts = await grounding.loadLiveStayblzFacts({ userId: ann, message, context, stableId: null, route: "/stallions" });
    assert.equal(facts.directory.asked, true);
    assert.equal(facts.directory.publicMatchCount, 0);
    assert.equal(facts.publicStallions.length, 0);
    assert.equal(facts.ownedStallions.some((row) => row.name === "Directory Star"), true);
    assert.equal(facts.publicStallions.some((row) => row.name === "Too Dear"), false);
    assert.equal(facts.stallions.some((row) => row.name === "Too Dear"), false);
    assert.ok(stallionReads >= 1);
    const grounded = grounding.groundedDirectoryReply(facts);
    assert.match(grounded, /Owned stallions on this account/);
    assert.match(grounded, /Directory Star/);
    assert.match(grounded, /No public Stayblz Stallion Directory Thoroughbred listings under \$15,000/);
    assert.doesNotMatch(grounded, /Public Stayblz Stallion Directory matches/);
  } finally {
    restore();
  }
});

test("Gemini groundingChunks web URLs become clickable Markdown Sources links", async () => {
  const sources = gemini.geminiGroundingSources({
    candidates: [
      {
        groundingMetadata: {
          groundingChunks: [
            { web: { uri: "https://www.santa-anita.com/stakes", title: "Santa Anita" } },
            { web: { uri: "https://www.drf.com/news/g1", title: "DRF" } },
            { web: { uri: "https://www.bloodhorse.com/stakes", title: "BloodHorse" } },
            { web: { uri: "https://www.drf.com/news/g1", title: "DRF duplicate" } },
            { web: { uri: "http://insecure.example/skip", title: "Skip" } },
            { web: { uri: "not-a-url", title: "Nope" } },
          ],
        },
      },
    ],
  });
  assert.deepEqual(
    sources.map((row) => row.url),
    ["https://www.santa-anita.com/stakes", "https://www.drf.com/news/g1", "https://www.bloodhorse.com/stakes"],
  );
  const line = gemini.formatGeminiSourcesLine(sources);
  assert.match(line, /\[Santa Anita\]\(https:\/\/www\.santa-anita\.com\/stakes\)/);
  assert.match(line, /\[DRF\]\(https:\/\/www\.drf\.com\/news\/g1\)/);
  assert.match(line, /\[BloodHorse\]\(https:\/\/www\.bloodhorse\.com\/stakes\)/);
  assert.doesNotMatch(line, /http:\/\/insecure/);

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
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const geminiUrl = geminiRequest(url);
    if (geminiUrl) {
      const payload = {
        candidates: [
          {
            content: { parts: [{ text: "Santa Anita hosts several 2026 Grade 1 stakes. Sources: Santa Anita, DRF, BloodHorse." }] },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: "https://www.santa-anita.com/stakes", title: "Santa Anita" } },
                { web: { uri: "https://www.drf.com/news/g1", title: "DRF" } },
                { web: { uri: "https://www.bloodhorse.com/stakes", title: "BloodHorse" } },
              ],
            },
          },
        ],
      };
      if (geminiUrl.pathname.includes("streamGenerateContent")) {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Santa Anita hosts several 2026 Grade 1 stakes." }] } }] })}\n\n`));
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: " Sources: Santa Anita, DRF, BloodHorse." }] }, groundingMetadata: payload.candidates[0].groundingMetadata }] })}\n\n`));
            controller.close();
          },
        });
        return { ok: true, status: 200, body };
      }
      return { ok: true, status: 200, json: async () => payload };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await chat("What are the biggest 2026 Grade 1 stakes races and what are the sources?", "/dashboard");
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /\[Santa Anita\]\(https:\/\/www\.santa-anita\.com\/stakes\)/);
    assert.match(asked.data.reply, /\[DRF\]\(https:\/\/www\.drf\.com\/news\/g1\)/);
    assert.match(asked.data.reply, /\[BloodHorse\]\(https:\/\/www\.bloodhorse\.com\/stakes\)/);

    const streamed = await fetch(origin + "/api/ai/assistant/chat/stream", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "What are the biggest 2026 Grade 1 stakes races and what are the sources?", route: "/dashboard" }),
    });
    const text = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.match(text, /event: delta/);
    assert.match(text, /\[Santa Anita\]\(https:\/\/www\.santa-anita\.com\/stakes\)/);
    assert.match(text, /event: done/);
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

test("Stallion Directory lookup respects the tight timeout cap", async () => {
  assert.equal(timeouts.assistantDirectoryLookupMs() <= 2000, true);
  const previousHang = process.env.ASSISTANT_STALLION_LOOKUP_HANG_MS;
  const previousCap = process.env.ASSISTANT_DIRECTORY_LOOKUP_MS;
  process.env.ASSISTANT_STALLION_LOOKUP_HANG_MS = "8000";
  process.env.ASSISTANT_DIRECTORY_LOOKUP_MS = "180";
  const user = { id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test", profile: { firstName: "Ann", lastName: "Archer" } };
  const context = await contextLib.loadAssistantAccountContext(user, "/stallions", null, null);
  try {
    const started = Date.now();
    const facts = await grounding.loadLiveStayblzFacts({
      userId: ann,
      message: "Recommend a Thoroughbred stallion in the Stayblz Stallion Directory under $15,000 for a speed-oriented mare",
      context,
      stableId: null,
      route: "/stallions",
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1200, `directory lookup took ${elapsed}ms`);
    assert.equal(facts.directory.asked, true);
    assert.equal(facts.publicStallions.length, 0);
  } finally {
    if (previousHang == null) delete process.env.ASSISTANT_STALLION_LOOKUP_HANG_MS;
    else process.env.ASSISTANT_STALLION_LOOKUP_HANG_MS = previousHang;
    if (previousCap == null) delete process.env.ASSISTANT_DIRECTORY_LOOKUP_MS;
    else process.env.ASSISTANT_DIRECTORY_LOOKUP_MS = previousCap;
  }
});

test("Gemini chat workflow parses stayblz_ai_web_search default as the string on", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "../.github/workflows/stayblz-ai-gemini-chat-on.yml"), "utf8");
  const block = workflow.split("stayblz_ai_web_search:")[1] ?? "";
  const match = block.match(/default:\s*(.+)/);
  assert.ok(match, "stayblz_ai_web_search default is missing");
  const parsed = yaml11Scalar(match[1]);
  assert.equal(parsed, "on");
  assert.equal(typeof parsed, "string");
  assert.match(workflow, /default:\s*"on"/);
  assert.match(workflow, /true\|yes\|1\) search=on/);
  assert.match(workflow, /false\|no\|0\) search=off/);
});

test("prompt forbids inventing Stayblz directory listings and mixed stud fees", () => {
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /Never claim a stallion has a Stayblz Stallion Directory listing/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /Never contradict yourself on a stud fee/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /Coolmore, Spendthrift/);
});

test("SSE stream opens with required headers, a connected comment, and keep-alive heartbeats", async () => {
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
    const streamed = await fetch(origin + "/api/ai/assistant/chat/stream", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "What are the biggest Thoroughbred stakes races coming up this weekend in the US?", route: "/dashboard" }),
    });
    const text = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.match(String(streamed.headers.get("content-type")), /text\/event-stream/);
    assert.equal(streamed.headers.get("cache-control"), "no-cache, no-transform");
    assert.equal(streamed.headers.get("connection"), "keep-alive");
    assert.equal(streamed.headers.get("x-accel-buffering"), "no");
    assert.match(text, /^: connected\n\n/);
    assert.match(text, /: keep-alive\n\n/);
    assert.equal(timeouts.assistantSseKeepaliveMs() <= 5000, true);
    assert.equal(streamLib.ASSISTANT_SSE_HEADERS["Content-Encoding"], "identity");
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

test("Gemini chat streams with alt=sse and a fast thinkingConfig, then falls back if rejected", async () => {
  assert.deepEqual(gemini.geminiChatThinkingConfig("gemini-3.8-flash"), { thinkingLevel: "minimal" });
  assert.deepEqual(gemini.geminiChatThinkingConfig("gemini-2.5-flash"), { thinkingBudget: 0 });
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
    const geminiUrl = geminiRequest(url);
    if (geminiUrl) {
      const body = JSON.parse(String(init.body));
      seen.push({ url: String(url), body });
      if (seen.length === 1) {
        return { ok: false, status: 400, json: async () => ({ error: { message: "invalid thinkingConfig" } }) };
      }
      const payload = {
        candidates: [{ content: { parts: [{ text: JSON.stringify({ reply: "Santa Anita hosts the Malibu and La Brea this weekend.", navigateTo: null, highlight: null, chips: [], unanswered: false }) }] } }],
      };
      if (geminiUrl.pathname.includes("streamGenerateContent")) {
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
              controller.close();
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => payload };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await chat("How far is it from California to New Mexico?");
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /Santa Anita|Malibu|La Brea|California|New Mexico/);
    assert.match(seen[0].url, /streamGenerateContent/);
    assert.match(seen[0].url, /alt=sse/);
    assert.equal(seen[0].body.generationConfig.thinkingConfig.thinkingLevel, "minimal");
    assert.equal(seen[1].body.generationConfig.thinkingConfig.thinkingBudget, 0);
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

test("Santa Anita stakes prompts do not inject unrelated Stayblz race-card tracks", async () => {
  const message = "What Grade 1 stakes are running at Santa Anita this weekend?";
  assert.equal(grounding.namedTrackInMessage(message), "santa-anita");
  const mixed = [
    { date: "2026-12-26", track: "Santa Anita", raceName: "Malibu Stakes", raceNumber: 8, purse: "$300,000" },
    { date: "2026-12-26", track: "Belmont Park", raceName: "Unrelated Belmont", raceNumber: 7, purse: "$150,000" },
    { date: "2026-12-27", track: "Oaklawn Park", raceName: "Oaklawn Stake", raceNumber: 9, purse: "$200,000" },
    { date: "2026-12-26", track: "Laurel Park", raceName: "Laurel Stake", raceNumber: 6, purse: "$100,000" },
    { date: "2026-12-27", track: "Turf Paradise", raceName: "Turf Paradise Stake", raceNumber: 8, purse: "$75,000" },
  ];
  const matched = grounding.filterWeekendStakesForMessage(mixed, message);
  assert.deepEqual(matched.map((row) => row.track), ["Santa Anita"]);
  const empty = grounding.filterWeekendStakesForMessage(mixed.filter((row) => row.track !== "Santa Anita"), message);
  assert.equal(empty.length, 0);
  assert.equal(grounding.groundedWeekendStakesReply({ weekendStakes: empty }, "Saturday, December 26, 2026"), null);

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
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const geminiUrl = geminiRequest(url);
    if (geminiUrl) {
      const payload = {
        candidates: [
          {
            content: { parts: [{ text: "Santa Anita's Grade 1 weekend card is led by the Malibu Stakes." }] },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: "https://www.santa-anita.com/stakes", title: "Santa Anita" } },
                { web: { uri: "https://www.drf.com/news/g1", title: "DRF" } },
              ],
            },
          },
        ],
      };
      if (geminiUrl.pathname.includes("streamGenerateContent")) {
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Santa Anita's Grade 1 weekend card is led by the Malibu Stakes." }] } }] })}\n\n`));
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
              controller.close();
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => payload };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await chat(message);
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /\[Santa Anita\]\(https:\/\/www\.santa-anita\.com\/stakes\)/);
    assert.match(asked.data.reply, /\[DRF\]\(https:\/\/www\.drf\.com\/news\/g1\)/);
    assert.doesNotMatch(asked.data.reply, /Belmont|Oaklawn|Laurel|Turf Paradise|Stayblz card/i);

    const streamed = await fetch(origin + "/api/ai/assistant/chat/stream", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ message, route: "/dashboard" }),
    });
    const text = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.match(text, /\[Santa Anita\]\(https:\/\/www\.santa-anita\.com\/stakes\)/);
    assert.doesNotMatch(text, /Belmont|Oaklawn|Laurel|Turf Paradise/);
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

test("source links collapse duplicate bare domains and streamed fences never flash", async () => {
  const sources = gemini.geminiGroundingSources({
    candidates: [
      {
        groundingMetadata: {
          groundingChunks: [
            { web: { uri: "https://www.coolmore.com/stallions/a", title: "coolmore.com" } },
            { web: { uri: "https://coolmore.com/stallions/b", title: "coolmore.com" } },
            { web: { uri: "https://www.coolmore.com/", title: "www.coolmore.com" } },
            { web: { uri: "https://www.bloodhorse.com/horse/1", title: "bloodhorse.com" } },
            { web: { uri: "https://bloodhorse.com/horse/2", title: "bloodhorse.com" } },
            { web: { uri: "https://www.spendthriftfarm.com/stallions", title: "spendthrift" } },
            { web: { uri: "https://spendthriftfarm.com/fees", title: "spendthrift" } },
          ],
        },
      },
    ],
  });
  assert.equal(sources.length, 3);
  const line = gemini.formatGeminiSourcesLine(sources);
  assert.match(line, /\[Coolmore\]\(https:\/\//);
  assert.match(line, /\[BloodHorse\]\(https:\/\//);
  assert.match(line, /\[Spendthrift\]\(https:\/\//);
  assert.equal((line.match(/coolmore\.com/gi) ?? []).length, 1);
  assert.equal((line.match(/bloodhorse\.com/gi) ?? []).length, 1);
  assert.doesNotMatch(line, /\[coolmore\.com\]/i);
  assert.doesNotMatch(line, /\[bloodhorse\.com\]/i);
  assert.doesNotMatch(line, /\[spendthrift\]/);

  assert.equal(streamLib.stripAssistantMarkdownFences("```json\nPractical Joke stands at Coolmore.\n```"), "Practical Joke stands at Coolmore.");
  assert.equal(streamLib.nextReplyDelta("```json\nPractical Joke", "").delta.includes("```"), false);
  assert.equal(prompt.formatAssistantText("```json\nFee is $100,000.\n```"), "Fee is $100,000.");

  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    gemini: process.env.GEMINI_API_KEY,
    provider: process.env.STAYBLZ_AI_PROVIDER,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.GEMINI_API_KEY = "gemini-test-key";
  process.env.STAYBLZ_AI_PROVIDER = "gemini";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const geminiUrl = geminiRequest(url);
    if (geminiUrl) {
      const reply = "```json\nPractical Joke stands at Coolmore for $100,000.\n```";
      if (geminiUrl.pathname.includes("streamGenerateContent")) {
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "```json\n" }] } }] })}\n\n`));
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: reply.slice(8) }] } }] })}\n\n`));
              controller.close();
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: reply }] } }] }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await chat("What is Practical Joke's pedigree and Coolmore stud fee?");
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.doesNotMatch(asked.data.reply, /```/);
    assert.match(asked.data.reply, /Practical Joke/);

    const streamed = await fetch(origin + "/api/ai/assistant/chat/stream", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "What is Practical Joke's pedigree and Coolmore stud fee?", route: "/dashboard" }),
    });
    const text = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.doesNotMatch(text, /```json/);
    assert.match(text, /Practical Joke/);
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
