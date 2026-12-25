const { test, before, after } = require("node:test");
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
  assert.ok(created.data.reminder);
  assert.match(created.data.reminder.title, /stakes nomination payment/i);
  assert.equal(created.data.reminder.entityType, "nomination");

  const listed = await call("/api/ai/assistant/reminders");
  assert.equal(listed.status, 200);
  assert.equal(listed.data.migrationPending, false);
  assert.ok(listed.data.reminders.some((row) => row.id === created.data.reminder.id));

  const otherList = await call("/api/ai/assistant/reminders", { who: other });
  assert.equal(otherList.data.reminders.some((row) => row.id === created.data.reminder.id), false);

  const stolen = await call("/api/ai/assistant/reminders/" + created.data.reminder.id, {
    method: "PATCH",
    who: other,
    body: { status: "completed" },
  });
  assert.equal(stolen.status, 404);

  const snoozed = await call("/api/ai/assistant/reminders/" + created.data.reminder.id, {
    method: "PATCH",
    body: { status: "snoozed", snoozeUntil: "2026-12-28T16:00:00.000Z" },
  });
  assert.equal(snoozed.status, 200, JSON.stringify(snoozed.data));
  assert.equal(snoozed.data.reminder.status, "snoozed");

  const done = await call("/api/ai/assistant/reminders/" + created.data.reminder.id, {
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
