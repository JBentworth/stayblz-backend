const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BARN_ASSISTANT;
delete process.env.STAYBLZ_AI_API_KEY;
delete process.env.XAI_API_KEY;
delete process.env.OPENAI_API_KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const learn = require("../dist/lib/globalAssistantLearn");
const reminders = require("../dist/lib/globalAssistantReminders");
const racing = require("../dist/lib/globalAssistantRacing");
const voice = require("../dist/lib/globalAssistantVoice");
const prompt = require("../dist/lib/globalAssistantPrompt");
const contextLib = require("../dist/lib/globalAssistantContext");
const knowledge = require("../dist/lib/globalAssistantKnowledge");
const memory = require("../dist/lib/globalAssistantMemory");
const streamLib = require("../dist/lib/globalAssistantStream");
const assistant = require("../dist/lib/globalAssistant");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const staff = "c3333333-3333-4333-8333-333333333333";
const clientA = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, token, other, adminToken, stableA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4), ($5, $6)", [
    ann,
    "ann@example.test",
    ben,
    "ben@example.test",
    staff,
    "staff@example.test",
  ]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='ben@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  await db.query("update accounts set email='staff@example.test', first_name='Sam', last_name='Staff', platform_role='admin' where id=$1", [staff]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'barn_assistant', 'Anna, Stayblz Barn Assistant — $49.00 per month per barn', 4900, 'monthly', '2026-12-17')`,
    [stableA, ann],
  );
  await db.query("insert into billing_clients(id, stable_id, name, email, created_by) values ($1, $2, 'Ada', 'ada@example.test', $3)", [clientA, stableA, ann]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-1', $2, 50000, 0, '2026-11-01', '{"name":"Ada"}')`,
    [stableA, clientA],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  adminToken = auth.createSession({ id: staff, username: "staff@example.test", displayName: "Sam Staff", role: "admin", email: "staff@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(other);
  auth.destroySession(adminToken);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(() => {
  memory.resetAssistantConversationMemory();
  memory.setAssistantConversationNowForTests(null);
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

test("signed-out assistant routes stay closed", async () => {
  const chat = await call("/api/ai/assistant/chat", { method: "POST", who: null, body: { message: "Hello", route: "/dashboard" } });
  assert.equal(chat.status, 401);
});

test("page-aware chat walks the current screen and keeps conversation memory", async () => {
  const first = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Walk me through this page", route: "/claim-game" },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.beta, true);
  assert.equal(first.data.speaker, "Stayblz");
  assert.match(first.data.reply, /Claim Game/);
  assert.equal(first.data.route, "/claim-game");
  assert.ok(first.data.threadId);
  assert.ok(first.data.messageId);
  assert.equal(first.data.migrationPending, false);
  assert.notEqual(first.data.code, "billing_unavailable");
  assert.notEqual(first.data.code, "PAYMENT_METHOD_REQUIRED");

  const second = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Open Stayblz Data", route: "/claim-game", threadId: first.data.threadId },
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.threadId, first.data.threadId);
  assert.equal(second.data.navigateTo, "/stayblz-data");

  const rows = await db.query("select role, body from global_assistant_messages where thread_id=$1 order by created_at", [first.data.threadId]);
  assert.ok(rows.rows.length >= 4);
});

test("natural-language reminders can be listed, snoozed, completed, and stay user-isolated", async () => {
  const due = reminders.parseReminderDueAt("remind me Friday to send a stakes nomination payment", new Date("2026-12-23T18:00:00Z"));
  assert.equal(due.toISOString().startsWith("2026-12-25"), true);

  const created = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "remind me Friday to send a stakes nomination payment", route: "/nominations" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.reminder, null);
  assert.ok(created.data.pendingAction);
  assert.equal(created.data.pendingAction.kind, "create_reminder");
  const confirmed = await call("/api/ai/assistant/confirm", { method: "POST", body: { id: created.data.pendingAction.id } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.ok(confirmed.data.reminder);
  assert.match(confirmed.data.reminder.title, /stakes nomination payment/i);
  assert.equal(confirmed.data.reminder.entityType, "nomination");

  const listed = await call("/api/ai/assistant/reminders");
  assert.equal(listed.status, 200);
  assert.equal(listed.data.migrationPending, false);
  assert.ok(listed.data.reminders.some((row) => row.id === confirmed.data.reminder.id));

  const otherList = await call("/api/ai/assistant/reminders", { who: other });
  assert.equal(otherList.data.reminders.some((row) => row.id === confirmed.data.reminder.id), false);

  const stolen = await call("/api/ai/assistant/reminders/" + confirmed.data.reminder.id, {
    method: "PATCH",
    who: other,
    body: { status: "completed" },
  });
  assert.equal(stolen.status, 404);

  const snoozed = await call("/api/ai/assistant/reminders/" + confirmed.data.reminder.id, {
    method: "PATCH",
    body: { status: "snoozed", snoozeUntil: "2026-12-28T16:00:00.000Z" },
  });
  assert.equal(snoozed.status, 200, JSON.stringify(snoozed.data));
  assert.equal(snoozed.data.reminder.status, "snoozed");

  const done = await call("/api/ai/assistant/reminders/" + confirmed.data.reminder.id, {
    method: "PATCH",
    body: { status: "completed" },
  });
  assert.equal(done.data.reminder.status, "completed");
});

test("proactive returns due reminders and overdue invoice nudges", async () => {
  const reminder = await call("/api/ai/assistant/reminders", {
    method: "POST",
    body: { title: "Bill John Smith", dueAt: new Date(Date.now() + 60 * 60_000).toISOString(), entityType: "owner", actionRoute: "/workspace/billing" },
  });
  assert.equal(reminder.status, 201, JSON.stringify(reminder.data));
  const proactive = await call("/api/ai/assistant/proactive", { stable: stableA });
  assert.equal(proactive.status, 200, JSON.stringify(proactive.data));
  assert.equal(proactive.data.migrationPending, false);
  assert.ok(proactive.data.reminders.some((row) => row.title === "Bill John Smith"));
  assert.ok(proactive.data.nudges.some((row) => row.kind === "overdue_invoice"));
  assert.ok(proactive.data.speech);
});

test("Barn Office billing intents reuse Anna and keep confirm cards", async () => {
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Who owes me money?", route: "/workspace/billing" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.speaker, "Anna");
  assert.match(asked.data.reply, /\$500\.00/);

  const write = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Send a reminder to everyone 15+ days late", route: "/workspace/billing" },
  });
  assert.equal(write.status, 200, JSON.stringify(write.data));
  assert.equal(write.data.speaker, "Anna");
  assert.ok(write.data.pendingAction);
  assert.equal(write.data.pendingAction.kind, "send_reminders");

  const hidden = await call("/api/workspace/billing/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Who owes me money?" },
  });
  assert.equal(hidden.status, 404);

  const cancelled = await call("/api/ai/assistant/actions/" + write.data.pendingAction.id + "/cancel", {
    method: "POST",
    stable: stableA,
  });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
});

test("feedback and the daily job create draft knowledge, never auto-approved notes", async () => {
  const chat = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "What is the secret auction password?", route: "/auctions" },
  });
  assert.equal(chat.status, 200, JSON.stringify(chat.data));
  const rated = await call("/api/ai/assistant/feedback", {
    method: "POST",
    body: { messageId: chat.data.messageId, rating: "down", correction: "Say that Stayblz does not keep auction passwords." },
  });
  assert.equal(rated.status, 200, JSON.stringify(rated.data));
  assert.equal(rated.data.saved, true);

  const memberReview = await call("/api/ai/assistant/admin/knowledge");
  assert.equal(memberReview.status, 403);

  const learned = await learn.runGlobalAssistantLearning();
  assert.equal(learned.skipped, false);
  assert.ok(learned.drafted >= 1);

  const drafts = await call("/api/ai/assistant/admin/knowledge?status=draft", { who: adminToken });
  assert.equal(drafts.status, 200, JSON.stringify(drafts.data));
  assert.ok(drafts.data.entries.length >= 1);
  assert.equal(drafts.data.entries.every((row) => row.status === "draft"), true);

  const approved = await call("/api/ai/assistant/admin/knowledge/" + drafts.data.entries[0].id, {
    method: "PATCH",
    who: adminToken,
    body: { status: "approved" },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.entry.status, "approved");
});

function isoDayFromNow(days) {
  const at = new Date();
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

function tomorrowUtcDay() {
  return isoDayFromNow(1);
}

function assistantContext() {
  return {
    userId: ann,
    firstName: "Ann",
    lastName: "Archer",
    displayName: "Ann Archer",
    racingRole: "owner",
    organisation: "Barn A",
    city: null,
    stables: [],
    horses: [],
    stallions: [],
    raceWatch: [],
    unpaidInvoiceCount: null,
    page: { route: "/dashboard", title: "Dashboard", heading: null, horseId: null, stallionId: null, horseName: null },
    partial: false,
  };
}

function denverParts(due) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Denver",
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(due);
  const pick = (type) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    weekday: pick("weekday"),
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: Number(pick("hour")) % 24,
    minute: Number(pick("minute")),
  };
}

test("modeledReply reads fenced JSON and keeps a plain-text model answer", () => {
  const context = assistantContext();
  const fenced = assistant.modeledReply(
    "```json\n" + JSON.stringify({
      reply: "Bring a lead rope.\n\n- Halter\n- Water",
      navigateTo: "/account/horses",
      highlight: "horses",
      chips: [],
      unanswered: false,
    }) + "\n```",
    "What should I pack?",
    context,
  );
  assert.ok(fenced);
  assert.match(fenced.reply, /Bring a lead rope/);
  assert.match(fenced.reply, /\n\n- Halter\n- Water/);
  assert.equal(fenced.navigateTo, "/account/horses");

  const plain = assistant.modeledReply("California is west of New Mexico.", "Where is California?", context);
  assert.ok(plain);
  assert.equal(plain.reply, "California is west of New Mexico.");
  assert.equal(plain.navigateTo, null);
});

test("sanitizeAssistantReply keeps paragraph breaks and bullet lists", () => {
  const cleaned = prompt.sanitizeAssistantReply(
    "Pack these:\r\n\r\n- Halter  \r\n- Water\r\n\r\n\r\nThen leave.",
    "What should I pack?",
    assistantContext(),
  );
  assert.equal(cleaned, "Pack these:\n\n- Halter\n- Water\n\nThen leave.");
});

test("fallbackAssistantReply does not navigate and asks the member to retry", () => {
  const fallback = prompt.fallbackAssistantReply("How far is it from California to New Mexico?", assistantContext());
  assert.equal(fallback.navigateTo, null);
  assert.equal(fallback.reply, "I couldn't reach the AI service just now—please tap Retry in a moment.");
  assert.doesNotMatch(fallback.reply, /I can help with everyday questions and with Stayblz/);
});

test("parseReminderDueAt reads clock times in America/Denver and cleans titles", () => {
  const now = new Date("2026-12-23T18:00:00Z");
  const noon = reminders.parseReminderDueAt("remind me tomorrow at noon to check", now);
  assert.deepEqual(denverParts(noon), { weekday: "Thursday", year: "2026", month: "12", day: "24", hour: 12, minute: 0 });

  const three = reminders.parseReminderDueAt("remind me tomorrow at 3pm to check", now);
  assert.deepEqual(denverParts(three), { weekday: "Thursday", year: "2026", month: "12", day: "24", hour: 15, minute: 0 });

  const friday = reminders.parseReminderDueAt("remind me Friday at 7:30 am to call the vet", now);
  assert.deepEqual(denverParts(friday), { weekday: "Friday", year: "2026", month: "12", day: "25", hour: 7, minute: 30 });

  assert.equal(reminders.reminderTitle("Check tomorrow at noon"), "Check");
  assert.equal(reminders.reminderTitle("remind me Friday at 7:30 am to call the vet"), "call the vet");
  assert.equal(reminders.reminderTimeSpecified("remind me tomorrow at noon"), true);
});

test("race-run asks extract the horse and never invent a due date", () => {
  assert.equal(reminders.extractHorseNameFromRaceAsk("Remind me when Kiss n rose runs"), "Kiss n rose");
  assert.equal(reminders.extractHorseNameFromRaceAsk("when does Kiss n rose run?"), "Kiss n rose");
  assert.equal(reminders.extractHorseNameFromRaceAsk("tell me when Kiss n rose is entered"), "Kiss n rose");
  assert.equal(reminders.isRaceRunAsk("Remind me when Kiss n rose runs"), true);
  assert.equal(reminders.reminderTimeSpecified("Remind me when Kiss n rose runs"), false);
  assert.equal(reminders.isEventTiedReminder("remind me to bill John"), false);
});

test("Remind me when Kiss n rose runs with no upcoming entry does not invent a date", async () => {
  await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|kiss n rose', 'gallops', 'Kiss N Rose', '2026-11-02')",
  );
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Remind me when Kiss n rose runs", route: "/dashboard" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /Kiss N Rose doesn't have an upcoming entry listed yet/i);
  assert.doesNotMatch(asked.data.reply, /assistant tables/i);
  assert.doesNotMatch(asked.data.reply, /migration/i);
  assert.doesNotMatch(asked.data.reply, /9:00 AM/);
  assert.doesNotMatch(asked.data.reply, /For now:/);
  assert.equal(asked.data.reminder, null);
  assert.equal(asked.data.navigateTo, null);
  assert.deepEqual(asked.data.chips, []);
  const lookup = await racing.lookupHorseRace("Kiss n rose");
  assert.equal(lookup.horseName, "Kiss N Rose");
  assert.equal(lookup.upcoming, null);
});

test("Remind me when Kiss n rose runs quotes the stored upcoming entry", async () => {
  const raceDay = isoDayFromNow(5);
  const postTime = `${raceDay}T20:30:00.000Z`;
  await db.query(
    "insert into formfav_cards (code, race_date, slug, race_number, track, country, race_name, start_time, timezone, status) values ('gallops', $1, 'oaklawn-park', 7, 'Oaklawn Park', 'us', 'Allowance', $2, 'America/Chicago', 'pending')",
    [raceDay, postTime],
  );
  await db.query(
    "insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, scratched) values ('gallops', $1, 'oaklawn-park', 7, 'gallops|kiss n rose', 'Kiss N Rose', false)",
    [raceDay],
  );
  const asked = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Remind me when Kiss n rose runs", route: "/dashboard" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /Kiss N Rose is entered/i);
  assert.match(asked.data.reply, /Oaklawn Park/);
  assert.match(asked.data.reply, /race 7/);
  const denverPost = new Date(postTime).toLocaleString("en-US", {
    timeZone: "America/Denver",
    hour: "numeric",
    minute: "2-digit",
  });
  assert.match(asked.data.reply, new RegExp(denverPost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(asked.data.reply, /assistant tables/i);
  assert.doesNotMatch(asked.data.reply, /9:00 AM/);
  if (raceDay !== tomorrowUtcDay()) {
    assert.doesNotMatch(asked.data.reply, /tomorrow/i);
  }
  assert.ok(asked.data.reminder);
  assert.equal(asked.data.reminder.entityType, "race");
  assert.equal(new Date(asked.data.reminder.dueAt).toISOString(), new Date(postTime).toISOString());
  assert.equal(asked.data.navigateTo, null);
  assert.deepEqual(asked.data.chips, []);

  const question = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "when does Kiss n rose run?", route: "/dashboard" },
  });
  assert.equal(question.status, 200, JSON.stringify(question.data));
  assert.match(question.data.reply, /Oaklawn Park/);
  assert.equal(question.data.reminder, null);
});

test("undated to-do reminders label the default time and undated nominations ask when", async () => {
  const todo = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "remind me to bill John", route: "/workspace/billing" },
  });
  assert.equal(todo.status, 200, JSON.stringify(todo.data));
  assert.match(todo.data.reply, /tomorrow at 9:00 AM \(change anytime\)/i);
  assert.doesNotMatch(todo.data.reply, /assistant tables/i);
  assert.equal(todo.data.pendingAction.kind, "create_reminder");
  assert.equal(todo.data.reminder, null);

  const nomination = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "remind me when the stakes nomination is due", route: "/nominations" },
  });
  assert.equal(nomination.status, 200, JSON.stringify(nomination.data));
  assert.match(nomination.data.reply, /When should I remind you/i);
  assert.doesNotMatch(nomination.data.reply, /9:00 AM/);
  assert.equal(nomination.data.reminder, null);
});

test("voice dictation maps racing misspellings onto Stayblz names", () => {
  assert.equal(voice.normalizeAssistantSpeech("What's my equibase sure ID?"), "What's my Equibase sire ID?");
  assert.equal(voice.normalizeAssistantSpeech("Open form fav"), "Open FormFav");
  assert.equal(voice.normalizeAssistantSpeech("take me to barn office"), "take me to Barn Office");
  assert.equal(voice.identityAskKind("What's my equibase sure ID?"), "sire");
  assert.equal(voice.isIdentityAsk("What's my Equibase ID?"), true);
});

test("robotic model phrasing is rewritten into a natural Stayblz reply", () => {
  const context = {
    userId: ann,
    firstName: "Ann",
    lastName: "Archer",
    displayName: "Ann Archer",
    racingRole: "owner",
    organisation: "Barn A",
    city: null,
    stables: [],
    horses: [],
    stallions: [],
    raceWatch: [],
    unpaidInvoiceCount: null,
    page: { route: "/dashboard", title: "Dashboard", heading: null, horseId: null, stallionId: null, horseName: null },
    partial: false,
  };
  const cleaned = prompt.sanitizeAssistantReply("No equibase sure ID is provided in the given data.", "What's my equibase sure ID?", context);
  assert.doesNotMatch(cleaned, /in the given data/i);
  assert.doesNotMatch(cleaned, /provided context/i);
  assert.doesNotMatch(cleaned, /as an AI/i);
  assert.match(cleaned, /Ann/);
  assert.match(cleaned, /Equibase|sire|registration|horses|stallion/i);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /Never invent a member's IDs/);
  assert.doesNotMatch(prompt.GLOBAL_ASSISTANT_SYSTEM, /Use only the facts in the user message/);
  assert.doesNotMatch(prompt.GLOBAL_ASSISTANT_SYSTEM, /\bconcise\b/i);
  assert.match(prompt.GLOBAL_ASSISTANT_SYSTEM, /Markdown headings/);
  assert.match(prompt.GLOBAL_ASSISTANT_SPOKEN_SYSTEM, /2 to 4 natural conversational sentences/);
  assert.match(prompt.assistantSystemPrompt({ liveVision: true }), /spoken aloud/);
  assert.match(prompt.assistantSystemPrompt({ voiceMode: true }), /Do not use Markdown/);
  assert.equal(prompt.globalAssistantUsesFormExtractionGuardrails(), false);
});

test("Equibase ID questions stay natural, grounded, and user-isolated", async () => {
  await db.query(
    `insert into owner_horses (owner_id, name, breed, registry, registration_number)
     values ($1, 'Secret Colt', 'Thoroughbred', 'JC', 'SECRET-BEN-99')`,
    [ben],
  );

  const missing = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "What's my equibase sure ID?", route: "/dashboard" },
  });
  assert.equal(missing.status, 200, JSON.stringify(missing.data));
  assert.equal(missing.data.speaker, "Stayblz");
  assert.doesNotMatch(missing.data.reply, /in the given data/i);
  assert.doesNotMatch(missing.data.reply, /provided context/i);
  assert.doesNotMatch(missing.data.reply, /based on the JSON/i);
  assert.doesNotMatch(missing.data.reply, /SECRET-BEN-99/);
  assert.match(missing.data.reply, /Ann/);
  assert.match(missing.data.reply, /Equibase|registration|stallion|horses/i);
  assert.equal(missing.data.navigateTo, null);
  assert.deepEqual(missing.data.chips, []);

  const horseId = (
    await db.query(
      `insert into owner_horses (owner_id, name, breed, registry, registration_number)
       values ($1, 'Papered Mare', 'Thoroughbred', 'JC', '12345678') returning id`,
      [ann],
    )
  ).rows[0].id;
  await db.query(
    `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, registry, registration, location, region, season_year, published_at)
     values ($1, 'Ann Archer', now(), 'published', 'Kentucky Star', 'thoroughbred', 'JC', 'T-998877', 'Lexington KY', 'US-KY', 2026, now())`,
    [ann],
  );

  const saved = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: {
      message: "What's my Equibase ID?",
      route: "/community/horses/" + horseId,
      pageContext: { horseId, horseName: "Papered Mare", heading: "Papered Mare" },
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.match(saved.data.reply, /Papered Mare/);
  assert.match(saved.data.reply, /12345678/);
  assert.doesNotMatch(saved.data.reply, /SECRET-BEN-99/);
  assert.doesNotMatch(saved.data.reply, /in the given data/i);
  assert.equal(saved.data.navigateTo, null);
  assert.deepEqual(saved.data.chips, []);

  const sire = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "What's my equibase sure ID?", route: "/stallions" },
  });
  assert.equal(sire.status, 200, JSON.stringify(sire.data));
  assert.match(sire.data.reply, /Kentucky Star/);
  assert.match(sire.data.reply, /T-998877/);
  assert.doesNotMatch(sire.data.reply, /SECRET-BEN-99/);
  assert.doesNotMatch(sire.data.reply, /in the given data/i);

  const snapshot = await contextLib.loadAssistantAccountContext(
    { id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test", profile: { firstName: "Ann", lastName: "Archer", country: "US", racingRole: "owner" } },
    "/dashboard",
    null,
  );
  assert.equal(snapshot.horses.some((horse) => horse.registrationNumber === "12345678"), true);
  assert.equal(snapshot.horses.some((horse) => horse.registrationNumber === "SECRET-BEN-99"), false);
  assert.equal(snapshot.stallions.some((stallion) => stallion.registration === "T-998877"), true);
  assert.equal(snapshot.unpaidInvoiceCount >= 1, true);

  const other = await contextLib.loadAssistantAccountContext(
    { id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" },
    "/dashboard",
    null,
  );
  assert.equal(other.horses.some((horse) => horse.registrationNumber === "12345678"), false);
  assert.equal(other.stallions.some((stallion) => stallion.registration === "T-998877"), false);
});

test("voice dictation still opens FormFav and Barn Office", async () => {
  const formfav = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Open form fav", route: "/dashboard" },
  });
  assert.equal(formfav.status, 200, JSON.stringify(formfav.data));
  assert.equal(formfav.data.navigateTo, "/stayblz-data");

  const barn = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Who owes me money?", route: "/workspace/billing" },
  });
  assert.equal(barn.status, 200, JSON.stringify(barn.data));
  assert.equal(barn.data.speaker, "Anna");
});

test("Stayblz expert answers how-to and racing-term questions with a real screen", async () => {
  const map = knowledge.knowledgeMapIndex();
  assert.ok(map.some((row) => row.section === "Barn Office & Billing"));
  assert.ok(map.some((row) => row.section === "Horses, Profiles & Registry"));
  const selected = knowledge.selectKnowledgeForPrompt("/dashboard", "How do I add a horse?");
  assert.ok(selected.articles.some((row) => row.path === "/account/horses"));
  assert.ok(selected.map.length >= 8);

  const addHorse = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "How do I add a horse?", route: "/dashboard" },
  });
  assert.equal(addHorse.status, 200, JSON.stringify(addHorse.data));
  assert.match(addHorse.data.reply, /My horses|Add horse/i);
  assert.equal(addHorse.data.navigateTo, null);
  assert.doesNotMatch(addHorse.data.reply, /in the given data/i);
  assert.deepEqual(addHorse.data.chips, []);

  const invoice = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "How do I send an invoice?", route: "/dashboard" },
  });
  assert.equal(invoice.status, 200, JSON.stringify(invoice.data));
  assert.match(invoice.data.reply, /invoice|Barn Office|Send/i);
  assert.equal(invoice.data.navigateTo, null);
  assert.deepEqual(invoice.data.chips, []);
  assert.doesNotMatch(invoice.data.reply, /JSON/i);

  const claiming = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "What is a claiming race?", route: "/dashboard" },
  });
  assert.equal(claiming.status, 200, JSON.stringify(claiming.data));
  assert.match(claiming.data.reply, /claiming price/i);
  assert.equal(claiming.data.navigateTo, null);
  assert.deepEqual(claiming.data.chips, []);

  const nomination = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "What is a nomination payment?", route: "/nominations" },
  });
  assert.equal(nomination.status, 200, JSON.stringify(nomination.data));
  assert.match(nomination.data.reply, /nominat/i);
  assert.equal(nomination.data.navigateTo, null);
  assert.deepEqual(nomination.data.chips, []);

  const equibaseTerm = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "What is an Equibase ID?", route: "/dashboard" },
  });
  assert.equal(equibaseTerm.status, 200, JSON.stringify(equibaseTerm.data));
  assert.match(equibaseTerm.data.reply, /Equibase/i);
  assert.match(equibaseTerm.data.reply, /reference number|registration/i);
  assert.doesNotMatch(equibaseTerm.data.reply, /in the given data/i);
  assert.equal(equibaseTerm.data.navigateTo, null);
  assert.deepEqual(equibaseTerm.data.chips, []);
});

test("global assistant chat uses a conversational prompt and can answer general questions", async () => {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    key: process.env.STAYBLZ_AI_API_KEY,
    base: process.env.STAYBLZ_AI_BASE_URL,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.STAYBLZ_AI_API_KEY = "test-assistant-key";
  process.env.STAYBLZ_AI_BASE_URL = "http://assistant-model.test";
  const seen = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      seen.push(JSON.parse(String(init.body)));
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "California to New Mexico is roughly 700 to 900 miles, depending on the route.",
                  navigateTo: null,
                  highlight: null,
                  chips: [],
                  unanswered: false,
                }),
              },
            },
          ],
        }),
      };
    }
    return originalFetch(url, init);
  };
  try {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "How far is it from California to New Mexico?", route: "/dashboard" },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /California to New Mexico/i);
    assert.match(asked.data.reply, /miles/i);
    assert.doesNotMatch(asked.data.reply, /in the given data/i);
    assert.equal(seen.length, 1);
    const system = seen[0].messages[0].content;
    assert.equal(seen[0].messages[0].role, "system");
    assert.doesNotMatch(system, /Use only the facts in the user message/);
    assert.doesNotMatch(system, /If a fact is not there, leave it out/);
    assert.doesNotMatch(system, /Always include notChecked/);
    assert.match(system, /general knowledge/i);
    assert.match(system, /Never invent a member's IDs/);
    const userPayload = prompt.parseAssistantUserPayload(seen[0].messages[seen[0].messages.length - 1].content);
    assert.equal(userPayload.message, "How far is it from California to New Mexico?");
    assert.ok(userPayload.stayblzKnowledge);
    assert.ok(userPayload.accountContext);

    const privateAsk = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "What's my Equibase ID?", route: "/dashboard" },
    });
    assert.equal(privateAsk.status, 200, JSON.stringify(privateAsk.data));
    assert.doesNotMatch(privateAsk.data.reply, /SECRET-BEN-99/);
    assert.match(privateAsk.data.reply, /Equibase|registration|horses/i);
    assert.doesNotMatch(privateAsk.data.reply, /in the given data/i);
  } finally {
    global.fetch = originalFetch;
    if (previous.ai == null) delete process.env.GLOBAL_ASSISTANT_AI_IN_TESTS;
    else process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = previous.ai;
    if (previous.key == null) delete process.env.STAYBLZ_AI_API_KEY;
    else process.env.STAYBLZ_AI_API_KEY = previous.key;
    if (previous.base == null) delete process.env.STAYBLZ_AI_BASE_URL;
    else process.env.STAYBLZ_AI_BASE_URL = previous.base;
  }
});

function foalingReply(messages) {
  const blob = JSON.stringify(messages);
  const followUp = messages.some((row) => row.role === "user" && /foaling season/i.test(String(row.content)))
    && messages.some((row) => /how many in april/i.test(String(row.content)));
  if (followUp) return "Most Thoroughbred and Quarter Horse foals arrive in April, with a smaller share in May.";
  if (/foaling season/i.test(blob)) {
    return "Foaling season for Thoroughbreds and Quarter Horses runs January through June in the Northern Hemisphere, with most births in April and May.";
  }
  return "April nomination payments keep a horse eligible for several stakes.";
}

async function withAssistantModel(run) {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    key: process.env.STAYBLZ_AI_API_KEY,
    base: process.env.STAYBLZ_AI_BASE_URL,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.STAYBLZ_AI_API_KEY = "test-assistant-key";
  process.env.STAYBLZ_AI_BASE_URL = "http://assistant-model.test";
  const seen = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      const payload = JSON.parse(String(init.body));
      seen.push(payload);
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ reply: foalingReply(payload.messages), navigateTo: null, highlight: null, chips: [], unanswered: false }) } }],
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
  }
}

function priorTurns(payload) {
  return payload.messages.filter((row, index) => index > 0 && index < payload.messages.length - 1);
}

test("in-memory conversation buffer stays bounded, expires, and isolates users", () => {
  const long = "x".repeat(5000);
  memory.rememberAssistantConversation(ann, "default", long, long);
  const stored = memory.readAssistantConversation(ann, "default");
  assert.equal(stored.length, 2);
  assert.equal(stored[0].content.length, 4000);
  assert.equal(stored[1].content.length, 4000);

  for (let i = 0; i < 7; i += 1) {
    memory.rememberAssistantConversation(ann, "clip", `user ${i}`, `assistant ${i}`);
  }
  const clipped = memory.readAssistantConversation(ann, "clip");
  assert.equal(clipped.length, 12);
  assert.equal(clipped[0].content, "user 1");
  assert.equal(clipped[11].content, "assistant 6");

  memory.rememberAssistantConversation(ann, "mine", "When is foaling season", "Foaling season runs January through June.");
  assert.equal(memory.readAssistantConversation(ben, "mine").length, 0);
  assert.equal(memory.readAssistantConversation(ben, "default").length, 0);
  assert.match(memory.readAssistantConversation(ann, "mine")[0].content, /foaling season/i);

  let now = 1_000_000;
  memory.setAssistantConversationNowForTests(() => now);
  memory.rememberAssistantConversation(ann, "ttl", "When is foaling season", "January through June.");
  now += memory.ASSISTANT_MEMORY_TTL_MS + 1;
  assert.equal(memory.readAssistantConversation(ann, "ttl").length, 0);

  memory.resetAssistantConversationMemory();
  memory.setAssistantConversationNowForTests(null);
  for (let i = 0; i < memory.ASSISTANT_MEMORY_MAX_CONVERSATIONS + 1; i += 1) {
    memory.rememberAssistantConversation(ann, `c${i}`, `ask ${i}`, `reply ${i}`);
  }
  assert.equal(memory.assistantConversationCount(), memory.ASSISTANT_MEMORY_MAX_CONVERSATIONS);
  assert.equal(memory.readAssistantConversation(ann, "c0").length, 0);
  assert.equal(memory.readAssistantConversation(ann, `c${memory.ASSISTANT_MEMORY_MAX_CONVERSATIONS}`).length, 2);
});

test("follow-up foaling questions keep Turn 1 in the LLM messages via memory", async () => {
  await withAssistantModel(async (seen) => {
    const first = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "When is foaling season", route: "/dashboard" },
    });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.match(first.data.reply, /Foaling season/i);

    const second = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "How many in April every year", route: "/dashboard" },
    });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.match(second.data.reply, /April/i);
    assert.doesNotMatch(second.data.reply, /nomination/i);
    assert.equal(seen.length, 2);
    const follow = seen[1];
    const prior = priorTurns(follow);
    assert.ok(prior.some((row) => row.role === "user" && /When is foaling season/i.test(row.content)));
    assert.ok(prior.some((row) => row.role === "assistant" && /Foaling season/i.test(row.content)));
    const current = prompt.parseAssistantUserPayload(follow.messages[follow.messages.length - 1].content);
    assert.equal(current.message, "How many in April every year");
    assert.equal(knowledge.expertAssistantAnswer("How many in April every year", "/dashboard"), null);
    assert.equal(memory.isAssistantFollowUp("How many in April every year"), true);
  });
});

test("follow-up foaling questions keep Turn 1 from req.body.history", async () => {
  await withAssistantModel(async (seen) => {
    const asked = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: {
        message: "How many in April every year",
        route: "/dashboard",
        history: [
          { role: "user", content: "When is foaling season" },
          { role: "assistant", content: "Foaling season for Thoroughbreds and Quarter Horses runs January through June in the Northern Hemisphere, with most births in April and May." },
          { role: "user", content: "How many in April every year" },
        ],
      },
    });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.match(asked.data.reply, /April/i);
    assert.doesNotMatch(asked.data.reply, /nomination/i);
    assert.equal(seen.length, 1);
    const prior = priorTurns(seen[0]);
    assert.equal(prior.filter((row) => row.role === "user" && /How many in April every year/i.test(row.content)).length, 0);
    assert.ok(prior.some((row) => row.role === "user" && /When is foaling season/i.test(row.content)));
    assert.ok(prior.some((row) => row.role === "assistant" && /Foaling season/i.test(row.content)));
  });
});

test("assistant memory never leaks User A turns to User B", async () => {
  await withAssistantModel(async (seen) => {
    const first = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "When is foaling season", route: "/dashboard" },
    });
    assert.equal(first.status, 200, JSON.stringify(first.data));

    const otherAsk = await call("/api/ai/assistant/chat", {
      method: "POST",
      who: other,
      body: { message: "How many in April every year", route: "/dashboard" },
    });
    assert.equal(otherAsk.status, 200, JSON.stringify(otherAsk.data));
    assert.equal(seen.length, 2);
    const leaked = priorTurns(seen[1]);
    assert.equal(leaked.some((row) => /foaling season/i.test(String(row.content))), false);
    assert.match(otherAsk.data.reply, /nomination/i);
  });
});

function parseSse(text) {
  const events = [];
  for (const block of String(text).split(/\n\n/)) {
    if (!block.trim()) continue;
    if (block.split(/\n/).every((line) => !line.trim() || line.startsWith(":"))) continue;
    let event = "message";
    const data = [];
    for (const line of block.split(/\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    events.push({ event, data: data.length ? JSON.parse(data.join("\n")) : null });
  }
  return events;
}

async function streamCall(path, { body, who = token, signal } = {}) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: {
      ...(who ? { Authorization: "Bearer " + who } : {}),
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal,
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, events: parseSse(text) };
}

function modelJson(reply) {
  return JSON.stringify({ reply, navigateTo: null, highlight: null, chips: [], unanswered: false });
}

function modelSseBody(reply) {
  const json = modelJson(reply);
  const mid = Math.max(8, Math.floor(json.length / 2));
  const parts = [json.slice(0, mid), json.slice(mid)];
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

async function withAssistantStreamModel(run, { delayMs = 0 } = {}) {
  const previous = {
    ai: process.env.GLOBAL_ASSISTANT_AI_IN_TESTS,
    key: process.env.STAYBLZ_AI_API_KEY,
    base: process.env.STAYBLZ_AI_BASE_URL,
  };
  process.env.GLOBAL_ASSISTANT_AI_IN_TESTS = "1";
  process.env.STAYBLZ_AI_API_KEY = "test-assistant-key";
  process.env.STAYBLZ_AI_BASE_URL = "http://assistant-model.test";
  const seen = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      const payload = JSON.parse(String(init.body));
      seen.push(payload);
      const reply = foalingReply(payload.messages);
      if (payload.stream) {
        if (delayMs) {
          const encoder = new TextEncoder();
          let timer = null;
          const body = new ReadableStream({
            start(controller) {
              timer = setTimeout(() => {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: modelJson(reply) } }] })}\n\n`));
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                controller.close();
              }, delayMs);
            },
            cancel() {
              if (timer) clearTimeout(timer);
            },
          });
          return { ok: true, body };
        }
        return { ok: true, body: modelSseBody(reply) };
      }
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: modelJson(reply) } }] }),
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
  }
}

test("stream reply extractor reads JSON deltas without waiting for the full object", () => {
  assert.equal(streamLib.replyPrefixFromModelJson('{"reply":"Foaling'), "Foaling");
  assert.equal(streamLib.replyPrefixFromModelJson('{"reply":"Foaling season","chips":[]}'), "Foaling season");
  assert.equal(streamLib.replyPrefixFromModelJson('{"reply":"Say \\"hello'), 'Say "hello');
  const first = streamLib.nextReplyDelta('{"reply":"Foal', "");
  assert.equal(first.delta, "Foal");
  const second = streamLib.nextReplyDelta('{"reply":"Foaling season"', first.emitted);
  assert.equal(second.delta, "ing season");
});

test("signed-out assistant stream stays closed", async () => {
  const chat = await streamCall("/api/ai/assistant/chat/stream", { who: null, body: { message: "Hello", route: "/dashboard" } });
  assert.equal(chat.status, 401);
});

test("assistant stream sets SSE headers and emits matcher replies as delta then done", async () => {
  const streamed = await streamCall("/api/ai/assistant/chat/stream", {
    body: { message: "Walk me through this page", route: "/claim-game" },
  });
  assert.equal(streamed.status, 200, streamed.text);
  assert.match(String(streamed.headers.get("content-type")), /text\/event-stream/);
  assert.equal(streamed.headers.get("cache-control"), "no-cache, no-transform");
  assert.equal(streamed.headers.get("connection"), "keep-alive");
  assert.equal(streamed.headers.get("x-accel-buffering"), "no");
  assert.match(streamed.text, /: connected/);
  assert.equal(streamed.events[0].event, "status");
  assert.equal(streamed.events[0].data.phase, "thinking");
  const deltas = streamed.events.filter((row) => row.event === "delta").map((row) => row.data.text).join("");
  const done = streamed.events.find((row) => row.event === "done");
  assert.ok(done, streamed.text);
  assert.match(deltas, /Claim Game/);
  assert.match(done.data.reply, /Claim Game/);
  assert.equal(done.data.speaker, "Stayblz");
  assert.equal(done.data.route, "/claim-game");
  assert.equal(done.data.beta, true);
  assert.ok(done.data.threadId);
  assert.equal(done.data.conversationId, done.data.threadId);
  assert.ok(Array.isArray(done.data.chips));
  assert.equal(streamed.events.at(-1).event, "done");
});

test("assistant stream looks up Stayblz race data and still returns the JSON chat fallback", async () => {
  const streamed = await streamCall("/api/ai/assistant/chat/stream", {
    body: { message: "when does Kiss n rose run?", pathname: "/dashboard" },
  });
  assert.equal(streamed.status, 200, streamed.text);
  assert.ok(streamed.events.some((row) => row.event === "status" && row.data.phase === "searching" && row.data.kind === "race"));
  const done = streamed.events.find((row) => row.event === "done");
  assert.ok(done, streamed.text);
  assert.match(done.data.reply, /Kiss N Rose/i);
  assert.equal(done.data.route, "/dashboard");

  const json = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Walk me through this page", route: "/dashboard" },
  });
  assert.equal(json.status, 200, JSON.stringify(json.data));
  assert.match(json.data.reply, /Dashboard/);
  assert.equal(json.data.beta, true);
  assert.ok(json.data.threadId);
});

test("assistant stream emits model reply deltas and keeps multi-turn memory", async () => {
  await withAssistantStreamModel(async (seen) => {
    const first = await streamCall("/api/ai/assistant/chat/stream", {
      body: { message: "When is foaling season", route: "/dashboard" },
    });
    assert.equal(first.status, 200, first.text);
    const firstDeltas = first.events.filter((row) => row.event === "delta");
    assert.ok(firstDeltas.length >= 2, first.text);
    const firstDone = first.events.find((row) => row.event === "done");
    assert.match(firstDone.data.reply, /Foaling season/i);
    assert.equal(seen[0].stream, true);

    const second = await streamCall("/api/ai/assistant/chat/stream", {
      body: { message: "How many in April every year", route: "/dashboard" },
    });
    assert.equal(second.status, 200, second.text);
    const secondDone = second.events.find((row) => row.event === "done");
    assert.match(secondDone.data.reply, /April/i);
    assert.doesNotMatch(secondDone.data.reply, /nomination/i);
    assert.equal(seen.length, 2);
    const prior = priorTurns(seen[1]);
    assert.ok(prior.some((row) => row.role === "user" && /When is foaling season/i.test(row.content)));
    assert.ok(prior.some((row) => row.role === "assistant" && /Foaling season/i.test(row.content)));
  });
});

test("assistant stream reports a missing message and JSON chat stays unchanged", async () => {
  const streamed = await streamCall("/api/ai/assistant/chat/stream", {
    body: { message: "   ", route: "/dashboard" },
  });
  assert.equal(streamed.status, 200, streamed.text);
  const error = streamed.events.find((row) => row.event === "error");
  assert.ok(error, streamed.text);
  assert.equal(error.data.code, "message_required");
  assert.match(error.data.error, /Type or say/i);
  assert.equal(streamed.events.some((row) => row.event === "done"), false);

  const json = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "   ", route: "/dashboard" },
  });
  assert.equal(json.status, 400);
  assert.equal(json.data.code, "message_required");
});

test("assistant stream abort does not leak the model request or break the next chat", async () => {
  const leaked = [];
  const onReject = (reason) => leaked.push(reason);
  process.on("unhandledRejection", onReject);
  try {
    await withAssistantStreamModel(async () => {
      const abort = new AbortController();
      const pending = streamCall("/api/ai/assistant/chat/stream", {
        body: { message: "When is foaling season", route: "/dashboard" },
        signal: abort.signal,
      });
      setTimeout(() => abort.abort(), 40);
      await assert.rejects(pending, (error) => error && (error.name === "AbortError" || /aborted/i.test(String(error.message ?? error))));
      await new Promise((resolve) => setTimeout(resolve, 80));
    }, { delayMs: 400 });

    const next = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "Walk me through this page", route: "/dashboard" },
    });
    assert.equal(next.status, 200, JSON.stringify(next.data));
    assert.match(next.data.reply, /Dashboard/);
    assert.equal(leaked.length, 0, String(leaked[0] ?? ""));
  } finally {
    process.off("unhandledRejection", onReject);
  }
});

test("missing assistant tables still keep multi-turn foaling history in memory", async () => {
  await db.exec(`
    drop table if exists global_assistant_feedback;
    drop table if exists global_assistant_messages;
    drop table if exists global_assistant_reminders;
    drop table if exists global_assistant_knowledge;
    drop table if exists global_assistant_threads;
  `);

  await withAssistantModel(async (seen) => {
    const first = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "When is foaling season", pathname: "/dashboard" },
    });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.threadId, null);
    assert.equal(first.data.migrationPending, true);
    assert.match(first.data.reply, /Foaling season/i);

    const second = await call("/api/ai/assistant/chat", {
      method: "POST",
      body: { message: "How many in April every year", pathname: "/dashboard" },
    });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.match(second.data.reply, /foals arrive in April/i);
    assert.doesNotMatch(second.data.reply, /nomination/i);
    assert.equal(seen.length, 2);
    const prior = priorTurns(seen[1]);
    assert.ok(prior.some((row) => row.role === "user" && row.content === "When is foaling season"));
    assert.ok(prior.some((row) => row.role === "assistant" && /Foaling season/i.test(row.content)));
  });
});

test("missing assistant tables degrade without 500s", async () => {
  await db.exec(`
    drop table if exists global_assistant_feedback;
    drop table if exists global_assistant_messages;
    drop table if exists global_assistant_reminders;
    drop table if exists global_assistant_knowledge;
    drop table if exists global_assistant_threads;
  `);

  const chat = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Walk me through this page", route: "/dashboard" },
  });
  assert.equal(chat.status, 200, JSON.stringify(chat.data));
  assert.match(chat.data.reply, /Dashboard/);
  assert.equal(chat.data.migrationPending, true);

  const pendingReminder = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "remind me Friday to send a stakes nomination payment", route: "/nominations" },
  });
  assert.equal(pendingReminder.status, 200, JSON.stringify(pendingReminder.data));
  assert.equal(pendingReminder.data.pendingAction.kind, "create_reminder");
  assert.doesNotMatch(pendingReminder.data.reply, /assistant tables/i);
  const pendingConfirm = await call("/api/ai/assistant/confirm", { method: "POST", body: { id: pendingReminder.data.pendingAction.id } });
  assert.equal(pendingConfirm.status, 503, JSON.stringify(pendingConfirm.data));

  const pendingRace = await call("/api/ai/assistant/chat", {
    method: "POST",
    body: { message: "Remind me when Kiss n rose runs", route: "/dashboard" },
  });
  assert.equal(pendingRace.status, 200, JSON.stringify(pendingRace.data));
  assert.doesNotMatch(pendingRace.data.reply, /assistant tables/i);
  assert.doesNotMatch(pendingRace.data.reply, /9:00 AM/);
  assert.match(pendingRace.data.reply, /Kiss N Rose/i);

  const billing = await call("/api/ai/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Who owes me money?", route: "/workspace/billing" },
  });
  assert.equal(billing.status, 200, JSON.stringify(billing.data));
  assert.equal(billing.data.speaker, "Anna");

  const listed = await call("/api/ai/assistant/reminders");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.reminders, []);
  assert.equal(listed.data.migrationPending, true);

  const proactive = await call("/api/ai/assistant/proactive");
  assert.equal(proactive.status, 200);
  assert.deepEqual(proactive.data.reminders, []);
  assert.equal(proactive.data.migrationPending, true);

  const feedback = await call("/api/ai/assistant/feedback", {
    method: "POST",
    body: { rating: "up", question: "Hello", reply: "Hi" },
  });
  assert.equal(feedback.status, 200);
  assert.equal(feedback.data.migrationPending, true);

  const learned = await learn.runGlobalAssistantLearning();
  assert.equal(learned.skipped, true);
});

test("breeding stream Q&A uses the Markdown model prompt and emits no unsolicited nav links", async () => {
  await withAssistantStreamModel(async (seen) => {
    const streamed = await streamCall("/api/ai/assistant/chat/stream", {
      body: { message: "When should I start breeding the mares this year", route: "/dashboard" },
    });
    assert.equal(streamed.status, 200, streamed.text);
    const done = streamed.events.find((row) => row.event === "done");
    assert.ok(done, streamed.text);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].max_tokens, 4096);
    assert.equal(seen[0].stream, true);
    assert.match(seen[0].messages[0].content, /## and ### headings/);
    assert.match(seen[0].messages[0].content, /structured Markdown/);
    assert.doesNotMatch(seen[0].messages[0].content, /spoken aloud/);
    assert.equal(done.data.navigateTo, null);
    assert.deepEqual(done.data.chips, []);
    assert.equal(knowledge.expertAssistantAnswer("When should I start breeding the mares this year", "/dashboard"), null);
  });
});
