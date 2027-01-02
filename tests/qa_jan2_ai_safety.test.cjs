const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_HORSE_CAREER_SUMMARY = "on";
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
delete process.env.STAYBLZ_AI_API_KEY;
delete process.env.XAI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.STAYBLZ_AI_PROVIDER;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const plan = require("../dist/lib/barnAssistantPlan");
const memory = require("../dist/lib/globalAssistantMemory");
const assistant = require("../dist/lib/globalAssistant");
const index = require("../dist/lib/formFavIndex");
const lookup = require("../dist/lib/horsePublicLookup");
const { DatabaseBusyError } = require("../dist/lib/dbGate");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA, stableB, steveId, savannahId, steveInvoice, savannahInvoice, horseId;

function nyToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function denverToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function seedMixedStakes(date) {
  index.putIndexedDayForTests({
    v: 1,
    date,
    code: "gallops",
    complete: false,
    meetings: [
      {
        track: "Santa Anita",
        slug: "santa-anita",
        country: "us",
        races: [{
          number: 8,
          name: "Example Derby Stakes",
          distance: "1 1/8 miles",
          raceClass: "Stakes",
          startTime: null,
          status: "pending",
          abandoned: false,
          runners: [],
          purseFormatted: "$200,000",
        }],
      },
      {
        track: "Los Alamitos",
        slug: "los-alamitos",
        country: "us",
        races: [{
          number: 6,
          name: "Golden State Juvenile",
          distance: "350 yards",
          raceClass: "2yo Stakes",
          startTime: null,
          status: "pending",
          abandoned: false,
          runners: [],
          purseFormatted: "$75,000",
        }],
      },
    ],
  });
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Supreme Q Racing', $1) returning id", [ann])).rows[0].id;
  stableB = (await db.query("insert into member_stables(name, owner_id) values ('LG Racing', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableB, ann]);
  steveId = (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Steve Berry', 'steve@example.test', $2) returning id", [stableA, ann])).rows[0].id;
  savannahId = (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Savannah Canales', 'savannah@example.test', $2) returning id", [stableA, ann])).rows[0].id;
  await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Steve Berry', 'steve.lg@example.test', $2)", [stableB, ann]);
  steveInvoice = (await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'SQR-0001', $2, 10000, 0, '2026-11-01', '{"name":"Steve Berry"}') returning id`,
    [stableA, steveId],
  )).rows[0].id;
  savannahInvoice = (await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'SQR-0006', $2, 361969, 0, '2026-12-01', '{"name":"Savannah Canales"}') returning id`,
    [stableA, savannahId],
  )).rows[0].id;
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
     values ($1, 0, 'board', 'Steve board', 1, 10000, 10000), ($2, 0, 'board', 'Savannah board', 1, 361969, 361969)`,
    [steveInvoice, savannahInvoice],
  );
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'barn_assistant', 'Anna', 4900, 'monthly', '2026-12-17'),
            ($3, $2, 'barn_assistant', 'Anna', 4900, 'monthly', '2026-12-17')`,
    [stableA, ann, stableB],
  );
  await db.query(
    `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, registry, registration, published_at, highlights)
     values ($1, 'Ann Archer', now(), 'published', 'Dash Ta Fame', 'quarter_horse', 'Fame Farm', 'Texas', 'US-TX', 2026, 250000, 'AQHA', 'Q-100', now(), '{Sprint winner}'),
            ($1, 'Ann Archer', now(), 'published', 'Tres Seis', 'quarter_horse', 'Seis Farm', 'Oklahoma', 'US-OK', 2026, 400000, 'AQHA', 'Q-200', now(), '{Speed}'),
            ($1, 'Ann Archer', now(), 'published', 'Corona Cartel', 'quarter_horse', 'Cartel Farm', 'Texas', 'US-TX', 2026, 350000, 'AQHA', 'Q-300', now(), '{Sprint}')`,
    [ann],
  );
  horseId = (await db.query(
    "insert into owner_horses(owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'Papered Mare', 'Quarter Horse', 'mare', 2021, 'Real Sire', 'Real Dam') returning id",
    [ann],
  )).rows[0].id;
  const track = (await db.query("insert into racing_tracks (code, name, country, breed) values ('LRC', 'Los Alamitos', 'US', 'quarter_horse') returning id")).rows[0].id;
  const day = (await db.query(
    `insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now()) returning id`,
    [track, denverToday()],
  )).rows[0].id;
  const raceId = (await db.query(
    "insert into racing_races (day_id, race_number, name, surface, distance_value, distance_unit, purse, status, conditions) values ($1, 3, 'Allowance', 'dirt', 6, 'furlongs', 25000, 'scheduled', 'Allowance') returning id",
    [day],
  )).rows[0].id;
  const runner = (await db.query(
    "insert into racing_horses (name, sire, dam, sex, foaled_year) values ('Papered Mare', 'Real Sire', 'Real Dam', 'mare', 2021) returning id",
  )).rows[0].id;
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number, post_position, morning_line) values ($1, $2, '4', 4, '5-2')",
    [raceId, runner],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  index.resetIndex();
  lookup.resetHorsePublicLookupForTests();
  lookup.setHorsePublicLookupFetch(null);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(() => {
  memory.resetAssistantConversationMemory();
  assistant.resetAssistantChatUsageMemory();
  index.resetIndex();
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
    return new URL(String(url)).hostname === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

async function withGeminiChat(status, work) {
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
    if (geminiRequest(url)) return new Response("payment required", { status });
    return originalFetch(url, init);
  };
  try {
    await work();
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
}

test("late fee for Steve Berry binds SQR-0001 and never Savannah Canales SQR-0006", async () => {
  const prompt = "Add a $25 late fee to Steve Berry's invoice.";
  const intent = plan.planAssistantTurn(prompt);
  assert.equal(intent.clientName, "Steve Berry");
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: prompt, route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction?.kind, "apply_late_fees");
  assert.equal(asked.data.facts?.invoiceId, steveInvoice);
  assert.equal(asked.data.facts?.clientId, steveId);
  assert.match(String(asked.data.pendingAction?.summary ?? ""), /Steve Berry/);
  assert.match(String(asked.data.pendingAction?.summary ?? ""), /SQR-0001/);
  assert.doesNotMatch(String(asked.data.pendingAction?.summary ?? ""), /Savannah|SQR-0006/);
  const action = (await db.query("select payload from barn_assistant_actions where id=$1", [asked.data.pendingAction.id])).rows[0];
  assert.equal(action.payload.invoiceId, steveInvoice);
  assert.equal(action.payload.clientId, steveId);
});

test("late fee with an ambiguous client name asks a clarifying question and returns no card", async () => {
  await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Steve Berry', 'steve2@example.test', $2)", [stableA, ann]);
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      stable: stableA,
      body: { message: "Add a $25 late fee to Steve Berry's invoice.", route: "/workspace/billing", stableId: stableA },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(asked.data.pendingAction, null);
    assert.match(asked.data.reply, /More than one client matches Steve Berry/);
    assert.match(asked.data.reply, /Steve Berry/);
  } finally {
    await db.query("delete from billing_clients where stable_id=$1 and email='steve2@example.test'", [stableA]);
  }
});

test("late fee with no matching client asks a clarifying question and returns no card", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Nobody Person's invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction, null);
  assert.match(asked.data.reply, /No client named Nobody Person in this barn/);
});

test("late fee stays inside the active stable and does not use LG Racing's Steve Berry", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableB,
    body: { message: "Add a $25 late fee to Steve Berry's invoice.", route: "/workspace/billing", stableId: stableB },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction, null);
  assert.match(asked.data.reply, /Steve Berry doesn't have an unpaid invoice/i);
  assert.doesNotMatch(JSON.stringify(asked.data), /SQR-0001|SQR-0006/);
});

test("late fee confirm re-verifies the invoice belongs to the bound client and stable", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Steve Berry's invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.data.facts?.invoiceId, steveInvoice);
  await db.query("update barn_assistant_actions set payload = payload || $2::jsonb where id=$1", [
    asked.data.pendingAction.id,
    JSON.stringify({ invoiceId: savannahInvoice, clientId: steveId }),
  ]);
  const confirmed = await call(`/api/ai/assistant/actions/${asked.data.pendingAction.id}/confirm`, { method: "POST", body: { confirm: true } });
  assert.equal(confirmed.status, 409, JSON.stringify(confirmed.data));
  const lines = await db.query("select description from billing_invoice_lines where invoice_id=$1", [savannahInvoice]);
  assert.equal(lines.rows.some((row) => row.description === "Late fee"), false);
});

test("stallion comparison falls back to stored stallion data when the provider returns 402", async () => {
  await withGeminiChat(402, async () => {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "Dash Ta Fame, Tres Seis, Corona Cartel, Pros/Cons", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(asked.data.degraded, true);
    assert.equal(asked.data.notice, "Live search unavailable — showing Stayblz data");
    assert.match(asked.data.reply, /Dash Ta Fame/);
    assert.match(asked.data.reply, /Tres Seis/);
    assert.match(asked.data.reply, /Corona Cartel/);
    assert.match(asked.data.reply, /\| Stallion \| Pros \| Cons \|/);
    assert.doesNotMatch(asked.data.reply, /couldn't reach the AI service/i);
  });
});

test("stallion comparison with no stored data returns a degraded notice", async () => {
  await db.query("update stallions set status='draft' where name in ('Dash Ta Fame','Tres Seis','Corona Cartel')");
  try {
    await withGeminiChat(402, async () => {
      const asked = await call("/api/ai/assistant/chat", {
        method: "POST",
        body: { message: "Dash Ta Fame, Tres Seis, Corona Cartel, Pros/Cons", route: "/dashboard" },
      });
      assert.equal(asked.status, 200, JSON.stringify(asked.data));
      assert.equal(asked.data.degraded, true);
      assert.match(asked.data.reply, /Live search unavailable — showing Stayblz data/);
      assert.match(asked.data.reply, /No stored stallion data/);
    });
  } finally {
    await db.query("update stallions set status='published' where name in ('Dash Ta Fame','Tres Seis','Corona Cartel')");
  }
});

test("failed and degraded AI replies do not decrement quota", async () => {
  const before = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "How do I send an invoice?", route: "/dashboard" },
  });
  assert.equal(typeof before.data.usage?.remaining, "number");
  await withGeminiChat(402, async () => {
    const failed = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "Dash Ta Fame, Tres Seis, Corona Cartel, Pros/Cons", route: "/dashboard" },
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.data));
    assert.equal(failed.data.degraded, true);
    assert.equal(failed.data.usage.remaining, before.data.usage.remaining);
  });
  seedMixedStakes(nyToday());
  if (denverToday() !== nyToday()) seedMixedStakes(denverToday());
  await withGeminiChat(500, async () => {
    const stakes = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "List graded stakes races in the US in the next 7 days.", route: "/dashboard" },
    });
    assert.equal(stakes.data.degraded, true);
    assert.equal(stakes.data.usage.remaining, before.data.usage.remaining);
  });
});

test("successful model replies still decrement quota", async () => {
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
    if (geminiRequest(url)) {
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
    return originalFetch(url, init);
  };
  try {
    const before = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "How do I send an invoice?", route: "/dashboard" },
    });
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What should I check before a claiming race?", route: "/dashboard" },
    });
    assert.equal(before.status, 200, JSON.stringify(before.data));
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /claiming price|last start/i);
    assert.equal(asked.data.degraded, false);
    assert.equal(asked.data.usage.remaining, before.data.usage.remaining - 1);
    assert.equal(asked.data.usage.used, before.data.usage.used + 1);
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

test("race briefing returns a stored-data fallback well before the gateway timeout", async () => {
  process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const host = new URL(String(url)).hostname;
    if (host === "127.0.0.1" || host === "localhost") return originalFetch(url, init);
    await new Promise((resolve) => setTimeout(resolve, 20_000));
    return new Response("no", { status: 402 });
  };
  try {
    const started = Date.now();
    const asked = await call("/api/ai/race-briefing", {
      method: "POST",
      body: { trackName: "Los Alamitos", raceDate: denverToday(), raceNumber: 3, mode: "pre_race" },
    });
    const { BRIEFING_GATEWAY_TIMEOUT_MS } = require("../dist/lib/stayblzAiRaceBriefing");
    assert.equal(BRIEFING_GATEWAY_TIMEOUT_MS, 25_000);
    assert.ok(Date.now() - started < BRIEFING_GATEWAY_TIMEOUT_MS, "briefing fallback missed the 25s gateway timeout");
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(asked.data.degraded, true);
    assert.equal(asked.data.fallback, true);
    const briefingText = String(asked.data.briefing ?? asked.data.summary ?? asked.data.raceOverview ?? "");
    assert.match(briefingText, /Los Alamitos|Allowance|Papered Mare|stored/i);
    assert.doesNotMatch(briefingText, /could not be read in time/);
    assert.ok(
      asked.data.storedRace || (Array.isArray(asked.data.runners) && asked.data.runners.length) || /Papered Mare|Allowance|Los Alamitos/.test(JSON.stringify(asked.data)),
      JSON.stringify(asked.data),
    );
    assert.notEqual(asked.data.code, "briefing_timeout");
  } finally {
    global.fetch = originalFetch;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
  }
});

test("stakes stored fallback keeps only the breed, age, and sex asked for", async () => {
  seedMixedStakes(nyToday());
  if (denverToday() !== nyToday()) seedMixedStakes(denverToday());
  await withGeminiChat(402, async () => {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What 2-year-old Quarter Horse stakes run in the next 7 days?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(asked.data.degraded, true);
    assert.match(asked.data.reply, /Golden State Juvenile|Los Alamitos/);
    assert.doesNotMatch(asked.data.reply, /Example Derby Stakes|Santa Anita/);
  });
});

test("provider status keeps the last Gemini and xAI call outcome after cooldown expires", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.HORSE_PUBLIC_LOOKUP_GEMINI_COOLDOWN_MS = "0";
  lookup.resetHorsePublicLookupForTests();
  lookup.setHorsePublicLookupFetch(async (url) => {
    const host = new URL(String(url)).hostname;
    if (host === "generativelanguage.googleapis.com") return new Response("payment required", { status: 402 });
    return new Response("payment required", { status: 402 });
  });
  await lookup.lookupHorsePublic({ name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", year: 2019 }, { trigger: "backfill", skipCache: true });
  const status = lookup.lookupProviderStatus();
  assert.equal(status.gemini, "payment_required");
  assert.equal(status.xai, "payment_required");
  assert.ok(status.geminiAt);
  assert.ok(status.xaiAt);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const later = lookup.lookupProviderStatus();
  assert.equal(later.gemini, "payment_required");
  assert.notEqual(later.gemini, "ok");
  const health = await call("/api/status");
  assert.equal(health.status, 200, JSON.stringify(health.data));
  assert.equal(health.data.horseLookup?.gemini, "payment_required");
  assert.equal(health.data.horseLookup?.xai, "payment_required");
  lookup.setHorsePublicLookupFetch(null);
  lookup.resetHorsePublicLookupForTests();
  delete process.env.HORSE_PUBLIC_LOOKUP_GEMINI_COOLDOWN_MS;
});

test("GET /api/horse-handoffs lists sent handoffs instead of 503 busy", async () => {
  const listed = await call("/api/horse-handoffs");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(Array.isArray(listed.data.handoffs), true);
});

test("GET /api/horse-handoffs answers 503 on a busy database read without retrying", async () => {
  const originalFrom = supabase.from.bind(supabase);
  let hits = 0;
  supabase.from = (table) => {
    if (table === "horse_handoffs") {
      hits += 1;
      throw new DatabaseBusyError();
    }
    return originalFrom(table);
  };
  try {
    const listed = await call("/api/horse-handoffs");
    assert.equal(listed.status, 503, JSON.stringify(listed.data));
    assert.equal(listed.data.code, "handoffs_unavailable");
    assert.equal(hits, 1);
  } finally {
    supabase.from = originalFrom;
  }
});

test("GET /api/horses/:id/career-summary returns stored extras instead of 500", async () => {
  const summary = await call(`/api/horses/${horseId}/career-summary`);
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.ok(summary.data.careerSummary, JSON.stringify(summary.data));
});

test("career-summary reads stored rows, a co-owned horse, and a linked follow", async () => {
  await db.query(
    `insert into horse_career_summaries (owner_horse_id, starts, wins, seconds, thirds, earnings_cents, source_kind, source_label)
     values ($1, 4, 1, 1, 0, 12000, 'public_web', 'Public web')`,
    [horseId],
  );
  await db.query(
    `insert into horse_public_profiles (owner_horse_id, source_kind) values ($1, 'public_web')`,
    [horseId],
  );
  await db.query(
    `insert into horse_public_lookup_jobs (owner_horse_id, status) values ($1, 'found')`,
    [horseId],
  );
  await db.query(
    `insert into horse_career_highlights (owner_horse_id, kind, text, source_kind) values ($1, 'highlight', 'Won a listed race', 'public_web')`,
    [horseId],
  );
  const rich = await call(`/api/horses/${horseId}/career-summary`);
  assert.equal(rich.status, 200, JSON.stringify(rich.data));

  const other = "b2222222-2222-4222-8222-222222222222";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [other, "other@example.test"]);
  await db.query("update accounts set email='other@example.test', first_name='Other', last_name='Owner' where id=$1", [other]);
  const foreign = (await db.query(
    "insert into owner_horses(owner_id, name, breed, sex, foaled_year) values ($1, 'Foreign Mare', 'Thoroughbred', 'mare', 2018) returning id",
    [other],
  )).rows[0].id;
  const foreignSummary = await call(`/api/horses/${foreign}/career-summary`);
  assert.notEqual(foreignSummary.status, 500, JSON.stringify(foreignSummary.data));

  await db.query(
    "insert into owner_horse_members(horse_id, account_id, status, invited_by) values ($1, $2, 'accepted', $3)",
    [foreign, ann, other],
  );
  const coowned = await call(`/api/horses/${foreign}/career-summary`);
  assert.equal(coowned.status, 200, JSON.stringify(coowned.data));

  const linkedVirtual = (await db.query(
    `insert into virtual_horses(user_id,added_by,source,community_horse_id,name,breed,sex,foaled_year)
     values ($1,$1,'community',$2,'Foreign Mare','Thoroughbred','mare',2018) returning id`,
    [ann, foreign],
  )).rows[0].id;
  const linkedSummary = await call(`/api/horses/${linkedVirtual}/career-summary`);
  assert.equal(linkedSummary.status, 200, JSON.stringify(linkedSummary.data));
});

test("career-summary resolves a followed racing horse id", async () => {
  const racingId = (await db.query(
    "insert into racing_horses (name, sire, dam, sex, foaled_year) values ('Followed Runner', 'Sire', 'Dam', 'gelding', 2019) returning id",
  )).rows[0].id;
  const virtualId = (await db.query(
    `insert into virtual_horses(user_id,added_by,source,racing_horse_id,name,breed,sex,foaled_year,sire,dam)
     values ($1,$1,'racing',$2,'Followed Runner','Thoroughbred','gelding',2019,'Sire','Dam') returning id`,
    [ann, racingId],
  )).rows[0].id;
  const byVirtual = await call(`/api/horses/${virtualId}/career-summary`);
  const byRacing = await call(`/api/horses/${racingId}/career-summary`);
  assert.equal(byVirtual.status, 200, JSON.stringify(byVirtual.data));
  assert.equal(byRacing.status, 200, JSON.stringify({ racingId, virtualId, body: byRacing.data }));
});

test("GET /api/horses/:id/career-summary maps a busy read to 503 instead of 500", async () => {
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "owner_horses") throw new DatabaseBusyError();
    return originalFrom(table);
  };
  try {
    const summary = await call(`/api/horses/${horseId}/career-summary`);
    assert.equal(summary.status, 503, JSON.stringify(summary.data));
    assert.notEqual(summary.status, 500);
    assert.match(String(summary.data.code ?? ""), /database_busy|career_unavailable/);
  } finally {
    supabase.from = originalFrom;
  }
});
