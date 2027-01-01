// Foaling alert recipients, reminder fan-out, and the daily Stayblz Chat DM summary.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { notifySettled } = require("../dist/lib/notify");
const reminders = require("../dist/lib/reproReminders");
const daily = require("../dist/lib/reproDailySummary");
const mail = require("../dist/lib/transactionalEmail");
const sms = require("../dist/lib/alertSms");

const owner = "71111111-1111-4111-8111-111111111111";
const member = "72222222-2222-4222-8222-222222222222";
const managerFoal = "73333333-3333-4333-8333-333333333333";
const tokens = {};
let database, db, server, origin, stable, horseId, recipientId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [
    [owner, "Olive"],
    [member, "Milo"],
    [managerFoal, "Melissa"],
  ]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Test' where id=$1", [id, email, name]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  Object.values(tokens).forEach((token) => auth.destroySession(token));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, stable: sid } = {}) {
  const headers = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (sid) headers["X-Stayblz-Stable"] = sid;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined ? "POST" : "GET"),
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

test("alert recipient migration is idempotent and uses member_stables", async () => {
  const sql = fs.readFileSync("migrations/202612310010_repro_alert_recipients.sql", "utf8");
  await db.exec(sql);
  const tables = await db.query("select table_name from information_schema.tables where table_schema='public' and table_name='repro_alert_recipients'");
  assert.equal(tables.rows.length, 1);
  const fk = await db.query(`
    select confrelid::regclass::text as dest
    from pg_constraint
    where conrelid = 'public.repro_alert_recipients'::regclass and contype = 'f' and conkey = array[
      (select attnum from pg_attribute where attrelid = 'public.repro_alert_recipients'::regclass and attname = 'stable_id')
    ]
  `);
  assert.equal(fk.rows[0].dest, "member_stables");
});

test("local clock, summary text, and off-season skip stay stable", () => {
  const denverMorning = Date.parse("2026-12-26T14:30:00Z"); // 7:30 AM MST
  const clock = daily.localClock("America/Denver", denverMorning);
  assert.equal(clock.date, "2026-12-26");
  assert.equal(clock.hour, 7);
  const body = daily.buildDailySummary({
    stableName: "Berry Barn",
    date: "2026-12-26",
    windowDays: 30,
    pregnancies: [
      { mareName: "Daisy", stallion: "Dash For Cash", breedDate: "2026-02-01", dueDate: "2026-12-26", daysLeft: 0, extra: " (collar 12)" },
      { mareName: "Rosie", stallion: "Metallic Cat", breedDate: "2026-02-10", dueDate: "2027-01-02", daysLeft: 7, extra: "" },
      { mareName: "Nellie", stallion: "Smart Strike", breedDate: "2026-03-01", dueDate: "2027-01-15", daysLeft: 20, extra: "" },
    ],
    reminders: [{ title: "Foal watch", horseName: "Daisy", dueAt: "2026-12-26" }],
    checkins: [],
  });
  assert.match(body, /Foaling Watch Daily Summary — Berry Barn \(2026-12-26\)/);
  assert.match(body, /Due Today \/ Overdue/);
  assert.match(body, /Daisy x Dash For Cash/);
  assert.match(body, /Due Within 10 Days/);
  assert.match(body, /Coming Up \(11–30 Days\)/);
  assert.match(body, /Reminders Due Today \/ Next 3 Days/);
  assert.ok(body.length < 4000);
});

test("owners can add a foaling manager by email and staff can list push readiness", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Foaling Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Daisy", ownership: "stable" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.item.id;
  const mare = await call("/api/workspace/reproduction/mares", {
    as: owner,
    stable,
    json: { memberHorseId: horseId, role: "broodmare", reproductiveStatus: "in_foal", recipNotes: "Recip 4" },
  });
  assert.equal(mare.status, 201, JSON.stringify(mare.data));

  const denied = await call("/api/workspace/reproduction/alert-recipients", {
    as: member,
    stable,
    json: { email: "melissa@example.test" },
  });
  assert.equal(denied.status, 403);

  const added = await call("/api/workspace/reproduction/alert-recipients", {
    as: owner,
    stable,
    json: { email: "melissa@example.test", sendHourLocal: 0, timezone: "UTC" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  recipientId = added.data.recipient.id;
  assert.equal(added.data.recipient.userId, managerFoal);
  assert.equal(added.data.recipient.displayName, "Melissa Test");
  assert.equal(added.data.recipient.pushReady, false);
  assert.equal(added.data.recipient.role, "foaling_manager");

  await db.query(
    "insert into push_subscriptions(user_id,endpoint,p256dh,auth) values($1,$2,$3,$4)",
    [managerFoal, "https://push.example.test/melissa-device-endpoint", "p256dh-key-p256dh-key-xx", "auth-secret"],
  );
  const listed = await call("/api/workspace/reproduction/alert-recipients", { as: member, stable });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.recipients.length, 1);
  assert.equal(listed.data.recipients[0].pushReady, true);

  const patched = await call(`/api/workspace/reproduction/alert-recipients/${recipientId}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { summaryWindowDays: 21 },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.recipient.summaryWindowDays, 21);
});

test("due reminders notify memberships and designated recipients once", async () => {
  const due = await call("/api/workspace/reproduction/reminders", {
    as: owner,
    stable,
    json: { memberHorseId: horseId, reminderType: "foal_watch", title: "Watch Daisy tonight", dueAt: "2026-01-01T00:00:00.000Z" },
  });
  assert.equal(due.status, 201, JSON.stringify(due.data));
  const sent = await reminders.runReproReminders(Date.parse("2026-12-26T12:00:00Z"));
  assert.equal(sent, 1);
  await notifySettled();
  const alerts = (await db.query("select user_id from chat_alerts where kind='reproduction' and ref=$1 order by user_id", [`repro-reminder:${due.data.reminder.id}`])).rows;
  const ids = alerts.map((row) => row.user_id).sort();
  assert.deepEqual(ids, [owner, member, managerFoal].sort());
  const again = await reminders.runReproReminders(Date.parse("2026-12-26T12:05:00Z"));
  assert.equal(again, 0);
});

test("daily summary sends in season, skips a second send, and test-summary leaves the claim", async () => {
  const today = daily.localClock("UTC").date;
  const due = daily.addDays(today, 5);
  const conception = daily.addDays(due, -340);
  const preg = await call("/api/workspace/reproduction/pregnancies", {
    as: owner,
    stable,
    json: { carryingHorseId: horseId, conceptionDate: conception, stallionName: "Dash For Cash", expectedFoalingDate: due },
  });
  assert.equal(preg.status, 201, JSON.stringify(preg.data));

  const first = await daily.runReproDailySummary(Date.now());
  assert.equal(first, 1);
  const claimed = (await db.query("select last_daily_dm_date from repro_alert_recipients where id=$1", [recipientId])).rows[0];
  const claimedDay = claimed.last_daily_dm_date instanceof Date ? claimed.last_daily_dm_date.toISOString().slice(0, 10) : String(claimed.last_daily_dm_date).slice(0, 10);
  assert.equal(claimedDay, today);
  const messages = (await db.query("select body from personal_messages where body like 'Foaling Watch Daily Summary%'")).rows;
  assert.equal(messages.length, 1);
  assert.match(messages[0].body, /Daisy/);

  const second = await daily.runReproDailySummary(Date.now());
  assert.equal(second, 0);
  const again = (await db.query("select count(*)::int as n from personal_messages where body like 'Foaling Watch Daily Summary%'")).rows[0];
  assert.equal(again.n, 1);

  const preview = await call(`/api/workspace/reproduction/alert-recipients/${recipientId}/test-summary`, {
    as: owner,
    stable,
    json: {},
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.match(preview.data.preview, /Foaling Watch Daily Summary/);
  const afterTest = (await db.query("select last_daily_dm_date from repro_alert_recipients where id=$1", [recipientId])).rows[0];
  const afterDay = afterTest.last_daily_dm_date instanceof Date ? afterTest.last_daily_dm_date.toISOString().slice(0, 10) : String(afterTest.last_daily_dm_date).slice(0, 10);
  assert.equal(afterDay, today);
  const afterCount = (await db.query("select count(*)::int as n from personal_messages where body like 'TEST foaling alert%' or body like 'Foaling Watch Daily Summary%'")).rows[0];
  assert.equal(afterCount.n, 2);
});

test("email and SMS backups still fire when the recipient has no push subscription", async () => {
  await db.query("update repro_reminders set status='completed' where stable_id=$1 and status='pending'", [stable]);
  await db.query("delete from push_subscriptions where user_id=$1", [managerFoal]);
  await db.query("update accounts set phone_e164=$2, email=$3 where id=$1", [managerFoal, "+13035550199", "melissa@example.test"]);
  await db.query("update repro_alert_recipients set backup_phone=$2, backup_email=$3, email_backup=true, sms_backup=true where id=$1", [
    recipientId,
    "+13035550199",
    "melissa-foaling@example.test",
  ]);
  const emails = [];
  const texts = [];
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "test-resend";
  process.env.EMAIL_FROM = "Stayblz <alerts@example.test>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  process.env.SMS_PROVIDER = "telnyx";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile";
  process.env.TELNYX_FROM_NUMBER = "+13035550100";
  process.env.ALERT_SMS_LIVE = "on";
  mail.useTransactionalEmailFetch(async (_url, init) => {
    emails.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ id: "email-1" }) };
  });
  sms.useAlertSmsFetch(async (_url, init) => {
    texts.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ data: { id: "sms-1" } }) };
  });
  const due = await call("/api/workspace/reproduction/reminders", {
    as: owner,
    stable,
    json: { memberHorseId: horseId, reminderType: "foal_watch", title: "Backup watch Daisy", dueAt: "2026-01-01T00:00:00.000Z" },
  });
  assert.equal(due.status, 201, JSON.stringify(due.data));
  assert.equal(await reminders.runReproReminders(Date.parse("2026-12-26T12:00:00Z")), 1);
  await notifySettled();
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to[0], "melissa-foaling@example.test");
  assert.equal(texts.length, 1);
  assert.equal(texts[0].to, "+13035550199");
  const deliveries = (await db.query("select channel, status from repro_alert_deliveries where recipient_id=$1 and ref_id=$2 order by channel", [recipientId, `repro-reminder:${due.data.reminder.id}`])).rows;
  const byChannel = Object.fromEntries(deliveries.map((row) => [row.channel, row.status]));
  assert.equal(byChannel.push, "skipped");
  assert.equal(byChannel.email, "sent");
  assert.equal(byChannel.sms, "sent");
  const listed = await call("/api/workspace/reproduction/alert-deliveries", { as: owner, stable });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.ok(listed.data.deliveries.some((row) => row.channel === "email" && row.status === "sent"));
  mail.useTransactionalEmailFetch(null);
  sms.useAlertSmsFetch(null);
  delete process.env.TRANSACTIONAL_EMAIL_LIVE;
  delete process.env.ALERT_SMS_LIVE;
  process.env.EMAIL_PROVIDER = "";
  process.env.RESEND_API_KEY = "";
  process.env.EMAIL_FROM = "";
  process.env.SMS_PROVIDER = "";
  process.env.TELNYX_API_KEY = "";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "";
  process.env.TELNYX_FROM_NUMBER = "";
});

test("test-alert reports each channel and does not claim the daily DM date", async () => {
  const before = (await db.query("select last_daily_dm_date from repro_alert_recipients where id=$1", [recipientId])).rows[0];
  const tested = await call(`/api/workspace/reproduction/alert-recipients/${recipientId}/test-alert`, {
    as: owner,
    stable,
    json: {},
  });
  assert.equal(tested.status, 200, JSON.stringify(tested.data));
  for (const channel of ["push", "dm", "email", "sms"]) {
    assert.equal(typeof tested.data[channel].ok, "boolean");
    assert.ok(["sent", "skipped", "failed"].includes(tested.data[channel].status));
    assert.equal(typeof tested.data[channel].detail, "string");
  }
  assert.equal(tested.data.dm.status, "sent");
  const after = (await db.query("select last_daily_dm_date from repro_alert_recipients where id=$1", [recipientId])).rows[0];
  const beforeDay = before.last_daily_dm_date instanceof Date ? before.last_daily_dm_date.toISOString().slice(0, 10) : before.last_daily_dm_date;
  const afterDay = after.last_daily_dm_date instanceof Date ? after.last_daily_dm_date.toISOString().slice(0, 10) : after.last_daily_dm_date;
  assert.equal(afterDay, beforeDay);
  const denied = await call(`/api/workspace/reproduction/alert-recipients/${recipientId}/test-alert`, {
    as: member,
    stable,
    json: {},
  });
  assert.equal(denied.status, 403);
});

test("off-season stables skip the daily DM", async () => {
  await db.query("update repro_alert_recipients set last_daily_dm_date = null where id=$1", [recipientId]);
  await db.query("update repro_pregnancies set status='foaled' where stable_id=$1", [stable]);
  await db.query("update repro_reminders set status='completed' where stable_id=$1", [stable]);
  const skipped = await daily.runReproDailySummary(Date.now());
  assert.equal(skipped, 0);
  const claimed = (await db.query("select last_daily_dm_date from repro_alert_recipients where id=$1", [recipientId])).rows[0];
  assert.equal(claimed.last_daily_dm_date, null);
});

test("a member cannot delete a recipient; the owner can", async () => {
  const denied = await call(`/api/workspace/reproduction/alert-recipients/${recipientId}`, {
    as: member,
    stable,
    method: "DELETE",
  });
  assert.equal(denied.status, 403);
  const removed = await call(`/api/workspace/reproduction/alert-recipients/${recipientId}`, {
    as: owner,
    stable,
    method: "DELETE",
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
});
