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
const plan = require("../dist/lib/barnAssistantPlan");
const memory = require("../dist/lib/globalAssistantMemory");
const assistant = require("../dist/lib/globalAssistant");
const grounding = require("../dist/lib/globalAssistantGrounding");
const nav = require("../dist/lib/globalAssistantNav");
const index = require("../dist/lib/formFavIndex");
const { loadStoredRace } = require("../dist/lib/stayblzAiGrounding");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA, stableB;
let steveA, jasonA, steveB, steveInvoiceA, steveInvoiceB, jasonInvoiceA;

function nyToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function denverToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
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
  steveA = (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Steve Berry', 'steve@example.test', $2) returning id", [stableA, ann])).rows[0].id;
  jasonA = (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Jason Berry', 'jason@example.test', $2) returning id", [stableA, ann])).rows[0].id;
  steveB = (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Steve Berry', 'steve.lg@example.test', $2) returning id", [stableB, ann])).rows[0].id;
  steveInvoiceA = (await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'SQR-0001', $2, 10000, 0, '2026-11-01', '{"name":"Steve Berry"}') returning id`,
    [stableA, steveA],
  )).rows[0].id;
  steveInvoiceB = (await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'LGR-0001', $2, 22000, 0, '2026-11-01', '{"name":"Steve Berry"}') returning id`,
    [stableB, steveB],
  )).rows[0].id;
  jasonInvoiceA = (await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'SQR-0002', $2, 15000, 0, '2026-11-01', '{"name":"Jason Berry"}') returning id`,
    [stableA, jasonA],
  )).rows[0].id;
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
     values ($1, 0, 'board', 'Steve board', 1, 10000, 10000), ($2, 0, 'board', 'LG Steve board', 1, 22000, 22000), ($3, 0, 'board', 'Jason board', 1, 15000, 15000)`,
    [steveInvoiceA, steveInvoiceB, jasonInvoiceA],
  );
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'barn_assistant', 'Anna', 4900, 'monthly', '2026-12-17'),
            ($3, $2, 'barn_assistant', 'Anna', 4900, 'monthly', '2026-12-17')`,
    [stableA, ann, stableB],
  );
  for (let i = 0; i < 81; i += 1) {
    await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, registry, registration, published_at, highlights)
       values ($1, 'Ann Archer', now(), 'published', $2, 'quarter_horse', 'Cheap Farm', 'Texas', 'US-TX', 2026, $3, 'AQHA', $4, now(), '{Cheap}')`,
      [ann, `Cheap Stallion ${String(i).padStart(2, "0")}`, 10000 + i, `Q-C${i}`],
    );
  }
  await db.query(
    `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, registry, registration, published_at, highlights)
     values ($1, 'Ann Archer', now(), 'published', 'Dash Ta Fame', 'quarter_horse', 'Fame Farm', 'Texas', 'US-TX', 2026, 750000, 'AQHA', 'Q-100', now(), '{Sprint winner}'),
            ($1, 'Ann Archer', now(), 'published', 'Tres Seis', 'quarter_horse', 'Seis Farm', 'Oklahoma', 'US-OK', 2026, 800000, 'AQHA', 'Q-200', now(), '{Speed}'),
            ($1, 'Ann Archer', now(), 'published', 'Corona Cartel', 'quarter_horse', 'Cartel Farm', 'Texas', 'US-TX', 2026, 850000, 'AQHA', 'Q-300', now(), '{Sprint}')`,
    [ann],
  );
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

test("late-fee name extraction handles possessives, latest invoice, and punctuation", () => {
  assert.equal(plan.extractLateFeeClientName("Add a late fee to Steve Berry's latest invoice"), "Steve Berry");
  assert.equal(plan.extractLateFeeClientName("Add a $25 late fee to Steve Berry's last invoice."), "Steve Berry");
  assert.equal(plan.extractLateFeeClientName("Add a $25 late fee to Steve Berry's most recent invoice?"), "Steve Berry");
  assert.equal(plan.planAssistantTurn("Add a $25 late fee to Steve Berry's latest invoice.").clientName, "Steve Berry");
});

test("late fee for Steve Berry's latest invoice binds SQR-0001 in the active stable", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Steve Berry's latest invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction?.kind, "apply_late_fees");
  assert.equal(asked.data.facts?.invoiceId, steveInvoiceA);
  assert.equal(asked.data.facts?.clientId, steveA);
  assert.match(String(asked.data.pendingAction?.summary ?? ""), /SQR-0001/);
  assert.doesNotMatch(JSON.stringify(asked.data), /LGR-0001|Jason Berry/);
  const action = (await db.query("select payload from barn_assistant_actions where id=$1", [asked.data.pendingAction.id])).rows[0];
  assert.equal(action.payload.invoiceId, steveInvoiceA);
  assert.equal(action.payload.clientId, steveA);
});

test("late fee with no matching client says the name is not in this barn", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Zachary Quill's latest invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction, null);
  assert.equal(asked.data.reply, "No client named Zachary Quill in this barn.");
});

test("late fee partial name Berry asks only Steve Berry or Jason Berry", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Berry's latest invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction, null);
  assert.match(asked.data.reply, /Steve Berry or Jason Berry\?|Jason Berry or Steve Berry\?/);
  assert.doesNotMatch(asked.data.reply, /Savannah|Clients in this barn/);
});

test("late fee binds the active stable Steve Berry and never the other stable", async () => {
  const supreme = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Steve Berry's latest invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(supreme.data.facts?.clientId, steveA);
  assert.equal(supreme.data.facts?.invoiceId, steveInvoiceA);
  const lg = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableB,
    body: { message: "Add a $25 late fee to Steve Berry's latest invoice.", route: "/workspace/billing", stableId: stableB },
  });
  assert.equal(lg.status, 200, JSON.stringify(lg.data));
  assert.equal(lg.data.facts?.clientId, steveB);
  assert.equal(lg.data.facts?.invoiceId, steveInvoiceB);
  assert.match(String(lg.data.pendingAction?.summary ?? ""), /LGR-0001/);
  assert.doesNotMatch(JSON.stringify(lg.data), /SQR-0001/);
});

test("late fee confirm still re-checks invoice ownership", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Steve Berry's latest invoice.", route: "/workspace/billing", stableId: stableA },
  });
  await db.query("update barn_assistant_actions set payload = payload || $2::jsonb where id=$1", [
    asked.data.pendingAction.id,
    JSON.stringify({ invoiceId: jasonInvoiceA, clientId: steveA }),
  ]);
  const confirmed = await call(`/api/ai/assistant/actions/${asked.data.pendingAction.id}/confirm`, { method: "POST", body: { confirm: true } });
  assert.equal(confirmed.status, 409, JSON.stringify(confirmed.data));
});

test("stallion comparison names ignore Pros/Cons and match fixture rows beyond the cheap 80", async () => {
  assert.deepEqual(grounding.parseStallionComparisonNames("Dash Ta Fame, Tres Seis, Corona Cartel, Pros/Cons"), [
    "Dash Ta Fame",
    "Tres Seis",
    "Corona Cartel",
  ]);
  assert.equal(grounding.stallionNamesMatch("Dash Ta Fame", "dash  ta fame"), true);
  assert.equal(grounding.stallionNamesMatch("Tres Seis", "Tres-Seis"), true);
  await withGeminiChat(402, async () => {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "Dash Ta Fame, Tres Seis, Corona Cartel, Pros/Cons", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(asked.data.degraded, true);
    assert.match(asked.data.reply, /Dash Ta Fame/);
    assert.match(asked.data.reply, /Tres Seis/);
    assert.match(asked.data.reply, /Corona Cartel/);
    assert.doesNotMatch(asked.data.reply, /No stored stallion data/);
    assert.doesNotMatch(asked.data.reply, /Cheap Stallion/);
  });
});

test("built-in how-tos answer add horse, client, breeding, foaling, and trainer without the AI service", async () => {
  const prompts = [
    ["How do I add a horse?", /My horses|Add horse/i, /couldn't reach the AI service/i],
    ["How do I add a client?", /Add client|Clients/i, /couldn't reach the AI service/i],
    ["How do I add an owner?", /Add client|Clients/i, /couldn't reach the AI service/i],
    ["How do I record a breeding?", /Reproduction/i, /couldn't reach the AI service/i],
    ["How do I record a foaling?", /Foaling/i, /couldn't reach the AI service/i],
    ["How do I add a trainer?", /Inventory|trainer/i, /couldn't reach the AI service/i],
    ["How do I send an invoice?", /Invoices|Save and send/i, /couldn't reach the AI service/i],
  ];
  assert.match(nav.assistantNavHowTo("How do I add a horse?").reply, /\/account\/horses/);
  await withGeminiChat(402, async () => {
    for (const [message, want, bad] of prompts) {
      const asked = await call("/api/ai/assistant/chat", {
        method: "POST",
        body: { message, route: "/dashboard" },
      });
      assert.equal(asked.status, 200, JSON.stringify(asked.data));
      assert.match(asked.data.reply, want, message);
      assert.doesNotMatch(asked.data.reply, bad, message);
    }
  });
});

test("race briefing fallback returns stored track, race, conditions, and entries under 25s", async () => {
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
    const stored = await loadStoredRace("Los Alamitos", denverToday(), 3);
    assert.equal(stored?.trackName, "Los Alamitos");
    assert.equal(stored?.raceNumber, 3);
    assert.equal(stored?.conditions, "Allowance");
    assert.equal(stored?.runners?.[0]?.horseName, "Papered Mare");
    const started = Date.now();
    const asked = await call("/api/ai/race-briefing", {
      method: "POST",
      body: { trackName: "Los Alamitos", raceDate: denverToday(), raceNumber: 3, mode: "pre_race" },
    });
    assert.ok(Date.now() - started < 25_000, "briefing fallback missed the 25s gateway timeout");
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    const blob = JSON.stringify(asked.data);
    assert.match(blob, /Los Alamitos/);
    assert.match(blob, /Allowance|Papered Mare/);
    assert.doesNotMatch(blob, /could not be read in time/);
    assert.ok(asked.data.storedRace || asked.data.runners?.length || asked.data.raceOverview, blob);
  } finally {
    global.fetch = originalFetch;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
  }
});

test("stakes empty state is one sentence built from breed, age, sex, and window", async () => {
  index.putIndexedDayForTests({
    v: 1,
    date: nyToday(),
    code: "gallops",
    complete: false,
    meetings: [{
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
    }],
  });
  if (denverToday() !== nyToday()) {
    index.putIndexedDayForTests({
      v: 1,
      date: denverToday(),
      code: "gallops",
      complete: false,
      meetings: [{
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
      }],
    });
  }
  assert.equal(
    grounding.emptyStakesReply("What 2-year-old Quarter Horse stakes run in the next 7 days?"),
    "No stored 2-year-old Quarter Horse stakes found in the next 7 days.",
  );
  await withGeminiChat(402, async () => {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What 2-year-old Quarter Horse stakes run in the next 7 days?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /No stored 2-year-old Quarter Horse stakes found in the next 7 days\./);
    assert.doesNotMatch(asked.data.reply, /No stored stakes are on the Stayblz card/);
    assert.doesNotMatch(asked.data.reply, /^No$/m);
  });
});
