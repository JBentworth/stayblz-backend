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
const format = require("../dist/lib/globalAssistantFormat");
const memory = require("../dist/lib/globalAssistantMemory");
const assistant = require("../dist/lib/globalAssistant");
const index = require("../dist/lib/formFavIndex");
const invoiceEdit = require("../dist/lib/billing/invoiceEdit");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA, clientA, invoiceA;

function nyToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function denverToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function seedStakesDay(date) {
  index.putIndexedDayForTests({
    v: 1,
    date,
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

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Supreme Q Racing', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  clientA = (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Ada', 'ada@example.test', $2) returning id", [stableA, ann])).rows[0].id;
  invoiceA = (await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'SQ-1', $2, 10000, 0, '2026-11-01', '{"name":"Ada"}') returning id`,
    [stableA, clientA],
  )).rows[0].id;
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
     values ($1, 0, 'board', 'December board', 1, 10000, 10000)`,
    [invoiceA],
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

test("P1 stakes questions fall back to stored Stayblz data when the provider returns 402", async () => {
  seedStakesDay(nyToday());
  if (denverToday() !== nyToday()) seedStakesDay(denverToday());
  await withGeminiChat(402, async () => {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "List graded stakes races in the US in the next 7 days with race, track, date, and purse.", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(asked.data.degraded, true);
    assert.equal(asked.data.notice, "Live search unavailable — showing Stayblz data");
    assert.match(asked.data.reply, /Live search unavailable — showing Stayblz data/);
    assert.match(asked.data.reply, /Example Derby Stakes|Santa Anita/);
    assert.doesNotMatch(asked.data.reply, /couldn't reach the AI service/i);
  });
});

test("P1 stakes questions fall back to stored Stayblz data when the provider returns 5xx", async () => {
  seedStakesDay(nyToday());
  if (denverToday() !== nyToday()) seedStakesDay(denverToday());
  await withGeminiChat(503, async () => {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What graded stakes run this weekend? Cite the Stayblz card if live search fails.", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(asked.data.degraded, true);
    assert.match(asked.data.reply, /Live search unavailable — showing Stayblz data/);
    assert.match(asked.data.reply, /Example Derby Stakes|Santa Anita/);
  });
});

async function withInvoiceProvider(status, work) {
  const previous = {
    key: process.env.STAYBLZ_AI_API_KEY,
    base: process.env.STAYBLZ_AI_BASE_URL,
    model: process.env.STAYBLZ_AI_MODEL,
  };
  process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const host = new URL(String(url)).hostname;
    if (host === "127.0.0.1" || host === "localhost") return originalFetch(url, init);
    return new Response("no", { status });
  };
  try {
    await work();
  } finally {
    global.fetch = originalFetch;
    if (previous.key == null) delete process.env.STAYBLZ_AI_API_KEY;
    else process.env.STAYBLZ_AI_API_KEY = previous.key;
    if (previous.base == null) delete process.env.STAYBLZ_AI_BASE_URL;
    else process.env.STAYBLZ_AI_BASE_URL = previous.base;
    if (previous.model == null) delete process.env.STAYBLZ_AI_MODEL;
    else process.env.STAYBLZ_AI_MODEL = previous.model;
  }
}

test("P1 note-to-invoice returns a specific unavailable message when the provider returns 402", async () => {
  await withInvoiceProvider(402, async () => {
    const drafted = await call("/api/ai/note-to-invoice", { method: "POST", body: { note: "Farrier reset, $40." } });
    assert.equal(drafted.status, 503, JSON.stringify(drafted.data));
    assert.equal(drafted.data.code, "invoice_draft_unavailable");
    assert.match(drafted.data.error, /invoice draft couldn't be generated/);
    assert.match(drafted.data.error, /create the invoice manually/);
  });
});

test("P1 note-to-invoice returns a specific unavailable message when the provider returns 5xx", async () => {
  await withInvoiceProvider(500, async () => {
    const drafted = await call("/api/ai/note-to-invoice", { method: "POST", body: { note: "Farrier reset, $40." } });
    assert.equal(drafted.status, 503, JSON.stringify(drafted.data));
    assert.equal(drafted.data.code, "invoice_draft_unavailable");
    assert.match(drafted.data.error, /temporarily unavailable/);
  });
});

async function withSpeechProviders(status, work) {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.XAI_API_KEY = "test-xai-key";
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const host = new URL(String(url)).hostname;
    if (host === "127.0.0.1" || host === "localhost") return originalFetch(url, init);
    return new Response("no", { status });
  };
  try {
    await work();
  } finally {
    global.fetch = originalFetch;
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.XAI_API_KEY;
  }
}

test("P1 speech returns a clear code and message when the provider returns 402", async () => {
  await withSpeechProviders(402, async () => {
    const spoken = await call("/api/ai/assistant/speech", { method: "POST", body: { text: "Read this aloud." } });
    assert.equal(spoken.status, 503, JSON.stringify(spoken.data));
    assert.equal(spoken.data.code, "speech_unavailable");
    assert.match(spoken.data.error, /couldn't be read aloud/);
    assert.match(spoken.data.error, /read the text on screen/);
  });
});

test("P1 speech returns a clear code and message when the provider returns 5xx", async () => {
  await withSpeechProviders(500, async () => {
    const spoken = await call("/api/ai/assistant/speech", { method: "POST", body: { text: "Read this aloud." } });
    assert.equal(spoken.status, 503, JSON.stringify(spoken.data));
    assert.equal(spoken.data.code, "speech_unavailable");
    assert.match(spoken.data.error, /temporarily unavailable/);
  });
});

test("P2 stallion tables keep the columns the member named, in that order", async () => {
  const prompt = "Recommend 3 Quarter Horse stallions for a speed-bred mare. Markdown table with columns Stallion, Stud Fee, Pros, Cons. No other text.";
  const ask = format.parseAssistantFormatAsk(prompt);
  assert.equal(ask.table, true);
  assert.deepEqual(ask.columns, ["Stallion", "Stud Fee", "Pros", "Cons"]);
  const asked = await call("/api/ai/assistant/chat", { method: "POST", body: { message: prompt, route: "/dashboard" } });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /\| Stallion \| Stud Fee \| Pros \| Cons \|/);
  assert.doesNotMatch(asked.data.reply, /\| Stallion \| Stud fee \| Why \|/);
  const rows = asked.data.reply.split("\n").filter((line) => /^\|/.test(line) && !/Stallion \| Stud Fee/.test(line) && !/---/.test(line));
  assert.equal(rows.length, 3);
});

test("P3 adding a late fee to a client's invoice proposes a line item, not a barn rule", async () => {
  const prompt = "Add a $25 late fee to Ada's invoice.";
  const intent = plan.planAssistantTurn(prompt);
  assert.equal(intent.kind, "late_fee");
  assert.equal(intent.target, "invoice");
  assert.equal(intent.amountCents, 2500);
  assert.equal(intent.clientName, "Ada");
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: prompt, route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction?.kind, "apply_late_fees");
  assert.notEqual(asked.data.pendingAction?.kind, "save_late_fee_rule");
  assert.match(String(asked.data.pendingAction?.summary ?? ""), /Ada/);
  assert.match(String(asked.data.pendingAction?.summary ?? ""), /SQ-1|invoice/i);
  assert.match(asked.data.reply, /not a barn-wide late-fee rule/i);

  const cancelled = await call(`/api/ai/assistant/actions/${asked.data.pendingAction.id}/cancel`, { method: "POST", body: {} });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));

  const again = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: prompt, route: "/workspace/billing", stableId: stableA },
  });
  const confirmed = await call(`/api/ai/assistant/actions/${again.data.pendingAction.id}/confirm`, { method: "POST", body: { confirm: true } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const lines = await db.query("select description, unit_cents, category from billing_invoice_lines where invoice_id=$1 order by position", [invoiceA]);
  assert.equal(lines.rows.some((row) => row.description === "Late fee" && Number(row.unit_cents) === 2500), true);
});

async function draftInvoice({ taxBps = 0, allowCard = true, allowBank = true, shareBps = null, serviceOn = null, unitCents = 10000 } = {}) {
  const amount = shareBps == null ? unitCents : Math.round(unitCents * shareBps / 10000);
  const invoiceId = (await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, client_id, total_cents, amount_paid_cents, due_on, bill_to, tax_rate_bps, allow_card, allow_bank, memo)
     values ('stable', $1, 'stable', 'draft', $2, $3, 0, '2026-12-15', '{"name":"Ada"}', $4, $5, $6, 'Keep this note') returning id`,
    [stableA, clientA, amount, taxBps, allowCard, allowBank],
  )).rows[0].id;
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents, share_bps, service_on, taxable)
     values ($1, 0, 'board', 'Shared board', 1, $2, $3, $4, $5, true)`,
    [invoiceId, unitCents, amount, shareBps, serviceOn],
  );
  return invoiceId;
}

test("late-fee confirm keeps a 50% co-owner line amount, share, and service date", async () => {
  const invoiceId = await draftInvoice({ shareBps: 5000, serviceOn: "2026-12-01", unitCents: 10000 });
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Ada's invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.facts?.invoiceId, invoiceId);
  const confirmed = await call(`/api/ai/assistant/actions/${asked.data.pendingAction.id}/confirm`, { method: "POST", body: { confirm: true } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const line = (await db.query(
    "select description, unit_cents, amount_cents, share_bps, service_on from billing_invoice_lines where invoice_id=$1 and description='Shared board'",
    [invoiceId],
  )).rows[0];
  assert.equal(Number(line.unit_cents), 10000);
  assert.equal(Number(line.amount_cents), 5000);
  assert.equal(Number(line.share_bps), 5000);
  assert.equal(new Date(line.service_on).toISOString().slice(0, 10), "2026-12-01");
  const fee = (await db.query(
    "select amount_cents from billing_invoice_lines where invoice_id=$1 and description='Late fee'",
    [invoiceId],
  )).rows[0];
  assert.equal(Number(fee.amount_cents), 2500);
});

test("late-fee confirm keeps draft tax and payment flags", async () => {
  const invoiceId = await draftInvoice({ taxBps: 825, allowCard: false, allowBank: true, unitCents: 10000 });
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Ada's invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.data.facts?.invoiceId, invoiceId);
  const confirmed = await call(`/api/ai/assistant/actions/${asked.data.pendingAction.id}/confirm`, { method: "POST", body: { confirm: true } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const invoice = (await db.query(
    "select tax_rate_bps, allow_card, allow_bank, memo from billing_invoices where id=$1",
    [invoiceId],
  )).rows[0];
  assert.equal(Number(invoice.tax_rate_bps), 825);
  assert.equal(invoice.allow_card, false);
  assert.equal(invoice.allow_bank, true);
  assert.equal(invoice.memo, "Keep this note");
});

test("late-fee confirm aborts and writes nothing when the line read fails", async () => {
  const invoiceId = await draftInvoice({ unitCents: 8000 });
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Ada's invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.data.facts?.invoiceId, invoiceId);
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table !== "billing_invoice_lines") return query;
    const originalSelect = query.select.bind(query);
    query.select = (...args) => {
      const next = originalSelect(...args);
      next.then = (resolve, reject) => Promise.resolve({ data: null, error: { message: "database_busy", code: "57014" } }).then(resolve, reject);
      return next;
    };
    return query;
  };
  try {
    const confirmed = await call(`/api/ai/assistant/actions/${asked.data.pendingAction.id}/confirm`, { method: "POST", body: { confirm: true } });
    assert.equal(confirmed.status, 503, JSON.stringify(confirmed.data));
    assert.match(String(confirmed.data.error ?? ""), /couldn't be read|Nothing was changed/);
  } finally {
    supabase.from = originalFrom;
  }
  const lines = await db.query("select description from billing_invoice_lines where invoice_id=$1 order by position", [invoiceId]);
  assert.deepEqual(lines.rows.map((row) => row.description), ["Shared board"]);
});

test("sent invoices are editable when invoice edit is ready, and blocked when it is not", async () => {
  const sentId = (await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to, tax_rate_bps, allow_card, allow_bank)
     values ('stable', $1, 'stable', 'open', 'SQ-SENT', $2, 10000, 0, '2026-11-01', '{"name":"Bea"}', 500, false, true) returning id`,
    [stableA, (await db.query("insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Bea', 'bea@example.test', $2) returning id", [stableA, ann])).rows[0].id],
  )).rows[0].id;
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents, share_bps, service_on)
     values ($1, 0, 'training', 'Ride', 1, 10000, 5000, 5000, '2026-11-02')`,
    [sentId],
  );
  const ready = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a $25 late fee to Bea's invoice.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(ready.status, 200, JSON.stringify(ready.data));
  assert.equal(ready.data.pendingAction?.kind, "apply_late_fees");
  const confirmed = await call(`/api/ai/assistant/actions/${ready.data.pendingAction.id}/confirm`, { method: "POST", body: { confirm: true } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const kept = (await db.query(
    "select amount_cents, share_bps, service_on from billing_invoice_lines where invoice_id=$1 and description='Ride'",
    [sentId],
  )).rows[0];
  assert.equal(Number(kept.amount_cents), 5000);
  assert.equal(Number(kept.share_bps), 5000);
  const flags = (await db.query("select tax_rate_bps, allow_card, allow_bank from billing_invoices where id=$1", [sentId])).rows[0];
  assert.equal(Number(flags.tax_rate_bps), 500);
  assert.equal(flags.allow_card, false);
  assert.equal(flags.allow_bank, true);

  invoiceEdit.resetInvoiceEditReadyForTests();
  const originalRpc = supabase.rpc.bind(supabase);
  supabase.rpc = async (name, args) => {
    if (name === "billing_invoice_edit") return { data: null, error: { message: "Could not find the function public.billing_invoice_edit", code: "PGRST202" } };
    return originalRpc(name, args);
  };
  try {
    const blocked = await call("/api/ai/assistant/chat", {
      method: "POST",
      stable: stableA,
      body: { message: "Add a $25 late fee to Bea's invoice.", route: "/workspace/billing", stableId: stableA },
    });
    assert.equal(blocked.status, 200, JSON.stringify(blocked.data));
    assert.equal(blocked.data.pendingAction, null);
    assert.match(blocked.data.reply, /sent invoice isn't available yet/);
  } finally {
    supabase.rpc = originalRpc;
    invoiceEdit.resetInvoiceEditReadyForTests();
  }
});

test("P3 a rule-style late fee request still proposes the late-fee rule", async () => {
  const prompt = "Charge a late fee after 5 days.";
  const intent = plan.planAssistantTurn(prompt);
  assert.equal(intent.kind, "late_fee");
  assert.equal(intent.target, "rule");
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Charge a $25 late fee after 5 days.", route: "/workspace/billing", stableId: stableA },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction?.kind, "save_late_fee_rule");
});

test("P3 a built-in how-to answer does not decrement quota", async () => {
  const first = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "How do I send an invoice?", route: "/dashboard" },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(typeof first.data.usage?.remaining, "number");
  const second = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "How do I send an invoice?", route: "/dashboard" },
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.usage.remaining, first.data.usage.remaining);
});

test("P3 a successful model reply decrements quota by exactly 1", async () => {
  const constraint = await db.query(
    "select pg_get_constraintdef(oid) as def from pg_constraint where conname='stayblz_ai_usage_logs_feature_check'",
  );
  if (constraint.rows[0]) assert.doesNotMatch(constraint.rows[0].def, /global_assistant/);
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
    assert.equal(before.status, 200, JSON.stringify(before.data));
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What should I check before a claiming race?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /claiming price|last start/i);
    assert.equal(asked.data.degraded, false);
    assert.equal(asked.data.usage.remaining, before.data.usage.remaining - 1);
    assert.equal(asked.data.usage.used, before.data.usage.used + 1);
    const logged = await db.query("select count(*)::int as n from stayblz_ai_usage_logs where user_id=$1 and feature='global_assistant'", [ann]);
    assert.equal(logged.rows[0].n, 0);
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
