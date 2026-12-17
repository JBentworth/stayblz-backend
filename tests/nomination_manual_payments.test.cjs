const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
delete process.env.FEATURE_NOMINATION_MANUAL_PAYMENTS;

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";
const stranger = "b2222222-2222-4222-8222-222222222222";
const colt = "11111111-1111-4111-8111-111111111111";
const track = "33333333-3333-4333-8333-333333333333";
const race = "44444444-4444-4444-8444-444444444444";
const deadline = "88888888-8888-4888-8888-888888888888";

let database;
let server;
let origin;
let ownerToken;
let strangerToken;

function session(id) {
  return auth.createSession({ id, username: id, displayName: id, role: "member", email: id + "@example.test" });
}

async function call(path, token, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

const payment = {
  deadlineId: deadline,
  amountCents: 25000,
  paidOn: "2026-12-01",
  method: "check",
  reference: "1042",
  note: "Mailed to the association",
};

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [
    owner, "owner@example.test", stranger, "stranger@example.test",
  ]);
  await database.db.query("select public.ensure_account($1)", [owner]);
  await database.db.query("select public.ensure_account($1)", [stranger]);
  await database.db.query(
    "insert into owner_horses (id, owner_id, name, breed, sex, foaled_year) values ($1, $2, 'Fast Colt', 'Quarter Horse', 'colt', 2024)",
    [colt, owner],
  );
  await database.db.query(
    "insert into nomination_tracks (id, name, short_name, city, state, timezone) values ($1, 'Los Alamitos', 'LA', 'Cypress', 'CA', 'America/Los_Angeles')",
    [track],
  );
  await database.db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind)
     values ($1, 'Two Year Old', 2026, $2, 'published', 'quarter_horse', 2, 2, 'official')`,
    [race, track],
  );
  await database.db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind)
     values ($1, $2, 1, 'sustaining', 'Sustaining payment', '2026-12-29', 25000, 'published', 'verified', 'official')`,
    [deadline, race],
  );
  await database.db.query(
    "insert into horse_nominations (horse_id, race_id, subject, status, created_by) values ($1, $2, 'horse', 'nominated', $3)",
    [colt, race, owner],
  );
  ownerToken = session(owner);
  strangerToken = session(stranger);
  server = app.listen(0);
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  server?.close();
  await database?.close();
});

test("the routes stay hidden until the flag is exactly on", async () => {
  process.env.FEATURE_NOMINATION_MANUAL_PAYMENTS = "true";
  const hidden = await call(`/api/nominations/horses/${colt}/manual-payments`, ownerToken);
  assert.equal(hidden.status, 404);
  const features = await call("/api/features");
  assert.equal(features.data.nominationManualPayments, false);
  process.env.FEATURE_NOMINATION_MANUAL_PAYMENTS = "on";
  const open = await call(`/api/nominations/horses/${colt}/manual-payments`, ownerToken);
  assert.equal(open.status, 200);
  assert.deepEqual(open.data.payments, []);
  const shown = await call("/api/features");
  assert.equal(shown.data.nominationManualPayments, true);
});

test("an owner records, edits, and deletes their own payment, and a stranger cannot", async () => {
  process.env.FEATURE_NOMINATION_MANUAL_PAYMENTS = "on";
  const denied = await call(`/api/nominations/horses/${colt}/manual-payments`, strangerToken, { method: "POST", body: payment });
  assert.equal(denied.status, 404);
  const created = await call(`/api/nominations/horses/${colt}/manual-payments`, ownerToken, { method: "POST", body: payment });
  assert.equal(created.status, 201);
  assert.equal(created.data.payment.method, "check");
  assert.equal(created.data.payment.amountCents, 25000);
  assert.equal(created.data.payment.mine, true);
  const id = created.data.payment.id;
  const listed = await call(`/api/nominations/horses/${colt}/manual-payments`, ownerToken);
  assert.equal(listed.data.totalCents, 25000);
  assert.equal(listed.data.payments.length, 1);
  const stolen = await call(`/api/nominations/manual-payments/${id}`, strangerToken, {
    method: "PATCH",
    body: { ...payment, amountCents: 1 },
  });
  assert.equal(stolen.status, 404);
  const edited = await call(`/api/nominations/manual-payments/${id}`, ownerToken, {
    method: "PATCH",
    body: { ...payment, amountCents: 26000, method: "wire", reference: "wire-9" },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.payment.amountCents, 26000);
  assert.equal(edited.data.payment.method, "wire");
  const schedule = await call("/api/nominations/my-schedule", ownerToken);
  const row = (schedule.data.schedule ?? []).find((item) => item.deadlineId === deadline);
  assert.ok(row);
  const horse = (row.eligibleHorses ?? []).find((item) => item.id === colt);
  assert.equal(horse.status, "paid");
  assert.equal(horse.manual, true);
  const removed = await call(`/api/nominations/manual-payments/${id}`, ownerToken, { method: "DELETE" });
  assert.equal(removed.status, 200);
  const afterDelete = await call(`/api/nominations/horses/${colt}/manual-payments`, ownerToken);
  assert.equal(afterDelete.data.totalCents, 0);
});

test("mail is blocked once that race has a recorded payment", async () => {
  process.env.FEATURE_NOMINATION_MANUAL_PAYMENTS = "on";
  process.env.FEATURE_NOMINATION_MAIL = "on";
  const created = await call(`/api/nominations/horses/${colt}/manual-payments`, ownerToken, { method: "POST", body: payment });
  assert.equal(created.status, 201);
  const mailed = await call("/api/nominations/mail", ownerToken, {
    method: "POST",
    body: { horseId: colt, raceId: race, acknowledgedFinalAt: new Date().toISOString() },
  });
  assert.equal(mailed.status, 409);
  assert.equal(mailed.data.code, "already_paid");
  await call(`/api/nominations/manual-payments/${created.data.payment.id}`, ownerToken, { method: "DELETE" });
  delete process.env.FEATURE_NOMINATION_MAIL;
});

test("installment reminders are claimed once", async () => {
  process.env.FEATURE_NOMINATION_MANUAL_PAYMENTS = "on";
  const { runInstallmentReminders } = require("../dist/lib/nominationManualPayments");
  const first = await runInstallmentReminders("2026-12-15");
  const second = await runInstallmentReminders("2026-12-15");
  assert.equal(first, 1);
  assert.equal(second, 0);
  const rows = await database.db.query(
    "select step from nomination_installment_reminders where horse_id = $1 and deadline_id = $2",
    [colt, deadline],
  );
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].step, "d14");
});
