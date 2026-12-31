const { test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BARN_ASSISTANT;
delete process.env.STAYBLZ_AI_API_KEY;
delete process.env.XAI_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.STAYBLZ_AI_PROVIDER;
delete process.env.BARN_ASSISTANT_AI_IN_TESTS;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const speech = require("../dist/lib/assistantSpeech");
const barn = require("../dist/lib/barnAssistant");
const memory = require("../dist/lib/globalAssistantMemory");

const ann = "a1111111-1111-4111-8111-111111111111";
const beaOwner = "b2222222-2222-4222-8222-222222222222";
const cara = "c3333333-3333-4333-8333-333333333333";
const clientA = "d4444444-4444-4444-8444-444444444444";
const clientB = "e5555555-5555-4555-8555-555555555555";
let database, db, server, origin, token, other, caraToken, stableA, stableB, stableC;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4), ($5, $6)", [
    ann,
    "ann@example.test",
    beaOwner,
    "bea@example.test",
    cara,
    "cara@example.test",
  ]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='bea@example.test', first_name='Bea', last_name='Bishop' where id=$1", [beaOwner]);
  await db.query("update accounts set email='cara@example.test', first_name='Cara', last_name='Cole' where id=$1", [cara]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  stableB = (await db.query("insert into member_stables(name, owner_id) values ('Barn B', $1) returning id", [ann])).rows[0].id;
  stableC = (await db.query("insert into member_stables(name, owner_id) values ('Barn C', $1) returning id", [cara])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner'), ($3, $2, 'Ann Archer', 'owner'), ($4, $5, 'Cara Cole', 'owner'), ($6, $7, 'Bea Bishop', 'member')",
    [stableA, ann, stableB, stableC, cara, stableA, beaOwner],
  );
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'barn_assistant', 'Anna, Stayblz Barn Assistant — $49.00 per month per barn', 4900, 'monthly', '2026-12-17'),
            ($3, $2, 'barn_assistant', 'Anna, Stayblz Barn Assistant — $49.00 per month per barn', 4900, 'monthly', '2026-12-17')`,
    [stableA, ann, stableB],
  );
  await db.query("insert into billing_clients(id, stable_id, name, email, created_by) values ($1, $2, 'Ada', 'ada@example.test', $3), ($4, $5, 'Bea', 'bea.client@example.test', $6)", [
    clientA,
    stableA,
    ann,
    clientB,
    stableB,
    ann,
  ]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-1', $2, 50000, 0, '2026-11-01', '{"name":"Ada"}'),
            ('stable', $3, 'stable', 'open', 'B-1', $4, 900000, 0, '2026-10-01', '{"name":"Bea"}')`,
    [stableA, clientA, stableB, clientB],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: beaOwner, username: "bea@example.test", displayName: "Bea Bishop", role: "member", email: "bea@example.test" });
  caraToken = auth.createSession({ id: cara, username: "cara@example.test", displayName: "Cara Cole", role: "member", email: "cara@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(other);
  auth.destroySession(caraToken);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(() => {
  memory.resetAssistantConversationMemory();
});

afterEach(() => {
  delete process.env.STAYBLZ_AI_API_KEY;
  delete process.env.XAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.STAYBLZ_AI_PROVIDER;
  delete process.env.STAYBLZ_AI_BASE_URL;
  delete process.env.BARN_ASSISTANT_AI_IN_TESTS;
});

async function call(path, { method = "GET", body, stable, who = token, raw = false } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(who ? { Authorization: "Bearer " + who } : {}),
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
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

function mockUpstream(handler) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = (url, init) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
    calls.push({ url: target, init });
    return handler(target, init, calls);
  };
  return {
    calls,
    restore: () => {
      global.fetch = originalFetch;
    },
  };
}

test("speech helpers strip markdown and wrap 24 kHz PCM in a WAV header", () => {
  assert.equal(speech.stripSpeechMarkdown("**Ada** owes `$500`.\n- See [invoice](/workspace/billing)"), "Ada owes $500. See invoice");
  const pcm = Buffer.from([0, 0, 1, 0, 2, 0, 3, 0]);
  const wav = speech.wrapPcm16MonoWav(pcm, 24000);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.length, 44 + pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});

test("pageContext.stableId selects the barn and membership still isolates tenants", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: {
      message: "Who owes me money?",
      route: "/workspace/billing",
      pageContext: { stableId: stableA, route: "/workspace/billing" },
    },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.speaker, "Anna");
  assert.match(asked.data.reply, /\$500\.00/);
  assert.equal(asked.data.reply.includes("Bea"), false);
  assert.equal(asked.data.reply.includes("$9,000.00"), false);

  const otherBarn = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: {
      message: "Who owes me money?",
      pageContext: { stableId: stableB, route: "/workspace/billing" },
    },
  });
  assert.equal(otherBarn.status, 200, JSON.stringify(otherBarn.data));
  assert.match(otherBarn.data.reply, /\$9,000\.00/);
  assert.equal(otherBarn.data.reply.includes("Ada"), false);
  assert.equal(otherBarn.data.reply.includes("$500.00"), false);

  const stolen = await call("/api/ai/assistant/chat", {
    method: "POST",
    who: other,
    body: {
      message: "Who owes me money?",
      route: "/workspace/billing",
      pageContext: { stableId: stableA },
    },
  });
  assert.equal(stolen.status, 200, JSON.stringify(stolen.data));
  assert.equal(String(stolen.data.reply).includes("$500.00"), false);
  assert.equal(String(stolen.data.reply).includes("Ada"), false);
});

test("one owned barn auto-resolves and two owned barns still ask to pick", async () => {
  const single = await call("/api/ai/assistant/chat", {
    method: "POST",
    who: caraToken,
    body: { message: "Who owes me money?", route: "/workspace/billing" },
  });
  assert.equal(single.status, 200, JSON.stringify(single.data));
  assert.equal(single.data.speaker, "Anna");
  assert.doesNotMatch(single.data.reply, /need a stable you own or manage/);

  const multi = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Who owes me money?", route: "/workspace/billing" },
  });
  assert.equal(multi.status, 200, JSON.stringify(multi.data));
  assert.match(multi.data.reply, /need a stable you own or manage/);
  assert.equal(multi.data.reply.includes("$500.00"), false);
  assert.equal(multi.data.reply.includes("$9,000.00"), false);
  assert.ok(Array.isArray(multi.data.choices));
  assert.equal(multi.data.choices.length, 2);
});

test("read-only billing questions use a barn-scoped summary and fall back without a model", async () => {
  assert.equal(barn.isNaturalBillingAsk("What's our setup status?", { kind: "help" }), true);
  const summary = await barn.loadBarnBillingSummary(stableA);
  assert.equal(summary.stableId, stableA);
  assert.equal(summary.outstandingCents, 50000);
  assert.equal(summary.recentInvoices.some((row) => row.clientName === "Bea"), false);

  const setup = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "What's our setup status?", route: "/workspace/billing" },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  assert.equal(setup.data.speaker, "Anna");
  assert.match(setup.data.reply, /Barn Office setup is \d+\/\d+/i);
  assert.doesNotMatch(setup.data.reply, /Try one of the suggestions/);

  memory.resetAssistantConversationMemory();
  const started = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "How do I get started?", route: "/workspace/billing" },
  });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.match(started.data.reply, /\$500\.00|setup is/i);

  const write = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Send a reminder to everyone 15+ days late", route: "/workspace/billing" },
  });
  assert.equal(write.status, 200, JSON.stringify(write.data));
  assert.ok(write.data.pendingAction);
  assert.equal(write.data.pendingAction.kind, "send_reminders");
});

test("configured LLM writes a grounded billing answer from that barn's live summary", async () => {
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.openai.com/v1";
  process.env.BARN_ASSISTANT_AI_IN_TESTS = "1";
  const mocked = mockUpstream(async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const user = body.messages?.find((row) => row.role === "user")?.content ?? "";
    assert.match(String(url), /chat\/completions/);
    assert.match(user, /Ada/);
    assert.match(user, /\$500\.00/);
    assert.equal(String(user).includes("Bea"), false);
    assert.equal(String(user).includes("$9,000.00"), false);
    return new Response(JSON.stringify({ choices: [{ message: { content: "Ada still owes $500.00 on invoice A-1. Nobody else in this barn has an open balance." } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      stable: stableA,
      body: { message: "Who owes me money?", route: "/workspace/billing" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /Ada still owes \$500\.00/);
    assert.equal(asked.data.facts?.grounded, true);
    assert.ok(mocked.calls.length >= 1);
  } finally {
    mocked.restore();
  }
});

test("billing answers fall back to live numbers when the LLM times out", async () => {
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.openai.com/v1";
  process.env.BARN_ASSISTANT_AI_IN_TESTS = "1";
  const mocked = mockUpstream(async () => {
    const error = new Error("aborted");
    error.name = "AbortError";
    throw error;
  });
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      stable: stableA,
      body: { message: "What's our balance?", route: "/workspace/billing" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /\$500\.00/);
    assert.equal(asked.data.reply.includes("Bea"), false);
  } finally {
    mocked.restore();
  }
});

test("speech route stays behind sign-in and answers 503 without a TTS key", async () => {
  const signedOut = await call("/api/ai/assistant/speech", {
    method: "POST",
    who: null,
    body: { text: "Ada owes five hundred dollars." },
  });
  assert.equal(signedOut.status, 401);

  const missing = await call("/api/ai/assistant/speech", {
    method: "POST",
    body: { text: "Ada owes five hundred dollars." },
  });
  assert.equal(missing.status, 503);
  assert.equal(missing.data.code, "speech_unavailable");
});

test("speech route wraps Gemini PCM as WAV and strips markdown before speaking", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  const pcm = Buffer.alloc(8, 1);
  const mocked = mockUpstream(async (url, init) => {
    assert.match(String(url), /gemini-2\.5-flash-preview-tts:generateContent/);
    assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
    const body = JSON.parse(String(init.body ?? "{}"));
    const spoken = body.contents?.[0]?.parts?.[0]?.text ?? "";
    assert.match(spoken, /Ada owes \$500/);
    assert.equal(spoken.includes("**"), false);
    assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Aoede");
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } }] } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  try {
    const spoken = await call("/api/ai/assistant/speech", {
      method: "POST",
      raw: true,
      body: { text: "**Ada owes $500.** See [invoice](/workspace/billing)." },
    });
    assert.equal(spoken.status, 200);
    assert.match(spoken.contentType, /audio\/wav/);
    assert.equal(spoken.bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(spoken.bytes.toString("ascii", 8, 12), "WAVE");
    assert.equal(spoken.bytes.readUInt32LE(24), 24000);
    assert.deepEqual(spoken.bytes.subarray(44), pcm);
  } finally {
    mocked.restore();
  }
});

test("speech route caps text and falls back to 503 when Gemini fails", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  const mocked = mockUpstream(async (_url, init) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    const spoken = body.contents?.[0]?.parts?.[0]?.text ?? "";
    const said = spoken.split("voice:\n")[1] ?? "";
    assert.equal(said.length, 1500);
    return new Response("nope", { status: 500 });
  });
  try {
    const failed = await call("/api/ai/assistant/speech", {
      method: "POST",
      body: { text: "A".repeat(1800) },
    });
    assert.equal(failed.status, 503);
    assert.equal(failed.data.code, "speech_unavailable");
  } finally {
    mocked.restore();
  }
});

test("speech route uses xAI TTS when Gemini fails", async () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.XAI_API_KEY = "test-xai-key";
  const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
  const mocked = mockUpstream(async (url, init) => {
    const host = new URL(String(url)).hostname;
    if (host === "generativelanguage.googleapis.com") {
      return new Response("nope", { status: 402 });
    }
    assert.equal(host, "api.x.ai");
    assert.equal(new URL(String(url)).pathname, "/v1/tts");
    assert.equal(init.headers.Authorization, "Bearer test-xai-key");
    const body = JSON.parse(String(init.body ?? "{}"));
    assert.equal(body.language, "en");
    assert.equal(body.voice_id, "eve");
    assert.match(body.text, /Ada owes \$500/);
    return new Response(mp3, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
  });
  try {
    const spoken = await call("/api/ai/assistant/speech", {
      method: "POST",
      raw: true,
      body: { text: "**Ada owes $500.**" },
    });
    assert.equal(spoken.status, 200);
    assert.match(spoken.contentType, /audio\/mpeg/);
    assert.deepEqual(spoken.bytes, mp3);
  } finally {
    mocked.restore();
  }
});
