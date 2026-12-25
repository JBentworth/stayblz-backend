const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.STAYBLZ_AI_API_KEY;
delete process.env.XAI_API_KEY;
delete process.env.OPENAI_API_KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const prompt = require("../dist/lib/globalAssistantPrompt");
const knowledge = require("../dist/lib/globalAssistantKnowledge");
const vision = require("../dist/lib/globalAssistantVision");
const engine = require("../dist/lib/stayblzAiEngine");
const actions = require("../dist/lib/globalAssistantActions");
const memory = require("../dist/lib/globalAssistantMemory");

const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const clientA = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, token, other, stableA, stableB;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", ben, "ben@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='ben@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Supreme Q Racing', $1) returning id", [ann])).rows[0].id;
  stableB = (await db.query("insert into member_stables(name, owner_id) values ('LG Racing', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner'), ($3, $2, 'Ann Archer', 'owner')", [stableA, ann, stableB]);
  await db.query("insert into billing_clients(id, stable_id, name, email, created_by) values ($1, $2, 'Ada', 'ada@example.test', $3)", [clientA, stableA, ann]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(other);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(() => {
  memory.resetAssistantConversationMemory();
  actions.resetCustomerPendingForTests();
});

async function call(path, { method = "GET", body, stable, who = token } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(who ? { Authorization: "Bearer " + who } : {}),
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("photo attachments accept jpeg png webp and reject bad type, size, and count", () => {
  const ok = vision.parseAssistantAttachments([{ type: "image", dataUrl: JPEG, name: "mare.jpg" }, { type: "image", dataUrl: PNG }]);
  assert.equal(ok.length, 2);
  assert.equal(ok[0].name, "mare.jpg");
  assert.throws(() => vision.parseAssistantAttachments([{ type: "image", dataUrl: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" }]), /JPEG, PNG, or WebP/);
  assert.throws(() => vision.parseAssistantAttachments([{ type: "file", dataUrl: JPEG }]), /image attachments only/);
  assert.throws(
    () => vision.parseAssistantAttachments([{ type: "image", dataUrl: JPEG }, { type: "image", dataUrl: JPEG }, { type: "image", dataUrl: JPEG }, { type: "image", dataUrl: JPEG }]),
    /up to 3 photos/,
  );
  const huge = Buffer.alloc(vision.ASSISTANT_IMAGE_MAX_BYTES + 10, 0xff);
  huge[0] = 0xff;
  huge[1] = 0xd8;
  huge[2] = 0xff;
  assert.throws(() => vision.parseAssistantAttachments([{ type: "image", dataUrl: "data:image/jpeg;base64," + huge.toString("base64") }]), /4 MB/);
});

test("vision model selection prefers a vision-capable Grok or GPT model", () => {
  assert.equal(engine.visionModelFor({ apiKey: "x", baseUrl: "https://api.x.ai/v1", model: "grok-3-mini", source: "xai" }), "grok-2-vision-1212");
  assert.equal(engine.visionModelFor({ apiKey: "x", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", source: "openai" }), "gpt-4o-mini");
  assert.equal(engine.visionModelFor({ apiKey: "x", baseUrl: "https://api.x.ai/v1", model: "grok-4", source: "xai" }), "grok-4");
});

test("standard chat prompt asks for thorough Markdown and spoken turns stay brief", () => {
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /thorough answers/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /bullet lists/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /## and ### headings/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /bold lead-ins/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /Do not stop at two short sentences/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /short plain paragraph/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /latest message directly first/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /can't hear you/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /unless they actually asked about that page/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /give genuinely expert thorough advice FIRST/);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /Never deflect by telling the member to add the horse/);
  assert.match(prompt.GLOBAL_ASSISTANT_SPOKEN_SYSTEM, /latest spoken message first/);
  assert.match(prompt.GLOBAL_ASSISTANT_SPOKEN_SYSTEM, /can't hear you/);
  assert.equal(knowledge.expertAssistantAnswer("When should I start breeding the mares this year", "/dashboard"), null);
  const spoken = prompt.sanitizeAssistantReply("## Timing\n\n- February\n- March\n\nWant the Utah window?", "When should I start breeding the mares this year", {
    firstName: "Ann",
    horses: [],
    stallions: [],
    page: { route: "/dashboard", title: "Dashboard", heading: null, horseId: null, stallionId: null, horseName: null },
  }, { voiceMode: true });
  assert.doesNotMatch(spoken, /#/);
  assert.doesNotMatch(spoken, /\n- /);
  const written = prompt.sanitizeAssistantReply("## Breeding window\n\n- Watch teasing\n- Check the mare", "When should I start breeding the mares this year", {
    firstName: "Ann",
    horses: [],
    stallions: [],
    page: { route: "/dashboard", title: "Dashboard", heading: null, horseId: null, stallionId: null, horseName: null },
  });
  assert.match(written, /## Breeding window/);
  assert.match(written, /\n- Watch teasing/);
});

test("POST reminders returns camelCase id and dueAt matching GET", async () => {
  const dueAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
  const created = await call("/api/ai/assistant/reminders", {
    method: "POST",
    body: { title: "Check the mares", dueAt },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.ok(created.data.reminder);
  assert.equal(typeof created.data.reminder.id, "string");
  assert.equal(created.data.reminder.title, "Check the mares");
  assert.equal(created.data.reminder.status, "open");
  assert.ok(created.data.reminder.dueAt);
  assert.equal(created.data.reminder.due_at, undefined);
  const listed = await call("/api/ai/assistant/reminders");
  const match = listed.data.reminders.find((row) => row.id === created.data.reminder.id);
  assert.ok(match);
  assert.equal(match.dueAt, created.data.reminder.dueAt);
});

test("chat rejects invalid photo attachments before the model", async () => {
  const bad = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "What is this?", route: "/dashboard", attachments: [{ type: "image", dataUrl: "https://example.test/horse.jpg" }] },
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.data));
  assert.equal(bad.data.code, "invalid_attachments");
});

test("photo chat sends multimodal content to a vision model", async () => {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    key: process.env.STAYBLZ_AI_API_KEY,
    base: process.env.STAYBLZ_AI_BASE_URL,
    model: process.env.STAYBLZ_AI_MODEL,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.STAYBLZ_AI_API_KEY = "test-assistant-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
  const seen = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      seen.push(JSON.parse(String(init.body)));
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ reply: "## Photo\n\nI can see a bay mare standing square.", navigateTo: null, highlight: null, chips: [], unanswered: false }) } }],
        }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const photo = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What do you see?", route: "/dashboard", attachments: [{ type: "image", dataUrl: JPEG, name: "mare.jpg" }] },
    });
    assert.equal(photo.status, 200, JSON.stringify(photo.data));
    assert.match(photo.data.reply, /bay mare/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].model, "grok-2-vision-1212");
    assert.equal(seen[0].max_tokens, 4096);
    const user = seen[0].messages[seen[0].messages.length - 1];
    assert.equal(Array.isArray(user.content), true);
    assert.equal(user.content[0].type, "text");
    assert.equal(user.content[1].type, "image_url");
    assert.equal(user.content[1].image_url.url, JPEG);

    const live = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What do you see?", route: "/dashboard", liveVision: true, attachments: [{ type: "image", dataUrl: JPEG }] },
    });
    assert.equal(live.status, 200, JSON.stringify(live.data));
    assert.doesNotMatch(live.data.reply, /##/);
    assert.equal(seen[1].max_tokens, 320);
    assert.match(seen[1].messages[0].content, /spoken aloud/);
  } finally {
    global.fetch = originalFetch;
    if (previous.ai == null) delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    else process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = previous.ai;
    if (previous.key == null) delete process.env.STAYBLZ_AI_API_KEY;
    else process.env.STAYBLZ_AI_API_KEY = previous.key;
    if (previous.base == null) delete process.env.STAYBLZ_AI_BASE_URL;
    else process.env.STAYBLZ_AI_BASE_URL = previous.base;
    if (previous.model == null) delete process.env.STAYBLZ_AI_MODEL;
    else process.env.STAYBLZ_AI_MODEL = previous.model;
  }
});

test("customer can list horses, add a barn horse, register a horse, and bill a client after confirm", async () => {
  const listed = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "List my horses", route: "/dashboard" },
  });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.match(listed.data.reply, /horse/i);

  const missingName = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a horse to my stable", route: "/inventory" },
  });
  assert.equal(missingName.status, 200, JSON.stringify(missingName.data));
  assert.match(missingName.data.reply, /name/i);
  assert.equal(missingName.data.pendingAction, null);

  const add = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a horse named Sunrise, a Quarter Horse, to my stable", route: "/inventory" },
  });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  assert.ok(add.data.pendingAction);
  assert.equal(add.data.pendingAction.kind, "add_stable_horse");

  const stolen = await call("/api/ai/assistant/confirm", {
    method: "POST",
    who: other,
    stable: stableA,
    body: { id: add.data.pendingAction.id },
  });
  assert.ok(stolen.status === 403 || stolen.status === 404, JSON.stringify(stolen.data));

  const confirmed = await call("/api/ai/assistant/confirm", {
    method: "POST",
    stable: stableA,
    body: { id: add.data.pendingAction.id },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.match(confirmed.data.reply, /Sunrise/);
  const barnHorses = await db.query("select inventory from member_horses where stable_id=$1", [stableA]);
  assert.equal(barnHorses.rows.some((row) => row.inventory.horseName === "Sunrise"), true);
  const otherBarn = await db.query("select inventory from member_horses where stable_id=$1", [stableB]);
  assert.equal(otherBarn.rows.some((row) => row.inventory.horseName === "Sunrise"), false);

  const register = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Register a horse named Luna as a Quarter Horse", route: "/account/horses" },
  });
  assert.equal(register.status, 200, JSON.stringify(register.data));
  assert.equal(register.data.pendingAction.kind, "register_horse");
  const registered = await call("/api/ai/assistant/confirm", { method: "POST", body: { actionId: register.data.pendingAction.id } });
  assert.equal(registered.status, 200, JSON.stringify(registered.data));
  const owned = await db.query("select name, breed from owner_horses where owner_id=$1 and name='Luna'", [ann]);
  assert.equal(owned.rows.length, 1);

  const billAsk = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Bill my client Ada $250", route: "/workspace/billing" },
  });
  assert.equal(billAsk.status, 200, JSON.stringify(billAsk.data));
  assert.equal(billAsk.data.pendingAction.kind, "create_invoice");
  assert.match(billAsk.data.pendingAction.summary, /1%/);
  assert.match(billAsk.data.pendingAction.summary, /3%/);
  const billed = await call("/api/ai/assistant/confirm", {
    method: "POST",
    stable: stableA,
    body: { id: billAsk.data.pendingAction.id },
  });
  assert.equal(billed.status, 200, JSON.stringify(billed.data));
  assert.match(billed.data.reply, /Draft invoice/);
  const invoices = await db.query("select stable_id, status, client_id from billing_invoices where client_id=$1 and status='draft'", [clientA]);
  assert.equal(invoices.rows.length >= 1, true);
  assert.equal(invoices.rows.every((row) => row.stable_id === stableA), true);
});

test("barn actions ask which barn when Supreme Q Racing and LG Racing are both available", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "List my clients", route: "/workspace/billing" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /Supreme Q Racing/);
  assert.match(asked.data.reply, /LG Racing/);
  assert.equal(asked.data.pendingAction, null);
  assert.equal(asked.data.navigateTo, null);
  assert.deepEqual(asked.data.chips, []);
  assert.doesNotMatch(asked.data.reply, /ask again/i);
});

test("breeding Q&A uses the full Markdown model prompt and emits no unsolicited nav links", async () => {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    key: process.env.STAYBLZ_AI_API_KEY,
    base: process.env.STAYBLZ_AI_BASE_URL,
    model: process.env.STAYBLZ_AI_MODEL,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.STAYBLZ_AI_API_KEY = "test-assistant-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
  const seen = [];
  const originalFetch = global.fetch;
  const markdown = [
    "## Breeding window",
    "",
    "**Timing:** Most mares are covered from February through June.",
    "",
    "- Watch teasing and follicle checks",
    "- Match the stallion booking to the mare's cycle",
    "",
    "Want the Utah breeding calendar next?",
  ].join("\n");
  global.fetch = async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      seen.push(JSON.parse(String(init.body)));
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ reply: markdown, navigateTo: "/stallions/mating", highlight: "mating", chips: [{ label: "Open Stallions → Mating", navigateTo: "/stallions/mating", highlight: "mating" }], unanswered: false }) } }],
        }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "When should I start breeding the mares this year", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].max_tokens, 4096);
    assert.match(seen[0].messages[0].content, /## and ### headings/);
    assert.match(seen[0].messages[0].content, /structured Markdown/);
    assert.doesNotMatch(seen[0].messages[0].content, /spoken aloud/);
    assert.match(asked.data.reply, /## Breeding window/);
    assert.match(asked.data.reply, /\n- Watch teasing/);
    assert.equal(asked.data.navigateTo, null);
    assert.deepEqual(asked.data.chips, []);
    assert.doesNotMatch(JSON.stringify(asked.data.chips), /Open Stallions|View my stallions|Open Stayblz Data|Open my horses|Open Race Watch/);
  } finally {
    global.fetch = originalFetch;
    if (previous.ai == null) delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    else process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = previous.ai;
    if (previous.key == null) delete process.env.STAYBLZ_AI_API_KEY;
    else process.env.STAYBLZ_AI_API_KEY = previous.key;
    if (previous.base == null) delete process.env.STAYBLZ_AI_BASE_URL;
    else process.env.STAYBLZ_AI_BASE_URL = previous.base;
    if (previous.model == null) delete process.env.STAYBLZ_AI_MODEL;
    else process.env.STAYBLZ_AI_MODEL = previous.model;
  }
});

test("multi-barn add-horse returns structured barn choices and zero unrelated nav links", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Add a horse named Sunrise, a Quarter Horse, to my stable", route: "/inventory" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction, null);
  assert.equal(asked.data.navigateTo, null);
  assert.deepEqual(asked.data.chips, []);
  assert.doesNotMatch(asked.data.reply, /ask again/i);
  assert.ok(Array.isArray(asked.data.choices));
  assert.equal(asked.data.choices.length, 2);
  const labels = asked.data.choices.map((row) => row.label).sort();
  assert.deepEqual(labels, ["LG Racing", "Supreme Q Racing"]);
  for (const choice of asked.data.choices) {
    assert.match(choice.prompt, /Sunrise/);
    assert.match(choice.prompt, new RegExp(choice.label));
    assert.ok(choice.barnId === stableA || choice.barnId === stableB);
  }

  const picked = asked.data.choices.find((row) => row.label === "Supreme Q Racing");
  const confirmAsk = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: picked.prompt, route: "/inventory" },
  });
  assert.equal(confirmAsk.status, 200, JSON.stringify(confirmAsk.data));
  assert.ok(confirmAsk.data.pendingAction);
  assert.equal(confirmAsk.data.pendingAction.kind, "add_stable_horse");
  assert.match(confirmAsk.data.pendingAction.summary, /Supreme Q Racing/);
});

test("reconfirming an already-confirmed action after clearing memory does not duplicate the write", async () => {
  const add = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableB,
    body: { message: "Add a horse named Cacheclear, a Quarter Horse, to my stable", route: "/inventory" },
  });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  assert.ok(add.data.pendingAction);
  const first = await call("/api/ai/assistant/confirm", {
    method: "POST",
    stable: stableB,
    body: { id: add.data.pendingAction.id },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  actions.resetCustomerPendingForTests();
  const second = await call("/api/ai/assistant/confirm", {
    method: "POST",
    stable: stableB,
    body: { id: add.data.pendingAction.id },
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.alreadyCompleted, true);
  const barnHorses = await db.query("select inventory from member_horses where stable_id=$1", [stableB]);
  assert.equal(barnHorses.rows.filter((row) => row.inventory.horseName === "Cacheclear").length, 1);
  const saved = await db.query("select payload from global_assistant_messages where user_id=$1 and role='assistant' order by created_at desc limit 8", [ann]);
  const card = saved.rows.map((row) => row.payload && row.payload.pendingAction).find((row) => row && row.id === add.data.pendingAction.id);
  assert.ok(card);
  assert.equal(card.status, "confirmed");
});

test("set reminder, list, complete, and keep reminders user-isolated", async () => {
  const created = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Set a reminder tomorrow at noon to check the mares", route: "/dashboard" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.reminder, null);
  assert.equal(created.data.pendingAction.kind, "create_reminder");
  const confirmed = await call("/api/ai/assistant/confirm", { method: "POST", body: { id: created.data.pendingAction.id } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.ok(confirmed.data.reminder);
  assert.ok(confirmed.data.reminder.id);
  assert.ok(confirmed.data.reminder.dueAt);

  const listed = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "List my reminders", route: "/dashboard" },
  });
  assert.match(listed.data.reply, /check the mares/i);

  const done = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Complete reminder check the mares", route: "/dashboard" },
  });
  assert.match(done.data.reply, /completed/i);

  const otherList = await call("/api/ai/assistant/reminders", { who: other });
  assert.equal(otherList.data.reminders.some((row) => row.id === confirmed.data.reminder.id), false);
});

async function withAdviceModel(run) {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    key: process.env.STAYBLZ_AI_API_KEY,
    base: process.env.STAYBLZ_AI_BASE_URL,
    model: process.env.STAYBLZ_AI_MODEL,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.STAYBLZ_AI_API_KEY = "test-assistant-key";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
  const seen = [];
  const originalFetch = global.fetch;
  const markdown = [
    "## Tapit mare nick",
    "",
    "**Cross:** Look for a stallion whose book complements Tapit's speed and stamina.",
    "",
    "- Check dosage and female family",
    "- Prefer a proven nick over a fashion sire",
    "",
    "Want a short list of nick patterns for this mare?",
  ].join("\n");
  global.fetch = async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      seen.push(JSON.parse(String(init.body)));
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ reply: markdown, navigateTo: "/stallions/mating", highlight: "mating", chips: [{ label: "Open my horses", navigateTo: "/account/horses", highlight: "horses" }], unanswered: false }) } }],
        }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    await run(seen);
  } finally {
    global.fetch = originalFetch;
    if (previous.ai == null) delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    else process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = previous.ai;
    if (previous.key == null) delete process.env.STAYBLZ_AI_API_KEY;
    else process.env.STAYBLZ_AI_API_KEY = previous.key;
    if (previous.base == null) delete process.env.STAYBLZ_AI_BASE_URL;
    else process.env.STAYBLZ_AI_BASE_URL = previous.base;
    if (previous.model == null) delete process.env.STAYBLZ_AI_MODEL;
    else process.env.STAYBLZ_AI_MODEL = previous.model;
  }
}

test("Tapit mare advice typo does not trigger list_horses and routes to the Markdown model", async () => {
  await withAdviceModel(async (seen) => {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What horse should I need my tapit mare to", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(seen.length, 1);
    assert.match(seen[0].messages[0].content, /## and ### headings/);
    assert.match(seen[0].messages[0].content, /structured Markdown/);
    assert.doesNotMatch(asked.data.reply, /Your horses:/i);
    assert.doesNotMatch(asked.data.reply, /Pending, Pending/);
    assert.match(asked.data.reply, /## Tapit mare nick/);
    assert.equal(asked.data.navigateTo, null);
    assert.deepEqual(asked.data.chips, []);
  });
});

test("stallion recommendation for a Tapit mare routes to the Markdown model", async () => {
  await withAdviceModel(async (seen) => {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What stallion should I breed my Tapit mare to?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(seen.length, 1);
    assert.match(seen[0].messages[0].content, /structured Markdown/);
    assert.doesNotMatch(asked.data.reply, /Your horses:/i);
    assert.match(asked.data.reply, /## Tapit mare nick/);
    assert.equal(asked.data.navigateTo, null);
    assert.deepEqual(asked.data.chips, []);
  });
});

test("Show my horses still lists inventory and summarizes repeated Pending rows", async () => {
  await db.query(
    `insert into owner_horses (owner_id, name, breed, registry, registration_number)
     values ($1, 'Pending', 'Thoroughbred', 'JC', 'PEND-1'),
            ($1, 'Pending', 'Thoroughbred', 'JC', 'PEND-2'),
            ($1, 'Pending', 'Thoroughbred', 'JC', 'PEND-3'),
            ($1, 'Aintnoloveinoaklahoma', 'Thoroughbred', 'JC', 'NAMED-1')`,
    [ann],
  );
  const listed = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Show my horses", route: "/dashboard" },
  });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.match(listed.data.reply, /Aintnoloveinoaklahoma/);
  assert.match(listed.data.reply, /\+ 3 pending horses/);
  assert.doesNotMatch(listed.data.reply, /Pending, Pending/);
  assert.equal(listed.data.navigateTo, null);
  assert.deepEqual(listed.data.chips, []);
});

test("add-horse breed follow-up keeps Test Runner in Supreme Q Racing and returns a confirm card", async () => {
  const first = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Add a horse named Test Runner to my stable", route: "/inventory" },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.pendingAction, null);
  assert.ok(Array.isArray(first.data.choices));
  assert.equal(first.data.choices.length, 2);
  const picked = first.data.choices.find((row) => row.label === "Supreme Q Racing");
  assert.ok(picked);
  assert.match(picked.prompt, /Test Runner/);
  assert.match(picked.prompt, /Supreme Q Racing/);

  const second = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: {
      message: "Add a horse named Test Runner to my stable in Supreme Q Racing",
      route: "/inventory",
      threadId: first.data.threadId,
    },
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.pendingAction, null);
  assert.match(second.data.reply, /What breed is Test Runner\?/);
  assert.match(second.data.reply, /Supreme Q Racing/);
  assert.doesNotMatch(second.data.reply, /Horse Added/i);

  const third = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: {
      message: "Thoroughbred",
      route: "/inventory",
      threadId: second.data.threadId || first.data.threadId,
    },
  });
  assert.equal(third.status, 200, JSON.stringify(third.data));
  assert.ok(third.data.pendingAction, JSON.stringify(third.data));
  assert.equal(third.data.pendingAction.kind, "add_stable_horse");
  assert.match(third.data.pendingAction.summary, /Test Runner/);
  assert.match(third.data.pendingAction.summary, /Thoroughbred/);
  assert.match(third.data.pendingAction.summary, /Supreme Q Racing/);
  assert.equal(third.data.facts.customerAction.kind, "add_stable_horse");
  assert.equal(third.data.facts.customerAction.stableId, stableA);
  assert.equal(third.data.facts.customerAction.payload.horseName, "Test Runner");
  assert.equal(third.data.facts.customerAction.payload.breed, "Thoroughbred");
  assert.doesNotMatch(third.data.reply, /Horse Added/i);
  assert.doesNotMatch(third.data.reply, /## Horse Added/);
  const barnHorses = await db.query("select inventory from member_horses where stable_id=$1", [stableA]);
  assert.equal(barnHorses.rows.some((row) => row.inventory.horseName === "Test Runner"), false);
});

test("model replies cannot claim a horse or invoice write without a confirm card", () => {
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /never say Horse Added, Invoice Created, or Done/i);
  assert.match(prompt.GLOBAL_ASSISTANT_SPOKEN_SYSTEM, /pendingAction card/);
  const cleaned = prompt.sanitizeAssistantReply(
    "## Horse Added to Supreme Q Racing\n\nOpen Inventory and add Test Runner yourself.",
    "Thoroughbred",
    {
      firstName: "Ann",
      horses: [],
      stallions: [],
      page: { route: "/inventory", title: "Inventory", heading: null, horseId: null, stallionId: null, horseName: null },
    },
  );
  assert.doesNotMatch(cleaned, /Horse Added/i);
  assert.match(cleaned, /Confirm card/);
  assert.match(cleaned, /nothing was added or created/i);
});

test("two simultaneous confirms of the same card add the horse only once", async () => {
  const add = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Add a horse named Twinconfirm, a Quarter Horse, to my stable", route: "/inventory" },
  });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  assert.ok(add.data.pendingAction);
  const [first, second] = await Promise.all([
    call("/api/ai/assistant/confirm", { method: "POST", stable: stableA, body: { id: add.data.pendingAction.id } }),
    call("/api/ai/assistant/confirm", { method: "POST", stable: stableA, body: { id: add.data.pendingAction.id } }),
  ]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(second.status, 200, JSON.stringify(second.data));
  const barnHorses = await db.query("select inventory from member_horses where stable_id=$1", [stableA]);
  assert.equal(barnHorses.rows.filter((row) => row.inventory.horseName === "Twinconfirm").length, 1);
});
