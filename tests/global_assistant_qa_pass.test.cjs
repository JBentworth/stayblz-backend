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
