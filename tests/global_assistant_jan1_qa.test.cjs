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
const plan = require("../dist/lib/barnAssistantPlan");
const grounding = require("../dist/lib/globalAssistantGrounding");
const engine = require("../dist/lib/stayblzAiEngine");
const gemini = require("../dist/lib/stayblzAiGeminiChat");
const nav = require("../dist/lib/globalAssistantNav");
const format = require("../dist/lib/globalAssistantFormat");
const speech = require("../dist/lib/assistantSpeech");
const memory = require("../dist/lib/globalAssistantMemory");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA, clientA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Supreme Q Racing', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  clientA = (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Ada', 'ada@example.test', $2) returning id", [stableA, ann])).rows[0].id;
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'SQ-1', $2, 10000, 0, '2026-11-01', '{"name":"Ada"}')`,
    [stableA, clientA],
  );
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'barn_assistant', 'Anna', 4900, 'monthly', '2026-12-17')`,
    [stableA, ann],
  );
  await db.query(
    `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, registry, registration, published_at, highlights)
     values ($1, 'Ann Archer', now(), 'published', 'Dash For Cash', 'quarter_horse', 'Speed Farm', 'Texas', 'US-TX', 2026, 250000, 'AQHA', 'Q-100', now(), '{Sprint winner}'),
            ($1, 'Ann Archer', now(), 'published', 'First Down Dash', 'quarter_horse', 'Dash Farm', 'Oklahoma', 'US-OK', 2026, 400000, 'AQHA', 'Q-200', now(), '{Speed}'),
            ($1, 'Ann Archer', now(), 'published', 'Corona Cartel', 'quarter_horse', 'Cartel Farm', 'Texas', 'US-TX', 2026, 350000, 'AQHA', 'Q-300', now(), '{Sprint}')`,
    [ann],
  );
  try {
    await db.exec("alter table stayblz_ai_usage_logs drop constraint if exists stayblz_ai_usage_logs_feature_check");
    await db.exec(`alter table stayblz_ai_usage_logs add constraint stayblz_ai_usage_logs_feature_check check (feature in (
      'barn_copilot', 'sale_hip_analyze', 'stallion_match', 'race_briefing', 'invoice_draft', 'listing_writer', 'claiming_value', 'global_assistant'
    ))`);
  } catch {
    // Older inline checks still let the rest of the suite run.
  }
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

test("P0 stakes questions need web search, honor a 7-day window, and never cite vertexaisearch hosts", async () => {
  const prompt = "List graded stakes races in the US in the next 7 days (TB and QH) with race, track, date, purse, and cite sources.";
  assert.equal(engine.assistantQuestionNeedsWebSearch(prompt), true);
  assert.equal(engine.routeGeminiTier({ message: prompt }).search, true);
  const window = grounding.stakesWindowForMessage(prompt, "2027-01-01");
  assert.equal(window.from, "2027-01-01");
  assert.equal(window.to, "2027-01-07");
  assert.equal(window.weekendOnly, false);
  assert.equal(grounding.tidyStakesRaceName("Ladies S. Stakes S. Stakes"), "Ladies S. Stakes");
  const card = grounding.groundedWeekendStakesReply(
    { weekendStakes: [{ date: "2027-01-01", track: "Belmont Park", raceName: "Ladies S. Stakes", purse: "$100,000", breed: "TB" }] },
    "Friday, January 1, 2027",
    prompt,
  );
  assert.match(card, /next 7 days/);
  assert.doesNotMatch(card, /this weekend/);
  assert.doesNotMatch(card, /S\. Stakes S\. Stakes/);

  const sources = gemini.geminiGroundingSources({
    candidates: [{
      groundingMetadata: {
        groundingChunks: [
          { web: { uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc", title: "drf.com" } },
          { web: { uri: "https://www.equibase.com/stakes", title: "Equibase" } },
        ],
      },
    }],
  });
  assert.equal(sources.some((row) => /vertexaisearch/i.test(row.url)), false);
  assert.equal(sources.some((row) => row.url === "https://drf.com" || row.url === "https://drf.com/"), true);
  const line = gemini.formatGeminiSourcesLine(sources);
  assert.match(line, /\[DRF\]\(https:\/\/drf\.com\)|\[drf\.com\]\(https:\/\/drf\.com\)|DRF/);
  assert.doesNotMatch(line, /vertexaisearch/);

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
          candidates: [{
            content: { parts: [{ text: "Graded TB and QH stakes in the next 7 days include the Example Derby at Santa Anita on January 3, purse $200,000." }] },
            groundingMetadata: {
              groundingChunks: [{ web: { uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/xyz", title: "equibase.com" } }],
            },
          }],
        }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await call("/api/ai/assistant/chat", { method: "POST", body: { message: prompt, route: "/dashboard" } });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(seen[0].tools[0].google_search != null, true);
    assert.match(asked.data.reply, /Example Derby|Santa Anita|January 3/);
    assert.match(asked.data.reply, /\[(?:Equibase|equibase\.com)\]\(https:\/\/equibase\.com\/?\)/);
    assert.doesNotMatch(asked.data.reply, /vertexaisearch/);
    assert.doesNotMatch(asked.data.reply, /this weekend/);
    assert.doesNotMatch(asked.data.reply, /Stayblz card for this weekend/);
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

test("P1 Foaling Tracker how-to returns 3 nav bullets and a tappable link", async () => {
  const prompt = "In exactly 3 bullet points, how do I open the Foaling Tracker? No other text.";
  const howTo = nav.assistantNavHowTo(prompt);
  assert.ok(howTo);
  assert.match(howTo.reply, /MY BARN/);
  assert.match(howTo.reply, /Reproduction/);
  assert.match(howTo.reply, /Foaling/);
  assert.match(howTo.reply, /\[Foaling Tracker\]\(\/workspace\/reproduction\?tab=foaling\)/);
  assert.doesNotMatch(howTo.reply, /Breeding|Stallions & Breeding/);
  assert.equal((howTo.reply.match(/^- /gm) || []).length, 3);

  const asked = await call("/api/ai/assistant/chat", { method: "POST", body: { message: prompt, route: "/dashboard" } });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.doesNotMatch(asked.data.reply, /couldn't reach the AI service/i);
  assert.match(asked.data.reply, /MY BARN/);
  assert.match(asked.data.reply, /\[Foaling Tracker\]\(\/workspace\/reproduction\?tab=foaling\)/);
  assert.equal((asked.data.reply.match(/^- /gm) || []).length, 3);

  const streamed = await fetch(origin + "/api/ai/assistant/chat/stream", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ message: prompt, route: "/dashboard" }),
  });
  const text = await streamed.text();
  assert.equal(streamed.status, 200);
  assert.match(text, /Foaling Tracker/);
  assert.doesNotMatch(text, /couldn't reach the AI service/i);
});

test("P1 stallion table prompts keep count, columns, and no other text", async () => {
  const prompt = "Recommend 3 Quarter Horse stallions for a speed-bred mare. Markdown table with columns Stallion | Stud fee | Why. No other text.";
  assert.equal(grounding.parseStallionAsk(prompt).directory, true);
  assert.equal(grounding.parseStallionAsk(prompt).breed, "quarter_horse");
  assert.equal(format.parseAssistantFormatAsk(prompt).table, true);
  assert.equal(format.parseAssistantFormatAsk(prompt).noOtherText, true);

  const asked = await call("/api/ai/assistant/chat", { method: "POST", body: { message: prompt, route: "/dashboard" } });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /\| Stallion \| Stud fee \| Why \|/);
  assert.match(asked.data.reply, /Dash For Cash|First Down Dash|Corona Cartel/);
  const rows = asked.data.reply.split("\n").filter((line) => /^\|/.test(line) && !/Stallion \| Stud fee/.test(line) && !/---/.test(line));
  assert.equal(rows.length, 3);
  assert.doesNotMatch(asked.data.reply, /Owned stallions on this account|Public Stayblz Stallion Directory matches/);
  assert.doesNotMatch(asked.data.reply, /^Hi |Sources:/m);
});

test("P1 late-fee request proposes the late-fee card, not client reminders", async () => {
  const prompt = "Add a $25 late fee to Ada's invoice.";
  const intent = plan.planAssistantTurn(prompt);
  assert.equal(intent.kind, "late_fee");
  assert.equal(intent.amountCents, 2500);
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: prompt, route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.doesNotMatch(asked.data.reply, /remind/i);
  assert.notEqual(asked.data.pendingAction?.kind, "send_reminders");
  assert.notEqual(asked.data.pendingAction?.kind, "save_late_fee_rule");
  assert.match(String(asked.data.pendingAction?.kind ?? ""), /late_fee/);
  assert.match(String(asked.data.pendingAction?.title ?? ""), /late[- ]fee/i);
  assert.match(String(asked.data.pendingAction?.summary ?? ""), /invoice|SQ-1/i);
});

test("P1 confirm and cancel resolve the barn from the action token", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Ada's invoice.", route: "/workspace/billing", stableId: stableA },
  });
  const actionId = asked.data.pendingAction?.id;
  assert.ok(actionId, JSON.stringify(asked.data));
  const cancelled = await call(`/api/ai/assistant/actions/${actionId}/cancel`, { method: "POST", body: {} });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  assert.notEqual(cancelled.data.code, "stable_required");

  const again = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Ada's invoice.", route: "/workspace/billing", stableId: stableA },
  });
  const confirmId = again.data.pendingAction?.id;
  assert.ok(confirmId, JSON.stringify(again.data));
  const confirmed = await call(`/api/ai/assistant/actions/${confirmId}/confirm`, { method: "POST", body: { confirm: true } });
  assert.notEqual(confirmed.status, 403, JSON.stringify(confirmed.data));
  assert.notEqual(confirmed.data?.code, "stable_required");
});

test("P2 invoice how-to lists numbered Barn office steps and never names FEATURE_SMS", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "How do I send an invoice?", route: "/dashboard" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /MY BARN/);
  assert.match(asked.data.reply, /Barn office/);
  assert.match(asked.data.reply, /New invoice/);
  assert.match(asked.data.reply, /Bill to/);
  assert.match(asked.data.reply, /Save and send/);
  assert.match(asked.data.reply, /Save draft/);
  assert.match(asked.data.reply, /Send invoice by text/);
  assert.match(asked.data.reply, /Drafts/);
  assert.doesNotMatch(asked.data.reply, /FEATURE_SMS/);
});

test("P2 speech falls back to the Stayblz xAI key after chat moved to Gemini", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.STAYBLZ_AI_PROVIDER = "gemini";
  process.env.STAYBLZ_AI_BASE_URL = "https://generativelanguage.googleapis.com";
  process.env.STAYBLZ_AI_API_KEY = "xai-stayblz-key";
  delete process.env.XAI_API_KEY;
  const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const host = new URL(String(url)).hostname;
    if (host === "127.0.0.1" || host === "localhost") return originalFetch(url, init);
    if (host === "generativelanguage.googleapis.com") return new Response("nope", { status: 402 });
    assert.equal(host, "api.x.ai");
    assert.equal(init.headers.Authorization, "Bearer xai-stayblz-key");
    return new Response(mp3, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
  };
  try {
    const spoken = await fetch(origin + "/api/ai/assistant/speech", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Read this aloud." }),
    });
    assert.equal(spoken.status, 200);
    assert.equal(speech.assistantSpeechConfigured(), true);
  } finally {
    global.fetch = originalFetch;
    delete process.env.GEMINI_API_KEY;
    delete process.env.STAYBLZ_AI_PROVIDER;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_API_KEY;
  }
});

test("a built-in how-to answer does not add a usage-log row", async () => {
  const before = await db.query("select count(*)::int as n from stayblz_ai_usage_logs where user_id=$1 and feature='global_assistant'", [ann]);
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "How do I send an invoice?", route: "/dashboard" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.ok(asked.data.usage);
  const after = await db.query("select count(*)::int as n from stayblz_ai_usage_logs where user_id=$1 and feature='global_assistant'", [ann]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

test("chat turns are metered and the reply exposes remaining quota", async () => {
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
    try {
      if (new URL(String(url)).hostname === "generativelanguage.googleapis.com") {
        const json = JSON.stringify({ reply: "Check the claiming price and the last start.", unanswered: false });
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: json }] } }] })}\n\n`));
            controller.close();
          },
        });
        return { ok: true, status: 200, body, json: async () => ({ candidates: [{ content: { parts: [{ text: json }] } }] }) };
      }
    } catch {
      // Local test server calls stay on the real fetch.
    }
    return originalFetch(url, init);
  };
  try {
    const beforeLog = await db.query("select count(*)::int as n from stayblz_ai_usage_logs where user_id=$1 and feature='global_assistant'", [ann]);
    const baseline = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "How do I send an invoice?", route: "/dashboard" },
    });
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What should I check before a claiming race?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /claiming price|last start/i);
    assert.equal(asked.data.usage.remaining, baseline.data.usage.remaining - 1);
    const afterLog = await db.query("select count(*)::int as n from stayblz_ai_usage_logs where user_id=$1 and feature='global_assistant'", [ann]);
    assert.equal(afterLog.rows[0].n, beforeLog.rows[0].n + 1);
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

test("GET /api/notifications/alerts retries a failed list instead of failing the first read", async () => {
  const originalRpc = supabase.rpc.bind(supabase);
  let calls = 0;
  supabase.rpc = async (name, args) => {
    if (name === "chat_alerts_list") {
      calls += 1;
      if (calls === 1) return { data: null, error: { message: "database_busy", code: "57014" } };
    }
    return originalRpc(name, args);
  };
  try {
    const listed = await call("/api/notifications/alerts?all=1");
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    assert.equal(Array.isArray(listed.data.items), true);
    assert.ok(calls >= 2);
  } finally {
    supabase.rpc = originalRpc;
  }
});
