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
delete process.env.SPEECH_REQUEST_TIMEOUT_MS;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const providers = require("../dist/lib/stayblzAiProviderStatus");
const speech = require("../dist/lib/assistantSpeech");
const engine = require("../dist/lib/stayblzAiEngine");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  const stable = (await db.query("insert into member_stables(name, owner_id) values ('Ann Barn', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stable, ann]);
  await db.query(
    `insert into owner_horses (owner_id, name, breed, sex, foaled_year)
     values ($1, 'Papered Mare', 'Thoroughbred', 'mare', 2018)`,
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
  providers.resetStayblzAiProviderStatusForTests();
  delete process.env.STAYBLZ_AI_API_KEY;
  delete process.env.XAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.STAYBLZ_AI_BASE_URL;
  delete process.env.STAYBLZ_AI_MODEL;
  delete process.env.SPEECH_REQUEST_TIMEOUT_MS;
  delete process.env.STAYBLZ_AI_TOOLS_GEMINI;
});

async function call(path, { method = "GET", body, raw = false } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (raw) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, contentType: response.headers.get("content-type"), bytes };
  }
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

function geminiInvoiceJson() {
  return {
    candidates: [{
      content: {
        parts: [{
          text: JSON.stringify({
            items: [{ description: "Farrier reset", quantity: 1, unitPriceCents: 4000, category: "farrier" }],
            clientMessageDraft: "Draft only.",
            notChecked: [],
          }),
        }],
      },
    }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8 },
  };
}

function geminiSpeechJson() {
  const pcm = Buffer.alloc(8, 1);
  return {
    candidates: [{
      content: {
        parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } }],
      },
    }],
  };
}

function xaiInvoiceJson() {
  return {
    choices: [{
      message: {
        content: JSON.stringify({
          items: [{ description: "Farrier reset", quantity: 1, unitPriceCents: 4000, category: "farrier" }],
          clientMessageDraft: "Draft only.",
          notChecked: [],
        }),
      },
    }],
    usage: { prompt_tokens: 9, completion_tokens: 6 },
  };
}

function mockFetch(handler) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    const target = String(url);
    const host = new URL(target).hostname;
    if (host === "127.0.0.1" || host === "localhost") return originalFetch(url, init);
    calls.push({ url: target, init, body: init?.body ? JSON.parse(String(init.body)) : null });
    return handler(target, init, calls);
  };
  return {
    calls,
    restore() {
      global.fetch = originalFetch;
    },
  };
}

test("invoice draft uses Gemini JSON mode when GEMINI_API_KEY is set", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.STAYBLZ_AI_MODEL = "gemini-3.8-flash";
  process.env.XAI_API_KEY = "test-xai-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  const mocked = mockFetch(async (url) => {
    const host = new URL(url).hostname;
    assert.equal(host, "generativelanguage.googleapis.com");
    assert.match(url, /gemini-3\.8-flash:generateContent/);
    return new Response(JSON.stringify(geminiInvoiceJson()), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  try {
    const drafted = await call("/api/ai/note-to-invoice", { method: "POST", body: { note: "Farrier reset for Papered Mare, $40." } });
    assert.equal(drafted.status, 200, JSON.stringify(drafted.data));
    assert.equal(drafted.data.items[0].unitPriceCents, 4000);
    assert.equal(drafted.data.items[0].category, "farrier");
    assert.equal(drafted.data.sent, false);
    assert.equal(mocked.calls.length, 1);
    assert.equal(mocked.calls[0].body.generationConfig.responseMimeType, "application/json");
    assert.equal(mocked.calls[0].init.headers["x-goog-api-key"], "test-gemini-key");
    const health = await call("/api/status");
    assert.equal(health.data.stayblzAi.gemini, "ok");
    assert.equal(health.data.stayblzAi.geminiHttpStatus, 200);
  } finally {
    mocked.restore();
  }
});

test("speech uses Gemini TTS as the primary natural-speech path", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.XAI_API_KEY = "test-xai-key";
  const mocked = mockFetch(async (url, init) => {
    const host = new URL(url).hostname;
    assert.equal(host, "generativelanguage.googleapis.com");
    assert.match(url, /generateContent/);
    assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
    return new Response(JSON.stringify(geminiSpeechJson()), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  try {
    const spoken = await call("/api/ai/assistant/speech", { method: "POST", raw: true, body: { text: "Ada owes $500." } });
    assert.equal(spoken.status, 200);
    assert.match(spoken.contentType, /audio\/wav/);
    assert.equal(spoken.bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(mocked.calls.length, 1);
    const health = await call("/api/status");
    assert.equal(health.data.stayblzAi.gemini, "ok");
  } finally {
    mocked.restore();
  }
});

test("invoice draft falls back to xAI after a Gemini 402", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.STAYBLZ_AI_MODEL = "gemini-3.8-flash";
  process.env.XAI_API_KEY = "test-xai-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
  const mocked = mockFetch(async (url) => {
    const host = new URL(url).hostname;
    if (host === "generativelanguage.googleapis.com") return new Response("payment required", { status: 402 });
    assert.equal(host, "api.x.ai");
    assert.match(url, /\/chat\/completions$/);
    return new Response(JSON.stringify(xaiInvoiceJson()), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  try {
    const drafted = await call("/api/ai/note-to-invoice", { method: "POST", body: { note: "Farrier reset, $40." } });
    assert.equal(drafted.status, 200, JSON.stringify(drafted.data));
    assert.equal(drafted.data.items[0].unitPriceCents, 4000);
    assert.equal(mocked.calls.some((row) => new URL(row.url).hostname === "generativelanguage.googleapis.com"), true);
    assert.equal(mocked.calls.some((row) => new URL(row.url).hostname === "api.x.ai"), true);
    const health = await call("/api/status");
    assert.equal(health.data.stayblzAi.gemini, "payment_required");
    assert.equal(health.data.stayblzAi.geminiHttpStatus, 402);
    assert.equal(health.data.stayblzAi.xai, "ok");
  } finally {
    mocked.restore();
  }
});

test("speech falls back to xAI after a Gemini 402", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.XAI_API_KEY = "test-xai-key";
  const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
  const mocked = mockFetch(async (url) => {
    const host = new URL(url).hostname;
    if (host === "generativelanguage.googleapis.com") return new Response("payment required", { status: 402 });
    assert.equal(host, "api.x.ai");
    return new Response(mp3, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
  });
  try {
    const spoken = await call("/api/ai/assistant/speech", { method: "POST", raw: true, body: { text: "Read this aloud." } });
    assert.equal(spoken.status, 200);
    assert.match(spoken.contentType, /audio\/mpeg/);
    const health = await call("/api/status");
    assert.equal(health.data.stayblzAi.gemini, "payment_required");
    assert.equal(health.data.stayblzAi.xai, "ok");
  } finally {
    mocked.restore();
  }
});

test("invoice draft returns the existing graceful error when Gemini and xAI both fail", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.XAI_API_KEY = "test-xai-key";
  process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  const mocked = mockFetch(async () => new Response("no", { status: 402 }));
  try {
    const drafted = await call("/api/ai/note-to-invoice", { method: "POST", body: { note: "Farrier reset, $40." } });
    assert.equal(drafted.status, 503, JSON.stringify(drafted.data));
    assert.equal(drafted.data.code, "invoice_draft_unavailable");
    assert.match(drafted.data.error, /invoice draft couldn't be generated/);
    const health = await call("/api/status");
    assert.equal(health.data.stayblzAi.gemini, "payment_required");
    assert.equal(health.data.stayblzAi.xai, "payment_required");
  } finally {
    mocked.restore();
  }
});

test("speech returns speech_unavailable when Gemini and xAI both fail", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.XAI_API_KEY = "test-xai-key";
  const mocked = mockFetch(async () => new Response("no", { status: 500 }));
  try {
    const spoken = await call("/api/ai/assistant/speech", { method: "POST", body: { text: "Read this aloud." } });
    assert.equal(spoken.status, 503, JSON.stringify(spoken.data));
    assert.equal(spoken.data.code, "speech_unavailable");
    assert.match(spoken.data.error, /couldn't be read aloud/);
  } finally {
    mocked.restore();
  }
});

test("speech timeout returns 503 speech_unavailable JSON instead of hanging", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.XAI_API_KEY = "test-xai-key";
  process.env.SPEECH_REQUEST_TIMEOUT_MS = "400";
  assert.equal(speech.speechRequestTimeoutMs(), 400);
  const mocked = mockFetch(() => new Promise(() => {}));
  const started = Date.now();
  try {
    const spoken = await call("/api/ai/assistant/speech", { method: "POST", body: { text: "Read this aloud." } });
    const elapsed = Date.now() - started;
    assert.equal(spoken.status, 503, JSON.stringify(spoken.data));
    assert.equal(spoken.data.code, "speech_unavailable");
    assert.match(spoken.data.error, /read the text on screen/);
    assert.ok(elapsed < 2_000, `speech hung for ${elapsed}ms`);
  } finally {
    mocked.restore();
  }
});

test("default speech request timeout stays about 8 seconds", () => {
  delete process.env.SPEECH_REQUEST_TIMEOUT_MS;
  assert.equal(speech.SPEECH_REQUEST_TIMEOUT_MS, 8000);
  assert.equal(speech.speechRequestTimeoutMs(), 8000);
});

test("provider order is Gemini first only for invoice drafts and speech", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.STAYBLZ_AI_MODEL = "gemini-3.8-flash";
  process.env.XAI_API_KEY = "test-xai-key";
  process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  delete process.env.STAYBLZ_AI_TOOLS_GEMINI;

  assert.equal(engine.stayblzAiGeminiFirst("invoice_draft"), true);
  for (const feature of ["barn_copilot", "sale_hip_analyze", "stallion_match", "race_briefing", "listing_writer", "claiming_value"]) {
    assert.equal(engine.stayblzAiGeminiFirst(feature), false, feature);
  }

  const user = { id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" };
  const hostsFor = async (feature) => {
    const mocked = mockFetch(async (url) => {
      const host = new URL(url).hostname;
      if (host === "generativelanguage.googleapis.com") {
        return new Response(JSON.stringify(geminiInvoiceJson()), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify(xaiInvoiceJson()), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    try {
      await engine.runStayblzAi(user, feature, "Return JSON.", { note: "Farrier reset, $40." }, { meter: false });
      return mocked.calls.map((row) => new URL(row.url).hostname);
    } finally {
      mocked.restore();
    }
  };

  assert.deepEqual(await hostsFor("invoice_draft"), ["generativelanguage.googleapis.com"]);
  for (const feature of ["barn_copilot", "sale_hip_analyze", "stallion_match", "race_briefing", "listing_writer", "claiming_value"]) {
    assert.deepEqual(await hostsFor(feature), ["api.x.ai"], feature);
  }

  const speechMock = mockFetch(async (url) => {
    const host = new URL(url).hostname;
    assert.equal(host, "generativelanguage.googleapis.com");
    return new Response(JSON.stringify(geminiSpeechJson()), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  try {
    const spoken = await call("/api/ai/assistant/speech", { method: "POST", raw: true, body: { text: "Read this aloud." } });
    assert.equal(spoken.status, 200);
    assert.deepEqual(speechMock.calls.map((row) => new URL(row.url).hostname), ["generativelanguage.googleapis.com"]);
  } finally {
    speechMock.restore();
  }
});
