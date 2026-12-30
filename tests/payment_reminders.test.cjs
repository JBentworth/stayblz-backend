// Suggested payment reminders. Off unless FEATURE_AI_PAYMENT_REMINDERS is exactly on.
// Real SQL (PGlite). Mail is mocked. Nothing is sent to a real customer.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.FEATURE_AI_PAYMENT_REMINDERS;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const mail = require("../dist/lib/transactionalEmail");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const clientA = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, token, other, stableA, stableB;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", ben, "ben@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='ben@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  stableB = (await db.query("insert into member_stables(name, owner_id) values ('Barn B', $1) returning id", [ben])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ben Bishop', 'owner')", [stableB, ben]);
  await db.query("insert into billing_clients(id, stable_id, name, email) values ($1, $2, 'Ada', 'ada@example.test')", [clientA, stableA]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-1', $2, 50000, 0, '2026-11-01', '{"name":"Ada","email":"ada@example.test"}')`,
    [stableA, clientA],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  mail.useTransactionalEmailFetch(null);
  delete process.env.FEATURE_AI_PAYMENT_REMINDERS;
  delete process.env.EMAIL_PROVIDER;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.TRANSACTIONAL_EMAIL_LIVE;
  auth.destroySession(token);
  auth.destroySession(other);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, stable, who = token } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: "Bearer " + who,
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("payment reminders stay hidden until the flag is exactly on", async () => {
  assert.equal((await call("/api/workspace/billing/reminders", { stable: stableA })).status, 404);
  process.env.FEATURE_AI_PAYMENT_REMINDERS = "ON";
  assert.equal((await call("/api/workspace/billing/reminders", { stable: stableA })).status, 404);
  process.env.FEATURE_AI_PAYMENT_REMINDERS = "on";
  const flags = await fetch(origin + "/api/features");
  assert.equal((await flags.json()).aiPaymentReminders, true);
});

test("a barn reviews a suggested reminder before anything is sent", async () => {
  process.env.FEATURE_AI_PAYMENT_REMINDERS = "on";
  const hidden = await call("/api/workspace/billing/reminders", { stable: stableA, who: other });
  assert.equal(hidden.status, 403);
  const off = await call("/api/workspace/billing/reminders/generate", { method: "POST", stable: stableA, body: {} });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.equal(off.data.skipped, "disabled");
  assert.equal(off.data.created.length, 0);

  const enabled = await call("/api/workspace/billing/reminders/settings", {
    method: "PUT",
    stable: stableA,
    body: { enabled: true, defaultTone: "firm", cadenceDays: [-3, 0, 7, 14, 30], quietStartHour: 20, quietEndHour: 8 },
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data));
  assert.equal(enabled.data.settings.defaultTone, "firm");
  assert.deepEqual(enabled.data.settings.cadenceDays, [-3, 0, 7, 14, 30]);
  const made = await call("/api/workspace/billing/reminders/generate", { method: "POST", stable: stableA, body: {} });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.equal(made.data.created.length, 1);
  assert.match(made.data.created[0].body, /\$500\.00/);
  assert.match(made.data.created[0].body, /Nov 1, 2026/);
  assert.doesNotMatch(made.data.created[0].body, /2026-11-01/);
  assert.match(made.data.created[0].body, /\/pay\/|Pay:/);
  assert.equal(made.data.created[0].tone, "firm");
  const listed = await call("/api/workspace/billing/reminders", { stable: stableA });
  assert.equal(listed.data.invoices.length, 1);
  assert.match(listed.data.invoices[0].chip, /Overdue/);
  assert.equal(listed.data.drafts.length, 1);
  const draftId = listed.data.drafts[0].id;

  const toned = await call(`/api/workspace/billing/reminders/${draftId}`, {
    method: "PUT",
    stable: stableA,
    body: { tone: "final" },
  });
  assert.equal(toned.status, 200, JSON.stringify(toned.data));
  assert.equal(toned.data.draft.tone, "final");
  assert.match(toned.data.draft.body, /\$500\.00/);
  const edited = await call(`/api/workspace/billing/reminders/${draftId}`, {
    method: "PUT",
    stable: stableA,
    body: { body: "Ada, please pay A-1 for $500.00.", channel: "email" },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));

  const unconfirmed = await call(`/api/workspace/billing/reminders/${draftId}/send`, { method: "POST", stable: stableA, body: {} });
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.data.code, "confirm_required");

  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Stayblz <no-reply@stayblz-app.com>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  const mailed = [];
  mail.useTransactionalEmailFetch(async (url, init) => {
    mailed.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return { ok: true, status: 200, json: async () => ({ id: "email_reminder_1" }) };
  });
  const sent = await call(`/api/workspace/billing/reminders/${draftId}/send`, { method: "POST", stable: stableA, body: { confirm: true } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.delivered, true);
  assert.equal(mailed.length, 1);
  assert.deepEqual(mailed[0].body.to, ["ada@example.test"]);
  const after = await call("/api/workspace/billing/reminders", { stable: stableA });
  assert.equal(after.data.drafts.length, 0);

  const disabled = await call("/api/workspace/billing/reminders/settings", { method: "PUT", stable: stableA, body: { enabled: false } });
  assert.equal(disabled.data.settings.enabled, false);
  mail.useTransactionalEmailFetch(null);
});

test("an automatic rule sends only after the barn turns Send automatically on", async () => {
  process.env.FEATURE_AI_PAYMENT_REMINDERS = "on";
  const clientB = "d4444444-4444-4444-8444-444444444444";
  await db.query("insert into billing_clients(id, stable_id, name, email) values ($1, $2, 'Bea', 'bea@example.test')", [clientB, stableA]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-2', $2, 25000, 0, '2026-11-01', '{"name":"Bea","email":"bea@example.test"}')`,
    [stableA, clientB],
  );
  const rules = [
    { slot: 1, enabled: true, offsetDays: 59, tone: "friendly", sendMode: "review", subject: "[Amount] open", body: "Hi [Client name], [Amount] is due [Due date]. Pay: [Pay link]" },
    { slot: 2, enabled: false, offsetDays: 0, tone: "firm", sendMode: "review", subject: "due", body: "due" },
    { slot: 3, enabled: false, offsetDays: 7, tone: "final", sendMode: "review", subject: "late", body: "late" },
  ];
  const saved = await call("/api/workspace/billing/reminders/settings", {
    method: "PUT",
    stable: stableA,
    body: { enabled: true, rules },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.settings.rules[0].sendMode, "review");
  const { runReminderSweep } = require("../dist/lib/paymentReminders");
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Stayblz <no-reply@stayblz-app.com>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  const mailed = [];
  mail.useTransactionalEmailFetch(async (url, init) => {
    mailed.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return { ok: true, status: 200, json: async () => ({ id: "email_reminder_auto" }) };
  });
  await runReminderSweep(new Date("2026-12-30T18:00:00Z"));
  assert.equal(mailed.length, 0);
  const review = await call("/api/workspace/billing/reminders", { stable: stableA });
  assert.equal(review.data.drafts.some((draft) => draft.clientName === "Bea"), true);
  const bea = review.data.drafts.find((draft) => draft.clientName === "Bea");
  assert.match(bea.body, /Nov 1, 2026/);
  assert.doesNotMatch(bea.body, /2026-11-01/);
  await call(`/api/workspace/billing/reminders/${bea.id}/dismiss`, { method: "POST", stable: stableA, body: {} });
  rules[0].sendMode = "automatic";
  const automatic = await call("/api/workspace/billing/reminders/settings", { method: "PUT", stable: stableA, body: { rules } });
  assert.equal(automatic.data.settings.rules[0].sendMode, "automatic");
  await runReminderSweep(new Date("2026-12-30T18:00:00Z"));
  assert.equal(mailed.length, 1);
  assert.deepEqual(mailed[0].body.to, ["bea@example.test"]);
  mail.useTransactionalEmailFetch(null);
});
