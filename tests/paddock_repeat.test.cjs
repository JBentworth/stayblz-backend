// Stayblz Paddock repeating meetings + reminders (2026-12-04): the date math (time zones, daylight saving,
// weekdays, month ends, last day), the API (checked input, "next date" shown, still on the home list) and
// reminders (right time, right people, once only, never to removed people).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const repeat = require("../dist/lib/paddockRepeat");
const { runPaddockReminders, reminderWords } = require("../dist/lib/paddockReminders");
const { notifySettled } = require("../dist/lib/notify");

const host = "a1111111-1111-4111-8111-111111111111",
  invitee = "b2222222-2222-4222-8222-222222222222",
  stranger = "c3333333-3333-4333-8333-333333333333",
  teammate = "d4444444-4444-4444-8444-444444444444",
  removed = "e5555555-5555-4555-8555-555555555555";
const people = { [host]: ["Hana", "Host"], [invitee]: ["Ivy", "Invitee"], [stranger]: ["Sam", "Stranger"], [teammate]: ["Tom", "Teammate"], [removed]: ["Rex", "Removed"] };
const tokens = new Map();
let database, db, server, origin, stable;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last]] of Object.entries(people)) {
    const email = `${first}.${last}@example.test`.toLowerCase();
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: "member", email }));
  }
  stable = (await db.query("insert into member_stables(name, owner_id) values('Hill Stable',$1) returning id", [host])).rows[0].id;
  await db.query("insert into stable_memberships values($1,$2,'Hana Host','owner'),($1,$3,'Tom Teammate','member')", [stable, host, teammate]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(who, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { ...(who ? { Authorization: "Bearer " + tokens.get(who) } : {}), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data };
}
const iso = (ms) => new Date(ms).toISOString();
const series = (scheduledFor, rule, timeZone = "UTC", extra = {}) => ({ scheduledFor, durationMinutes: 60, repeat: rule, repeatUntil: null, timeZone, ...extra });
const alertsFor = async (who) =>
  (await db.query("select kind, chat_title as title, body, link, ref from chat_alerts where user_id=$1 and kind='call' and ref like 'reminder:%' order by created_at", [who])).rows;

test("dates: weekly keeps the wall-clock time across daylight saving (Utah)", () => {
  // Tuesday 2026-10-27 09:00 in Denver (MDT, UTC-6) → after 1 Nov it's MST (UTC-7): still 09:00 local.
  const s = series("2026-10-27T15:00:00.000Z", "weekly", "America/Denver");
  const starts = repeat.startsBetween(s, Date.parse("2026-10-01T00:00:00Z"), Date.parse("2026-11-18T00:00:00Z")).map(iso);
  assert.deepEqual(starts, ["2026-10-27T15:00:00.000Z", "2026-11-03T16:00:00.000Z", "2026-11-10T16:00:00.000Z", "2026-11-17T16:00:00.000Z"]);
});

test("dates: weekdays skip weekends, every 2 weeks, month ends, last day", () => {
  const weekdays = repeat.startsBetween(series("2026-12-04T01:00:00.000Z", "weekdays", "Asia/Manila"), 0, Date.parse("2026-12-10T00:00:00Z")).map(iso);
  // Fri 4 Dec 09:00 Manila, then Mon–Wed (the weekend is skipped).
  assert.deepEqual(weekdays, ["2026-12-04T01:00:00.000Z", "2026-12-07T01:00:00.000Z", "2026-12-08T01:00:00.000Z", "2026-12-09T01:00:00.000Z"]);
  const biweekly = repeat.startsBetween(series("2026-12-01T10:00:00.000Z", "biweekly"), 0, Date.parse("2027-01-01T00:00:00Z")).map(iso);
  assert.deepEqual(biweekly, ["2026-12-01T10:00:00.000Z", "2026-12-15T10:00:00.000Z", "2026-12-29T10:00:00.000Z"]);
  // The 31st becomes the last day of shorter months.
  const monthly = repeat.startsBetween(series("2027-01-31T10:00:00.000Z", "monthly"), 0, Date.parse("2027-05-01T00:00:00Z")).map(iso);
  assert.deepEqual(monthly, ["2027-01-31T10:00:00.000Z", "2027-02-28T10:00:00.000Z", "2027-03-31T10:00:00.000Z", "2027-04-30T10:00:00.000Z"]);
  const ending = series("2026-12-01T10:00:00.000Z", "daily", "UTC", { repeatUntil: "2026-12-03T23:59:00.000Z" });
  assert.equal(repeat.startsBetween(ending, 0, Infinity).length, 3);
  // A meeting shows as "now" until 15 minutes after it ends, then the next date.
  const daily = series("2026-12-01T10:00:00.000Z", "daily");
  assert.equal(iso(repeat.currentStart(daily, Date.parse("2026-12-05T11:10:00Z"))), "2026-12-05T10:00:00.000Z");
  assert.equal(iso(repeat.currentStart(daily, Date.parse("2026-12-05T11:20:00Z"))), "2026-12-06T10:00:00.000Z");
  assert.equal(repeat.currentStart(ending, Date.parse("2026-12-10T00:00:00Z")), null);
  assert.equal(iso(repeat.lastStart(ending, Date.parse("2026-12-10T00:00:00Z"))), "2026-12-03T10:00:00.000Z");
  // A far-off "from" jumps ahead instead of walking every day (and still finds the right date).
  assert.equal(iso(repeat.currentStart(daily, Date.parse("2027-11-30T09:00:00Z"))), "2027-11-30T10:00:00.000Z");
  assert.equal(repeat.isTimeZone("America/Denver"), true);
  assert.equal(repeat.isTimeZone("Mars/Olympus"), false);
  assert.equal(repeat.isTimeZone("x'); drop"), false);
  assert.equal(reminderWords(10), "in 10 minutes");
  assert.equal(reminderWords(60), "in 1 hour");
  assert.equal(reminderWords(1440), "tomorrow at this time");
});

let weekly;
test("API: repeat input is checked; a repeating meeting shows its next date and stays on the home list", async () => {
  const start = Date.now() - 3 * 86_400_000 + 3600_000; // first one was 3 days ago (allowed: up to a day back is refused below)
  let r = await call(host, "/api/paddock", { body: { title: "Bad", repeat: "hourly", scheduledFor: iso(Date.now() + 3600_000) } });
  assert.equal(r.status, 400);
  r = await call(host, "/api/paddock", { body: { title: "Bad", repeat: "weekly" } });
  assert.match(r.data.error, /date and start time/);
  r = await call(host, "/api/paddock", { body: { title: "Bad", repeat: "weekly", scheduledFor: iso(Date.now() + 3600_000), timeZone: "Nowhere/Land" } });
  assert.match(r.data.error, /time zone/);
  r = await call(host, "/api/paddock", { body: { title: "Bad", scheduledFor: iso(Date.now() + 3600_000), remindMinutes: 7 } });
  assert.match(r.data.error, /reminder/);
  r = await call(host, "/api/paddock", {
    body: { title: "Bad", repeat: "daily", scheduledFor: iso(Date.now() + 5 * 86_400_000), repeatUntil: iso(Date.now() + 86_400_000) },
  });
  assert.match(r.data.error, /after the first/);

  r = await call(host, "/api/paddock", {
    body: { title: "Yard meeting", scheduledFor: iso(Date.now() + 3600_000), repeat: "daily", timeZone: "America/Denver", remindMinutes: 15, stableId: stable, inviteeIds: [invitee] },
  });
  assert.equal(r.status, 201);
  weekly = r.data.meeting;
  assert.equal(weekly.repeat, "daily");
  assert.equal(weekly.timeZone, "America/Denver");
  assert.equal(weekly.remindMinutes, 15);
  assert.ok(weekly.firstStart);
  // Move its first date into the past (as if made days ago): the API shows the next one, same code.
  await db.query("update paddock_meetings set scheduled_for=$2 where id=$1", [weekly.id, iso(start)]);
  const shown = (await call(invitee, `/api/paddock/${weekly.code}`)).data.meeting;
  assert.equal(Date.parse(shown.firstStart), start);
  assert.equal(Date.parse(shown.scheduledFor), start + 3 * 86_400_000);
  assert.equal(shown.seriesEnded, false);
  const guest = (await call(null, `/api/paddock/live/guest/${weekly.code}`)).data.meeting;
  assert.equal(Date.parse(guest.scheduledFor), start + 3 * 86_400_000);
  // Many newer one-off calls never push a running series off the home list.
  for (let i = 0; i < 82; i++) await db.query("insert into paddock_meetings(code,title,host_id) values($1,'Quick',$2)", [`zz${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}-qqqq`, host]);
  const home = (await call(host, "/api/paddock")).data.meetings.map((m) => m.code);
  assert.ok(home.includes(weekly.code));
  assert.equal((await call(teammate, "/api/paddock")).data.meetings[0].code, weekly.code);
  await db.query("delete from paddock_meetings where title='Quick'");

  // Editing: turning repeat off clears the last day; only the host may change it.
  assert.equal((await call(invitee, `/api/paddock/${weekly.code}`, { method: "PATCH", body: { repeat: null } })).status, 403);
  r = await call(host, `/api/paddock/${weekly.code}`, { method: "PATCH", body: { repeatUntil: iso(Date.now() + 30 * 86_400_000) } });
  assert.equal(r.status, 200);
  assert.ok(r.data.meeting.repeatUntil);
  r = await call(host, `/api/paddock/${weekly.code}`, { method: "PATCH", body: { scheduledFor: null } });
  assert.equal(r.data.meeting.repeat, null);
  assert.equal(r.data.meeting.repeatUntil, null);
  // Back to a daily series for the reminder tests, starting soon.
  r = await call(host, `/api/paddock/${weekly.code}`, { method: "PATCH", body: { scheduledFor: iso(Date.now() + 3600_000), repeat: "daily", timeZone: "UTC" } });
  assert.equal(r.status, 200);
});

test("reminders: once per date, to the people the meeting names (not removed ones, not strangers)", async () => {
  const first = new Date((await db.query("select scheduled_for from paddock_meetings where id=$1", [weekly.id])).rows[0].scheduled_for).getTime();
  await db.query("insert into paddock_attendance(meeting_id, account_id, removed) values($1,$2,true)", [weekly.id, removed]);
  await db.query("update paddock_meetings set invitee_ids = invitee_ids || $2::uuid where id=$1", [weekly.id, removed]);
  // 20 minutes before: too early for a 15-minute reminder.
  assert.equal(await runPaddockReminders(first - 20 * 60_000), 0);
  assert.equal(await runPaddockReminders(first - 15 * 60_000 + 5_000), 1);
  // The next minute, and a second server, don't repeat it.
  assert.equal(await runPaddockReminders(first - 14 * 60_000), 0);
  assert.equal(await runPaddockReminders(first - 14 * 60_000 + 10), 0);
  await notifySettled();
  for (const who of [host, invitee, teammate]) {
    const got = await alertsFor(who);
    assert.equal(got.length, 1, who);
    assert.equal(got[0].title, "Meeting reminder");
    assert.match(got[0].body, /Yard meeting starts in 15 minutes/);
    assert.equal(got[0].link, `/paddock/${weekly.code}`);
  }
  assert.equal((await alertsFor(removed)).length, 0);
  assert.equal((await alertsFor(stranger)).length, 0);
  // Tomorrow's date gets its own reminder.
  assert.equal(await runPaddockReminders(first + 86_400_000 - 15 * 60_000), 1);
  await notifySettled();
  assert.equal((await alertsFor(invitee)).length, 2);
  // A date the server missed (down at the time) is skipped, not sent late.
  assert.equal(await runPaddockReminders(first + 2 * 86_400_000 + 5 * 60_000), 0);
  // The day after works the same (device alerts follow each person's "Calls and meetings" switch).
  assert.equal(await runPaddockReminders(first + 3 * 86_400_000 - 15 * 60_000), 1);
  await notifySettled();
  assert.equal((await alertsFor(invitee)).length, 3);
  assert.equal((await alertsFor(host)).length, 3);
  // No reminder when it's switched off for the meeting.
  await call(host, `/api/paddock/${weekly.code}`, { method: "PATCH", body: { remindMinutes: 0 } });
  assert.equal(await runPaddockReminders(first + 4 * 86_400_000 - 15 * 60_000), 0);
});
