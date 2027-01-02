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

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, supreme, lg, steveSupreme, steveLg;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  supreme = (await db.query("insert into member_stables(name, owner_id) values ('Supreme Q Racing', $1) returning id", [ann])).rows[0].id;
  lg = (await db.query("insert into member_stables(name, owner_id) values ('LG Racing', $1) returning id", [ann])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner'), ($3, $2, 'Ann Archer', 'owner')",
    [supreme, ann, lg],
  );
  steveSupreme = (await db.query("insert into billing_clients(stable_id, name, created_by) values ($1, 'Steve Berry', $2) returning id", [supreme, ann])).rows[0].id;
  steveLg = (await db.query("insert into billing_clients(stable_id, name, created_by) values ($1, 'Steve Berry', $2) returning id", [lg, ann])).rows[0].id;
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
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_TTS_MODEL;
  delete process.env.XAI_API_KEY;
  delete process.env.STAYBLZ_AI_API_KEY;
  delete process.env.STAYBLZ_AI_MODEL;
});

async function call(path, { body, stable, raw = false } = {}) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
  if (raw) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, contentType: response.headers.get("content-type"), bytes, data: null };
  }
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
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

function invoiceJson() {
  return {
    candidates: [{
      content: {
        parts: [{
          text: JSON.stringify({
            items: [
              { description: "Stall board", quantity: 2, unitPriceCents: 4000, category: "board" },
              { description: "Farrier trim", quantity: 1, unitPriceCents: 6000, category: "farrier" },
              { description: "Wormer", quantity: 1, unitPriceCents: 1500, category: "vet" },
            ],
            clientMessageDraft: "Draft only.",
            notChecked: [],
          }),
        }],
      },
    }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 30 },
  };
}

test("note-to-invoice bills Steve Berry in the active stable only", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.STAYBLZ_AI_MODEL = "gemini-3.8-flash";
  const mocked = mockFetch(async (url, init) => {
    assert.equal(new URL(url).hostname, "generativelanguage.googleapis.com");
    const body = JSON.parse(String(init.body ?? "{}"));
    assert.equal(body.generationConfig.responseMimeType, "application/json");
    assert.equal(body.generationConfig.responseSchema.required[0], "items");
    assert.equal(body.tools, undefined);
    assert.equal(String(body.systemInstruction.parts[0].text).includes("NEVER fabricate"), false);
    return new Response(JSON.stringify(invoiceJson()), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  try {
    const drafted = await call("/api/ai/note-to-invoice", {
      stable: supreme,
      body: { note: "Steve Berry: 2 days stall board at $40/day, farrier trim $60, wormer $15" },
    });
    assert.equal(drafted.status, 200, JSON.stringify(drafted.data));
    assert.equal(drafted.data.items.length, 3);
    assert.equal(drafted.data.items.reduce((sum, row) => sum + row.totalCents, 0), 15500);
    assert.equal(drafted.data.clientId, steveSupreme);
    assert.equal(drafted.data.clientName, "Steve Berry");
    assert.equal(drafted.data.suggestedClientName, null);
    assert.notEqual(drafted.data.clientId, steveLg);
  } finally {
    mocked.restore();
  }
});

test("note-to-invoice leaves Bill to empty and suggests the unmatched name", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.STAYBLZ_AI_MODEL = "gemini-3.8-flash";
  const mocked = mockFetch(async () => new Response(JSON.stringify(invoiceJson()), { status: 200, headers: { "Content-Type": "application/json" } }));
  try {
    const drafted = await call("/api/ai/note-to-invoice", {
      stable: supreme,
      body: { note: "Pat Lee: wormer $15" },
    });
    assert.equal(drafted.status, 200, JSON.stringify(drafted.data));
    assert.equal(drafted.data.clientId, null);
    assert.equal(drafted.data.clientName, null);
    assert.equal(drafted.data.suggestedClientName, "Pat Lee");
  } finally {
    mocked.restore();
  }
});

test("note-to-invoice timeout returns a clear unavailable error", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.STAYBLZ_AI_MODEL = "gemini-3.8-flash";
  const mocked = mockFetch((_url, init) => new Promise((_, reject) => {
    const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (init?.signal?.aborted) abort();
    else init?.signal?.addEventListener("abort", abort, { once: true });
  }));
  const started = Date.now();
  try {
    const drafted = await call("/api/ai/note-to-invoice", {
      stable: supreme,
      body: { note: "Steve Berry: wormer $15" },
    });
    assert.equal(drafted.status, 503, JSON.stringify(drafted.data));
    assert.equal(drafted.data.code, "invoice_draft_unavailable");
    assert.match(drafted.data.error, /invoice draft couldn't be generated/);
    assert.ok(Date.now() - started < 10_000);
  } finally {
    mocked.restore();
  }
});

test("speech returns Gemini WAV audio from inline PCM", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  const pcm = Buffer.alloc(8, 2);
  const mocked = mockFetch(async (url, init) => {
    assert.equal(new URL(url).hostname, "generativelanguage.googleapis.com");
    assert.match(url, /gemini-2\.5-flash-preview-tts:generateContent/);
    assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
    const body = JSON.parse(String(init.body ?? "{}"));
    assert.deepEqual(body.generationConfig.responseModalities, ["AUDIO"]);
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ inline_data: { mime_type: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } }] } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  try {
    const spoken = await call("/api/ai/assistant/speech", { raw: true, body: { text: "Ada owes five hundred dollars." } });
    assert.equal(spoken.status, 200);
    assert.match(spoken.contentType, /audio\/wav/);
    assert.equal(spoken.bytes.toString("ascii", 0, 4), "RIFF");
    assert.deepEqual(spoken.bytes.subarray(44), pcm);
  } finally {
    mocked.restore();
  }
});

test("speech uses GEMINI_TTS_MODEL when that override is set", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts";
  const pcm = Buffer.alloc(8, 3);
  const mocked = mockFetch(async (url) => {
    assert.equal(new URL(url).hostname, "generativelanguage.googleapis.com");
    assert.match(url, /gemini-3\.8-flash-lite-tts:generateContent/);
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } }] } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  try {
    const spoken = await call("/api/ai/assistant/speech", { raw: true, body: { text: "Override voice." } });
    assert.equal(spoken.status, 200);
    assert.match(spoken.contentType, /audio\/wav/);
  } finally {
    mocked.restore();
  }
});

test("speech failure returns speech_unavailable the frontend can show", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  const mocked = mockFetch(async () => new Response("nope", { status: 500 }));
  try {
    const spoken = await call("/api/ai/assistant/speech", { body: { text: "Read this aloud." } });
    assert.equal(spoken.status, 503);
    assert.equal(spoken.data.code, "speech_unavailable");
    assert.match(spoken.data.error, /couldn't be read aloud/);
  } finally {
    mocked.restore();
  }
});
