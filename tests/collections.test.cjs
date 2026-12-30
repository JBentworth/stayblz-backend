const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.FEATURE_AI_COLLECTIONS;

const math = require("../dist/lib/collectionsMath");
const ai = require("../dist/lib/collectionsAi");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const mail = require("../dist/lib/transactionalEmail");
const store = require("../dist/lib/collectionsStore");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const clientA = "c3333333-3333-4333-8333-333333333333";
const clientB = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, token, other, stableA, stableB;

const invoice = (over = {}) => ({
  id: "i1",
  stableId: "stable-a",
  number: "BR-1",
  clientId: "ada",
  clientName: "Ada",
  status: "open",
  totalCents: 10000,
  paidCents: 0,
  dueOn: "2026-12-01",
  source: null,
  held: false,
  payPath: "/pay/abc",
  ...over,
});

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", ben, "ben@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='ben@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  stableB = (await db.query("insert into member_stables(name, owner_id) values ('Barn B', $1) returning id", [ben])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ben Bishop', 'owner'), ($3, $2, 'Ben Bishop', 'member')", [stableB, ben, stableA]);
  await db.query("insert into billing_clients(id, stable_id, name, email) values ($1, $2, 'Ada', 'ada@example.test'), ($3, $4, 'Bea', 'bea@example.test')", [clientA, stableA, clientB, stableB]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-1', $2, 50000, 0, '2026-11-01', '{"name":"Ada","email":"ada@example.test"}'),
            ('stable', $3, 'stable', 'open', 'B-1', $4, 900000, 0, '2026-10-01', '{"name":"Bea","email":"bea@example.test"}')`,
    [stableA, clientA, stableB, clientB],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  mail.useTransactionalEmailFetch(null);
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
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("aging buckets and the chase order use amount, days late, and payment history", () => {
  const today = "2026-12-17";
  const rows = [
    invoice({ id: "cur", dueOn: "2026-12-20", totalCents: 1000, clientId: "ada" }),
    invoice({ id: "m1", dueOn: "2026-12-10", totalCents: 20000, clientId: "bea", clientName: "Bea" }),
    invoice({ id: "m2", dueOn: "2026-11-01", totalCents: 3000, clientId: "cy", clientName: "Cy" }),
    invoice({ id: "m3", dueOn: "2026-10-01", totalCents: 4000, clientId: "dee", clientName: "Dee" }),
    invoice({ id: "old", dueOn: "2026-08-01", totalCents: 5000, clientId: "eda", clientName: "Eda" }),
    invoice({ id: "paid", status: "paid", paidCents: 8000, totalCents: 8000, clientId: "ada" }),
  ];
  const totals = math.aging(rows, today);
  assert.equal(totals.buckets.current, 1000);
  assert.equal(totals.buckets.d1_30, 20000);
  assert.equal(totals.buckets.d31_60, 3000);
  assert.equal(totals.buckets.d61_90, 4000);
  assert.equal(totals.buckets.d90, 5000);
  assert.equal(totals.outstanding, 33000);
  const ranked = math.rankClients(rows, today, [
    { clientId: "bea", latePaid: 4, onTimePaid: 0 },
    { clientId: "eda", latePaid: 0, onTimePaid: 3 },
  ]);
  assert.equal(ranked[0].clientId, "bea");
  assert.ok(ranked.find((row) => row.clientId === "bea").score > ranked.find((row) => row.clientId === "cy").score);
  assert.equal(ranked.find((row) => row.clientId === "eda").risk, "at_risk");
  assert.equal(ranked.find((row) => row.clientId === "ada").risk, "on_time");
  assert.match(ranked.find((row) => row.clientId === "bea").reason, /past due|arrived late/);
});

test("autopilot stops for a paid invoice, a recorded payment, and an imported or held invoice", () => {
  const settings = { ...math.DEFAULT_SETTINGS, enabled: true };
  const payments = [{ invoiceId: "partial", amountCents: 500, status: "succeeded" }];
  assert.equal(math.autopilotStop(invoice({ status: "paid", paidCents: 10000 }), [], settings), "paid");
  assert.equal(math.autopilotStop(invoice({ id: "partial", paidCents: 500 }), payments, settings), "payment_recorded");
  assert.equal(math.autopilotStop(invoice({ source: "imported" }), [], settings), "imported");
  assert.equal(math.autopilotStop(invoice({ held: true }), [], settings), "held");
  assert.equal(math.autopilotStop(invoice({ source: "imported" }), [], { ...settings, includeImported: true }), null);
  assert.equal(math.autopilotStop(invoice({ held: true }), [], { ...settings, includeHeld: true }), null);
  assert.equal(math.autopilotStop(invoice(), [], { ...settings, enabled: false }), "autopilot_off");
  const dueToday = invoice({ dueOn: "2026-12-17" });
  assert.equal(math.shouldAutopilotSend(dueToday, [], settings, "2026-12-17", 10).send, true);
  assert.equal(math.shouldAutopilotSend(dueToday, [], settings, "2026-12-17", 21).reason, "quiet_hours");
  assert.equal(math.shouldAutopilotSend(dueToday, [], settings, "2026-12-18", 10).reason, "not_on_cadence");
});

test("a rewrite that invents a fee is dropped, and another stable's invoices are left out", () => {
  const draft = "Ada, a balance of $50.00 is open on BR-1.";
  assert.equal(math.draftFromFacts({
    tone: "friendly",
    clientName: "Ada",
    invoices: [{ number: "BR-1", dueOn: "2026-12-01", balanceCents: 5000, payPath: "/pay/abc" }],
  }).body.includes("$50.00"), true);
  assert.equal(ai.acceptRewrite(draft, "Please pay $50.00 plus a $25.00 late fee.", ["$50.00"]), draft);
  assert.equal(ai.acceptRewrite(draft, "Please pay the $50.00 on BR-1.", ["$50.00"]), "Please pay the $50.00 on BR-1.");
  const scoped = math.scopedToStable("stable-a", [invoice(), invoice({ id: "other", stableId: "stable-b", totalCents: 99999 })]);
  assert.deepEqual(scoped.map((row) => row.id), ["i1"]);
});

test("collections stays hidden until the flag is exactly on, and a manager only sees their barn", async () => {
  assert.equal((await call("/api/workspace/billing/collections", { stable: stableA })).status, 404);
  process.env.FEATURE_AI_COLLECTIONS = "ON";
  assert.equal((await call("/api/workspace/billing/collections", { stable: stableA })).status, 404);
  process.env.FEATURE_AI_COLLECTIONS = "on";
  const flags = await fetch(origin + "/api/features");
  assert.equal((await flags.json()).aiCollections, true);
  const mine = await call("/api/workspace/billing/collections", { stable: stableA });
  assert.equal(mine.status, 200, JSON.stringify(mine.data));
  assert.equal(mine.data.summary.outstandingCents, 50000);
  assert.equal(mine.data.chase.some((row) => row.clientName === "Bea"), false);
  assert.match(mine.data.summary.sentence, /You're owed \$500\.00 across 1 client/);
  const member = await call("/api/workspace/billing/collections", { stable: stableA, who: other });
  assert.equal(member.status, 403);
  const otherBarn = await call("/api/workspace/billing/collections", { stable: stableB });
  assert.equal(otherBarn.status, 403);
  const draft = await call("/api/workspace/billing/collections/draft", { method: "POST", stable: stableA, body: { clientId: clientA, tone: "firm" } });
  assert.equal(draft.status, 200, JSON.stringify(draft.data));
  assert.match(draft.data.body, /\$500\.00/);
  assert.equal(draft.data.body.includes("@"), false);
  const unconfirmed = await call("/api/workspace/billing/collections/send", { method: "POST", stable: stableA, body: { clientId: clientA, body: draft.data.body } });
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.data.code, "confirm_required");
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Stayblz <no-reply@stayblz-app.com>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  const mailed = [];
  mail.useTransactionalEmailFetch(async (url, init) => {
    mailed.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return { ok: true, status: 200, json: async () => ({ id: "email_1" }) };
  });
  const sent = await call("/api/workspace/billing/collections/send", { method: "POST", stable: stableA, body: { clientId: clientA, body: draft.data.body, confirm: true } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.sent, true);
  assert.equal(sent.data.delivered, true);
  assert.equal(mailed.length, 1);
  assert.deepEqual(mailed[0].body.to, ["ada@example.test"]);
  const again = await call("/api/workspace/billing/collections/send", { method: "POST", stable: stableA, body: { clientId: clientA, body: draft.data.body, confirm: true } });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "already_sent");
  assert.equal(mailed.length, 1);
  mail.useTransactionalEmailFetch(null);
  delete process.env.EMAIL_PROVIDER;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.TRANSACTIONAL_EMAIL_LIVE;
  await db.query("insert into billing_clients(id, stable_id, name, email) values ($1, $2, 'Cara', 'cara@example.test')", ["e5555555-5555-4555-8555-555555555555", stableA]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-2', $2, 12000, 0, '2026-11-15', '{"name":"Cara","email":"cara@example.test"}')`,
    [stableA, "e5555555-5555-4555-8555-555555555555"],
  );
  const undelivered = await call("/api/workspace/billing/collections/send", {
    method: "POST",
    stable: stableA,
    body: { clientId: "e5555555-5555-4555-8555-555555555555", body: "Please pay A-2.", confirm: true },
  });
  assert.equal(undelivered.status, 503, JSON.stringify(undelivered.data));
  assert.equal(undelivered.data.code, "email_unavailable");
  assert.notEqual(undelivered.data.sent, true);
  const fakeSent = await db.query("select count(*)::int as n from billing_collection_events where stable_id=$1 and client_id=$2 and kind='sent'", [stableA, "e5555555-5555-4555-8555-555555555555"]);
  assert.equal(fakeSent.rows[0].n, 0);
  const settings = await call("/api/workspace/billing/collections/settings", {
    method: "PUT",
    stable: stableA,
    body: { enabled: false, includeImported: false, includeHeld: false, cadenceDays: [-3, 0, 7, 14, 30] },
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  assert.equal(settings.data.settings.enabled, false);
  assert.equal(settings.data.settings.emailOptIn, false);
  const refused = await call("/api/workspace/billing/collections/settings", {
    method: "PUT",
    stable: stableA,
    body: { enabled: false, includeImported: false, includeHeld: false, cadenceDays: [-3, 0, 7, 14, 30], emailOptIn: true },
  });
  assert.equal(refused.status, 400, JSON.stringify(refused.data));
  assert.equal(refused.data.code, "email_opt_in_required");
  const opted = await call("/api/workspace/billing/collections/settings", {
    method: "PUT",
    stable: stableA,
    body: { enabled: false, includeImported: false, includeHeld: false, cadenceDays: [-3, 0, 7, 14, 30], emailOptIn: true, emailConfirm: true },
  });
  assert.equal(opted.status, 200, JSON.stringify(opted.data));
  assert.equal(opted.data.settings.emailOptIn, true);
  assert.equal(typeof opted.data.settings.emailOptInAt, "string");
  const promised = await call("/api/workspace/billing/collections/promise", {
    method: "POST",
    stable: stableA,
    body: { clientId: clientA, on: "2026-12-20", amountCents: 25000, note: "Half on Friday" },
  });
  assert.equal(promised.status, 201);
  process.env.FEATURE_AI_COLLECTIONS = "";
});

test("autopilot emails the invoice pay link once, and a failed history write does not resend", async () => {
  const invoiceId = "f6666666-6666-4666-8666-666666666666";
  const today = math.denverToday(new Date("2026-12-30T18:00:00.000Z"));
  await db.query(
    `insert into billing_invoices (id, issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ($1, 'stable', $2, 'stable', 'open', 'A-3', $3, 18000, 0, $4, '{"name":"Ada","email":"ada@example.test"}')`,
    [invoiceId, stableA, clientA, today],
  );
  await db.query(
    `insert into billing_collection_settings (stable_id, autopilot, email_opt_in, email_opt_in_by, email_opt_in_at)
     values ($1, true, true, $2, now())
     on conflict (stable_id) do update set autopilot = true, email_opt_in = true, email_opt_in_by = $2, email_opt_in_at = now()`,
    [stableA, ann],
  );
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Stayblz <no-reply@stayblz-app.com>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  const mailed = [];
  mail.useTransactionalEmailFetch(async (url, init) => {
    mailed.push(JSON.parse(String(init.body)));
    return { ok: true, status: 200, json: async () => ({ id: "email_auto" }) };
  });
  const now = new Date("2026-12-30T18:00:00.000Z");
  const first = await store.runAutopilot(stableA, now, ann);
  assert.equal(first.sent.includes(invoiceId), true, JSON.stringify(first));
  assert.equal(mailed.length, 1);
  assert.deepEqual(mailed[0].to, ["ada@example.test"]);
  assert.match(mailed[0].text, /Hi Ada,/);
  assert.equal((mailed[0].text.match(/Hi Ada,/g) || []).length, 1);
  assert.match(mailed[0].html, /Pay this invoice/);
  assert.match(mailed[0].text, /https?:\/\/[^/\s]+\/pay\/[A-Za-z0-9_-]+/);
  assert.equal(/Pay: \/pay\//.test(mailed[0].text), false);
  assert.equal(mailed[0].html.includes("Open Stayblz"), false);
  const token = (await db.query("select pay_token from billing_invoices where id=$1", [invoiceId])).rows[0].pay_token;
  assert.equal(typeof token, "string");
  assert.match(mailed[0].html, new RegExp("/pay/" + token));

  const again = await store.runAutopilot(stableA, now, ann);
  assert.equal(again.sent.includes(invoiceId), false);
  assert.equal(mailed.length, 1);

  await db.query("delete from billing_collection_events where invoice_id=$1", [invoiceId]);
  await db.query("delete from billing_collection_autopilot_claims where invoice_id=$1", [invoiceId]);
  await db.query("create or replace function fail_collection_event() returns trigger language plpgsql as $$ begin raise exception 'history failed'; end; $$");
  await db.query("create trigger fail_collection_event before insert on billing_collection_events for each row execute function fail_collection_event()");
  const lostHistory = await store.runAutopilot(stableA, now, ann);
  await db.query("drop trigger fail_collection_event on billing_collection_events");
  assert.equal(lostHistory.sent.includes(invoiceId), true, JSON.stringify(lostHistory));
  assert.equal(mailed.length, 2);
  const retry = await store.runAutopilot(stableA, now, ann);
  assert.equal(retry.sent.includes(invoiceId), false);
  assert.equal(retry.skipped.some((row) => row.invoiceId === invoiceId && row.reason === "already_sent"), true);
  assert.equal(mailed.length, 2);

  await db.query("delete from billing_collection_autopilot_claims where invoice_id=$1", [invoiceId]);
  await db.query("alter table billing_collection_events rename to billing_collection_events_hold");
  const lookupFailed = await store.runAutopilot(stableA, now, ann);
  await db.query("alter table billing_collection_events_hold rename to billing_collection_events");
  assert.equal(lookupFailed.sent.includes(invoiceId), false);
  assert.equal(lookupFailed.skipped.some((row) => row.invoiceId === invoiceId && row.reason === "lookup_failed"), true);
  assert.equal(mailed.length, 2);

  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  mail.useTransactionalEmailFetch(async (url, init) => {
    mailed.push(JSON.parse(String(init.body)));
    await held;
    return { ok: true, status: 200, json: async () => ({ id: "email_race" }) };
  });
  await db.query("delete from billing_collection_events where invoice_id=$1", [invoiceId]);
  const racing = Promise.all([store.runAutopilot(stableA, now, ann), store.runAutopilot(stableA, now, ann)]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  const raced = await racing;
  const sentCount = raced.filter((row) => row.sent.includes(invoiceId)).length;
  assert.equal(sentCount, 1);
  assert.equal(mailed.length, 3);

  mail.useTransactionalEmailFetch(null);
  delete process.env.EMAIL_PROVIDER;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.TRANSACTIONAL_EMAIL_LIVE;
});

test("autopilot emails when the barn has no texting number", async () => {
  const invoiceId = "a7777777-7777-4777-8777-777777777777";
  const today = math.denverToday(new Date("2026-12-30T18:00:00.000Z"));
  await db.query("update billing_clients set phone='8015550100' where id=$1", [clientA]);
  await db.query("delete from stable_sms_numbers where stable_id=$1", [stableA]);
  await db.query(
    `insert into billing_invoices (id, issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ($1, 'stable', $2, 'stable', 'open', 'A-4', $3, 9000, 0, $4, '{"name":"Ada","email":"ada@example.test"}')`,
    [invoiceId, stableA, clientA, today],
  );
  await db.query(
    `insert into billing_collection_settings (stable_id, autopilot, email_opt_in, email_opt_in_by, email_opt_in_at)
     values ($1, true, true, $2, now())
     on conflict (stable_id) do update set autopilot = true, email_opt_in = true, email_opt_in_by = $2, email_opt_in_at = now()`,
    [stableA, ann],
  );
  process.env.FEATURE_SMS = "on";
  process.env.TELNYX_API_KEY = "telnyx_test_not_a_real_key";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile_test";
  process.env.TELNYX_PUBLIC_KEY = "public_test";
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Stayblz <no-reply@stayblz-app.com>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  const mailed = [];
  mail.useTransactionalEmailFetch(async (url, init) => {
    mailed.push(JSON.parse(String(init.body)));
    return { ok: true, status: 200, json: async () => ({ id: "email_no_number" }) };
  });
  const result = await store.runAutopilot(stableA, new Date("2026-12-30T18:00:00.000Z"), ann);
  assert.equal(result.skipped.some((row) => row.invoiceId === invoiceId && row.reason === "SMS_NUMBER_REQUIRED"), false, JSON.stringify(result));
  assert.equal(result.sent.includes(invoiceId), true, JSON.stringify(result));
  assert.equal(mailed.length, 1);
  assert.deepEqual(mailed[0].to, ["ada@example.test"]);
  assert.match(mailed[0].html, /Pay this invoice/);
  const texts = await db.query("select count(*)::int as n from sms_messages where stable_id=$1 and client_id=$2", [stableA, clientA]);
  assert.equal(texts.rows[0].n, 0);
  mail.useTransactionalEmailFetch(null);
  delete process.env.FEATURE_SMS;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_MESSAGING_PROFILE_ID;
  delete process.env.TELNYX_PUBLIC_KEY;
  delete process.env.EMAIL_PROVIDER;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.TRANSACTIONAL_EMAIL_LIVE;
});
