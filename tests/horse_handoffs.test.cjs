// Multi-horse handoff V1: send several horses, claim preview, accept, care view, return, strategy, reminders.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const handoffs = require("../dist/lib/horseHandoffs");

const owner = "81111111-1111-4111-8111-111111111111";
const trainer = "82222222-2222-4222-8222-222222222222";
const other = "83333333-3333-4333-8333-333333333333";
const tokens = {};
let database, db, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [trainer, "Rigo"], [other, "Otto"]]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("insert into public.accounts(id,email,first_name,last_name) values($1,$2,$3,'Test') on conflict (id) do update set first_name = excluded.first_name", [id, email, name]);
    tokens[id] = auth.createSession({ id, username: email, displayName: name + " Test", role: "member", email });
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json } = {}) {
  const headers = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, { method: method ?? (json !== undefined ? "POST" : "GET"), headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function horse(as, name) {
  const r = await call("/api/community/horses", { as, json: { name, breed: "Thoroughbred" } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.horse?.id ?? r.data.id;
}

test("owner sends two horses to a trainer; recipient previews, accepts, sees care, returns", async () => {
  const xs = await horse(owner, "XS NME");
  const fedra = await horse(owner, "Fedra");
  const created = await call("/api/horse-handoffs", { as: owner, json: { horseIds: [xs, fedra], recipientRole: "trainer", recipientName: "Rigo Guillen", phone: "602-555-0142", email: "rigo@example.test", note: "Both ready to breeze." } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const h = created.data.handoff;
  assert.equal(h.horses.length, 2);
  assert.equal(h.display.key, "sent");
  assert.match(h.shareUrl, /\/handoff\/[0-9a-f]{64}$/);
  assert.equal(h.delivery.sms, "off");
  assert.equal(h.delivery.email, "off");
  const token = h.shareUrl.split("/").pop();

  const preview = await call("/api/public/handoffs/" + token);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.horses.length, 2);
  assert.equal(preview.data.recipientRoleLabel, "Trainer");
  assert.equal(preview.data.senderName, "Olive");
  assert.equal(preview.data.recipientPhone, undefined);

  const listed = await call("/api/horse-handoffs", { as: owner });
  assert.equal(listed.data.handoffs[0].display.label, "Pending acceptance");

  const anon = await call("/api/public/handoffs/" + token + "/accept", { json: {} });
  assert.equal(anon.status, 401);
  const own = await call("/api/public/handoffs/" + token + "/accept", { as: owner, json: {} });
  assert.equal(own.status, 409);

  const accepted = await call("/api/public/handoffs/" + token + "/accept", { as: trainer, json: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.landing, "/horses-in-my-care");
  const again = await call("/api/public/handoffs/" + token + "/accept", { as: trainer, json: {} });
  assert.equal(again.data.alreadyAccepted, true);
  const stolen = await call("/api/public/handoffs/" + token + "/accept", { as: other, json: {} });
  assert.equal(stolen.status, 409);

  const after = await call("/api/horse-handoffs", { as: owner });
  assert.equal(after.data.handoffs[0].display.label, "In training");
  const lead = await db.query("select barn_office_lead_at from public.horse_handoffs where id = $1", [h.id]);
  assert.ok(lead.rows[0].barn_office_lead_at);
  const role = await db.query("select racing_role from public.accounts where id = $1", [trainer]);
  assert.equal(role.rows[0].racing_role, "trainer");

  const care = await call("/api/horse-handoffs/care", { as: trainer });
  assert.equal(care.status, 200, JSON.stringify(care.data));
  assert.equal(care.data.handoffs[0].horses.length, 2);
  const detail = await call("/api/horse-handoffs/" + h.id + "/horses/" + xs, { as: trainer });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.horse.name, "XS NME");
  assert.ok(Array.isArray(detail.data.vetRecords) && Array.isArray(detail.data.raceHistory));
  const stranger = await call("/api/horse-handoffs/" + h.id + "/horses/" + xs, { as: other });
  assert.equal(stranger.status, 404);

  const ret = await call("/api/horse-handoffs/" + h.id + "/horses/" + xs + "/return", { as: trainer, json: {} });
  assert.equal(ret.status, 200, JSON.stringify(ret.data));
  const gone = await call("/api/horse-handoffs/" + h.id + "/horses/" + xs, { as: trainer });
  assert.equal(gone.status, 410);
  const strat = await call("/api/horse-handoffs/" + h.id + "/horses/" + xs + "/strategy", { as: owner, method: "PATCH", json: { strategy: "Rest 30 days, then stakes prep", status: "resting" } });
  assert.equal(strat.status, 200, JSON.stringify(strat.data));
  assert.equal(strat.data.handoff.horses.find((x) => x.id === xs).returnStrategy, "Rest 30 days, then stakes prep");
  const ret2 = await call("/api/horse-handoffs/" + h.id + "/horses/" + fedra + "/return", { as: trainer, json: {} });
  assert.equal(ret2.status, 200);
  const done = await call("/api/horse-handoffs", { as: owner });
  assert.equal(done.data.handoffs[0].display.label, "Returned");
});

test("owner can cancel a pending handoff; validation rejects bad input and others' horses", async () => {
  const mine = await horse(owner, "Cancel Me");
  const theirs = await horse(other, "Not Mine");
  const bad = await call("/api/horse-handoffs", { as: owner, json: { horseIds: [mine], recipientRole: "trainer", recipientName: "X" } });
  assert.equal(bad.status, 400);
  const notMine = await call("/api/horse-handoffs", { as: owner, json: { horseIds: [theirs], recipientRole: "breeding_farm", recipientName: "Farm", email: "farm@example.test" } });
  assert.equal(notMine.status, 403);
  const created = await call("/api/horse-handoffs", { as: owner, json: { horseIds: [mine], recipientRole: "breeding_farm", recipientName: "Farm", email: "farm@example.test" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const canceled = await call("/api/horse-handoffs/" + created.data.handoff.id + "/cancel", { as: owner, json: {} });
  assert.equal(canceled.status, 200, JSON.stringify(canceled.data));
  assert.equal(canceled.data.handoff.display.label, "Canceled");
  const token = created.data.handoff.shareUrl.split("/").pop();
  const preview = await call("/api/public/handoffs/" + token);
  assert.equal(preview.data.valid, false);
  const accept = await call("/api/public/handoffs/" + token + "/accept", { as: trainer, json: {} });
  assert.equal(accept.status, 410);
});

test("reminder cadence is 24h, 72h, 7d and stops after 3 or when not pending", () => {
  const sent = new Date("2026-12-01T00:00:00Z").getTime();
  const row = (count, status = "sent") => ({ status, sent_at: new Date(sent).toISOString(), reminder_count: count });
  const h = 3600_000;
  assert.equal(handoffs.reminderDue(row(0), sent + 23 * h), false);
  assert.equal(handoffs.reminderDue(row(0), sent + 24 * h), true);
  assert.equal(handoffs.reminderDue(row(1), sent + 71 * h), false);
  assert.equal(handoffs.reminderDue(row(1), sent + 72 * h), true);
  assert.equal(handoffs.reminderDue(row(2), sent + 7 * 24 * h), true);
  assert.equal(handoffs.reminderDue(row(3), sent + 30 * 24 * h), false);
  assert.equal(handoffs.reminderDue(row(0, "accepted"), sent + 48 * h), false);
  assert.equal(handoffs.reminderDue(row(0, "canceled"), sent + 48 * h), false);
});


test("a repeated send of the same horses to the same recipient returns the first handoff instead of a duplicate", async () => {
  const a = await horse(owner, "Dup A");
  const b = await horse(owner, "Dup B");
  const body = { horseIds: [b, a], recipientRole: "trainer", recipientName: "Jesus Canales", phone: "(435) 406-4408" };
  const first = await call("/api/horse-handoffs", { as: owner, json: body });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.deduplicated, false);
  // Same send again (retry after a lost answer), horse order and name case differ.
  const again = await call("/api/horse-handoffs", { as: owner, json: { ...body, horseIds: [a, b], recipientName: "jesus canales" } });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.deduplicated, true);
  assert.equal(again.data.handoff.id, first.data.handoff.id);
  // Two taps at the same moment: one row only.
  const [x, y] = await Promise.all([
    call("/api/horse-handoffs", { as: owner, json: { ...body, note: "tap" } }),
    call("/api/horse-handoffs", { as: owner, json: { ...body, note: "tap" } }),
  ]);
  assert.deepEqual([x.status, y.status].sort(), [200, 200]);
  const rows = await db.query("select id from public.horse_handoffs where sender_id = $1 and recipient_name ilike 'jesus canales'", [owner]);
  assert.equal(rows.rows.length, 1);
  // A different horse set is a new handoff.
  const other = await call("/api/horse-handoffs", { as: owner, json: { ...body, horseIds: [a] } });
  assert.equal(other.status, 201, JSON.stringify(other.data));
  // After cancel, the same send is allowed again.
  await call("/api/horse-handoffs/" + first.data.handoff.id + "/cancel", { as: owner, json: {} });
  const fresh = await call("/api/horse-handoffs", { as: owner, json: body });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
  assert.notEqual(fresh.data.handoff.id, first.data.handoff.id);
});

test("Idempotency-Key returns the same handoff even when the recipient details differ", async () => {
  const a = await horse(owner, "Idem A");
  const headers = { Authorization: "Bearer " + tokens[owner], "Content-Type": "application/json", "Idempotency-Key": "sheet-session-0001" };
  const post = async (json) => {
    const res = await fetch(origin + "/api/horse-handoffs", { method: "POST", headers, body: JSON.stringify(json) });
    return { status: res.status, data: await res.json() };
  };
  const first = await post({ horseIds: [a], recipientRole: "trainer", recipientName: "Key One", phone: "602-555-0101" });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const replay = await post({ horseIds: [a], recipientRole: "trainer", recipientName: "Key Two", phone: "602-555-0102" });
  assert.equal(replay.status, 200, JSON.stringify(replay.data));
  assert.equal(replay.data.deduplicated, true);
  assert.equal(replay.data.handoff.id, first.data.handoff.id);
});

test("a hanging text provider does not hold the send open or fail it after the row is created", async () => {
  const alertSms = require("../dist/lib/alertSms");
  const saved = { SMS_PROVIDER: process.env.SMS_PROVIDER, TELNYX_API_KEY: process.env.TELNYX_API_KEY, TELNYX_MESSAGING_PROFILE_ID: process.env.TELNYX_MESSAGING_PROFILE_ID, TELNYX_FROM_NUMBER: process.env.TELNYX_FROM_NUMBER, ALERT_SMS_LIVE: process.env.ALERT_SMS_LIVE };
  process.env.SMS_PROVIDER = "telnyx";
  process.env.TELNYX_API_KEY = "test-only";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "test-profile";
  process.env.TELNYX_FROM_NUMBER = "+16025550100";
  process.env.ALERT_SMS_LIVE = "on";
  alertSms.useAlertSmsFetch(() => new Promise(() => undefined));
  try {
    const a = await horse(owner, "Slow SMS");
    const started = Date.now();
    const created = await call("/api/horse-handoffs", { as: owner, json: { horseIds: [a], recipientRole: "trainer", recipientName: "Slow Trainer", phone: "602-555-0177" } });
    const took = Date.now() - started;
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.ok(took < handoffs.DELIVERY_RESPONSE_WAIT_MS + 3000, "answered in " + took + "ms");
    assert.ok(created.data.handoff.shareUrl);
    const resent = Date.now();
    const again = await call("/api/horse-handoffs/" + created.data.handoff.id + "/resend", { as: owner, json: {} });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.ok(Date.now() - resent < handoffs.DELIVERY_RESPONSE_WAIT_MS + 3000);
  } finally {
    alertSms.useAlertSmsFetch(null);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("a refusing text provider (for example 10DLC pending) still returns the created handoff with delivery failed", async () => {
  const alertSms = require("../dist/lib/alertSms");
  const saved = { SMS_PROVIDER: process.env.SMS_PROVIDER, TELNYX_API_KEY: process.env.TELNYX_API_KEY, TELNYX_MESSAGING_PROFILE_ID: process.env.TELNYX_MESSAGING_PROFILE_ID, TELNYX_FROM_NUMBER: process.env.TELNYX_FROM_NUMBER, ALERT_SMS_LIVE: process.env.ALERT_SMS_LIVE };
  process.env.SMS_PROVIDER = "telnyx";
  process.env.TELNYX_API_KEY = "test-only";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "test-profile";
  process.env.TELNYX_FROM_NUMBER = "+16025550100";
  process.env.ALERT_SMS_LIVE = "on";
  alertSms.useAlertSmsFetch(async () => new Response(JSON.stringify({ errors: [{ code: "40010", title: "MNO_PENDING" }] }), { status: 409, headers: { "Content-Type": "application/json" } }));
  try {
    const a = await horse(owner, "Refused SMS");
    const created = await call("/api/horse-handoffs", { as: owner, json: { horseIds: [a], recipientRole: "trainer", recipientName: "Refused Trainer", phone: "602-555-0188" } });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data.handoff.delivery.sms, "failed");
    assert.match(created.data.handoff.shareUrl, /\/handoff\/[0-9a-f]{64}$/);
  } finally {
    alertSms.useAlertSmsFetch(null);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("routes answer schema_pending when the migration is not applied", async () => {
  await db.exec("drop table public.horse_handoff_horses; drop table public.horse_handoffs;");
  const list = await call("/api/horse-handoffs", { as: owner });
  assert.equal(list.status, 503);
  assert.equal(list.data.code, "schema_pending");
  const care = await call("/api/horse-handoffs/care", { as: trainer });
  assert.equal(care.data.code, "schema_pending");
  const preview = await call("/api/public/handoffs/" + "a".repeat(64));
  assert.equal(preview.status, 503);
  assert.equal(preview.data.code, "schema_pending");
  const job = await handoffs.runHandoffReminders();
  assert.equal(job.pending, true);
  const health = await fetch(origin + "/api/health");
  assert.equal(health.status, 200);
});
