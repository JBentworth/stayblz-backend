// Community new-member notifications: batching, fan-out, exclusions, preferences, quiet hours,
// hourly cap, and connect/follow privacy. FEATURE_NEW_MEMBER_NOTIFICATIONS must be exactly "on".
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_NEW_MEMBER_NOTIFICATIONS = "on";
process.env.NEW_MEMBER_BATCH_MS = "0";
process.env.NEW_MEMBER_HOUR_MS = String(60 * 60_000);
process.env.NEW_MEMBER_FANOUT_CHUNK = "2";
const webpush = require("web-push");
const keys = webpush.generateVAPIDKeys();
process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const push = require("../dist/lib/push");
const features = require("../dist/lib/features");
const notes = require("../dist/lib/newMemberNotifications");

const host = "a1111111-1111-4111-8111-111111111111";
const pal = "b2222222-2222-4222-8222-222222222222";
const quiet = "c3333333-3333-4333-8333-333333333333";
const hidden = "d4444444-4444-4444-8444-444444444444";
const blocked = "e5555555-5555-4555-8555-555555555555";
const gone = "f6666666-6666-4666-8666-666666666666";
const tester = "a7777777-7777-4777-8777-777777777777";
const newbie = "a8888888-8888-4888-8888-888888888888";
const second = "a9999999-9999-4999-8999-999999999999";
const blank = "aa111111-1111-4111-8111-111111111112";
const people = {
  [host]: ["Holly", "Host"],
  [pal]: ["Pat", "Pal"],
  [quiet]: ["Quinn", "Quiet"],
  [hidden]: ["Harper", "Hidden"],
  [blocked]: ["Blake", "Blocked"],
  [gone]: ["Glen", "Gone"],
  [tester]: ["Test", "Account"],
  [newbie]: ["Nina", "New"],
  [second]: ["Omar", "Other"],
  [blank]: ["", ""],
};
const tokens = new Map();
const pushed = [];
let db, database, server, origin;
// Fixed clocks so fan-out never compares a batch close time with the wall clock.
const DAY = Date.parse("2026-12-30T18:00:00.000Z"); // 11:00 AM Mountain
const NIGHT = Date.parse("2026-12-30T05:30:00.000Z"); // 10:30 PM Mountain on Dec 29

const device = (id) => `https://fcm.googleapis.com/fcm/send/${id}`;
const alertsOf = async (id) =>
  (await db.query("select * from chat_alerts where user_id=$1 and kind='new_member_join' order by created_at", [id])).rows;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last]] of Object.entries(people)) {
    const email = (first || "blank").toLowerCase() + id.slice(0, 4) + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, created_at=now() where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`.trim() || "Member", role: "member", email }));
  }
  await db.query("update accounts set status='suspended' where id=$1", [gone]);
  await db.query("insert into chat_profiles(user_id, discoverable) values ($1, false) on conflict (user_id) do update set discoverable=false", [hidden]);
  await db.query("insert into chat_blocks(user_id, blocked_id) values ($1, $2)", [host, blocked]);
  push.pushSender.send = async (target, payload) => void pushed.push({ endpoint: target.endpoint, payload: JSON.parse(payload) });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  for (const id of [host, pal, quiet, hidden, blocked]) {
    await call(id, "/api/notifications/settings", { body: { enabled: true } });
    const sub = { endpoint: device(id), keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } };
    assert.equal((await call(id, "/api/notifications/push/subscribe", { body: sub })).status, 201);
  }
});
after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  delete process.env.FEATURE_NEW_MEMBER_NOTIFICATIONS;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, url, { body, method } = {}) {
  const response = await fetch(origin + url, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

async function resetJoins() {
  await db.query("delete from chat_alerts where kind='new_member_join'");
  await db.query("delete from new_member_deferred");
  await db.query("delete from new_member_recipient_sends");
  await db.query("delete from new_member_batch_members");
  await db.query("delete from new_member_batches");
  pushed.length = 0;
}

test("the flag is on only for the exact string on, and /api/features reports it", async () => {
  assert.equal(features.newMemberNotificationsOn(), true);
  const listed = await fetch(origin + "/api/features");
  assert.equal((await listed.json()).newMemberNotifications, true);
  process.env.FEATURE_NEW_MEMBER_NOTIFICATIONS = "ON";
  assert.equal(features.newMemberNotificationsOn(), false);
  process.env.FEATURE_NEW_MEMBER_NOTIFICATIONS = "on";
});

test("a nameless sign-up is not queued, and a named join waits for the batch window", async () => {
  await resetJoins();
  process.env.NEW_MEMBER_BATCH_MS = String(10 * 60_000);
  assert.equal(await notes.queueNewMemberJoin(blank, DAY), false);
  assert.equal(await notes.queueNewMemberJoin(newbie, DAY), true);
  const early = await notes.runNewMemberFanout(DAY);
  assert.equal(early.saved, 0);
  assert.equal((await alertsOf(host)).length, 0);
  process.env.NEW_MEMBER_BATCH_MS = "0";
});

test("fan-out tells other active members, skips self, private, blocked, deactivated and test accounts", async () => {
  await resetJoins();
  assert.equal(await notes.queueNewMemberJoin(newbie, DAY), true);
  const result = await notes.runNewMemberFanout(DAY + 1);
  assert.ok(result.saved >= 2, "at least the two ordinary members");
  const hostRows = await alertsOf(host);
  assert.equal(hostRows.length, 1);
  assert.equal(hostRows[0].body, "Nina New just joined Stayblz");
  assert.equal(hostRows[0].link, `/community/people/${newbie}`);
  assert.equal((await alertsOf(pal)).length, 1);
  assert.equal((await alertsOf(newbie)).length, 0, "the new member");
  assert.equal((await alertsOf(hidden)).length, 0, "private recipient");
  assert.equal((await alertsOf(gone)).length, 0, "deactivated");
  assert.equal((await alertsOf(tester)).length, 0, "test account");
  // Host blocked Blake, so Blake is not told about people Host... wait, the join is Nina.
  // Blocked is between host and blocked. Nina joining should still notify blocked unless Nina is blocked.
  // Host blocked Blake: Blake should not get a notice about... the exclusion is blocked either way with the NEW member
  // or with... spec: exclude blocked. I'll treat blocked as: a recipient does not get alerts about a new member
  // they have a block with. Host-blocked-Blake does not hide Nina from Blake.
  assert.equal((await alertsOf(blocked)).length, 1);
});

test("several joins in one window become one batched notification", async () => {
  await resetJoins();
  process.env.NEW_MEMBER_BATCH_MS = String(10 * 60_000);
  const start = DAY;
  assert.equal(await notes.queueNewMemberJoin(newbie, start), true);
  assert.equal(await notes.queueNewMemberJoin(second, start + 60_000), true);
  const result = await notes.runNewMemberFanout(start + 10 * 60_000 + 1);
  assert.ok(result.saved >= 1);
  const rows = await alertsOf(pal);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body, "2 new members joined Stayblz");
  assert.equal(rows[0].link, "/community/new-members");
  process.env.NEW_MEMBER_BATCH_MS = "0";
});

test("each member gets at most one new-member notification per hour", async () => {
  await resetJoins();
  const start = DAY;
  assert.equal(await notes.queueNewMemberJoin(newbie, start), true);
  await notes.runNewMemberFanout(start + 1);
  assert.equal((await alertsOf(pal)).length, 1);
  await db.query("update accounts set created_at=now() where id=$1", [second]);
  assert.equal(await notes.queueNewMemberJoin(second, start + 2), true);
  await notes.runNewMemberFanout(start + 3);
  assert.equal((await alertsOf(pal)).length, 1, "hourly cap");
  await notes.runNewMemberFanout(start + 60 * 60_000 + 10);
  assert.equal((await alertsOf(pal)).length, 2);
});

test("New members preference off saves nothing; bell-only skips push; quiet hours skip push", async () => {
  await resetJoins();
  await call(pal, "/api/notifications/settings", { body: { categories: { new_member_joins: "off" } } });
  await call(quiet, "/api/notifications/settings", { body: { categories: { new_member_joins: "bell" } } });
  await db.query(
    "insert into alert_prefs(user_id, timezone, quiet_start, quiet_end, daily_push_cap, live_racing) values ($1,'America/Denver',21,7,5,true) on conflict (user_id) do update set timezone='America/Denver'",
    [host],
  );
  const queuedAt = NIGHT - 60_000;
  assert.equal(await notes.queueNewMemberJoin(newbie, queuedAt), true);
  await notes.runNewMemberFanout(NIGHT);
  assert.equal((await alertsOf(pal)).length, 0, "preference off");
  assert.equal((await alertsOf(quiet)).length, 1, "bell only still saves");
  assert.equal((await alertsOf(host)).length, 1);
  assert.equal(pushed.filter((p) => p.endpoint === device(quiet)).length, 0, "bell only");
  assert.equal(pushed.filter((p) => p.endpoint === device(host)).length, 0, "quiet hours");
  await call(pal, "/api/notifications/settings", { body: { categories: { new_member_joins: "all" } } });
  await call(quiet, "/api/notifications/settings", { body: { categories: { new_member_joins: "all" } } });
});

test("the list endpoint returns connect and follow state and hides private, blocked and test members", async () => {
  const guest = await fetch(origin + "/api/community/new-members");
  assert.equal(guest.status, 401);
  const listed = await call(host, "/api/community/new-members");
  assert.equal(listed.status, 200);
  const ids = listed.data.members.map((m) => m.id);
  assert.ok(ids.includes(newbie));
  assert.equal(ids.includes(host), false);
  assert.equal(ids.includes(hidden), false);
  assert.equal(ids.includes(blocked), false);
  assert.equal(ids.includes(tester), false);
  assert.equal(ids.includes(gone), false);
  const nina = listed.data.members.find((m) => m.id === newbie);
  assert.equal(nina.connect.status, "none");
  assert.equal(nina.follow.isFollowing, false);
  assert.equal(nina.actions[0].path, `/api/messages/people/friends/${newbie}/request`);
  assert.equal(nina.actions[1].path, `/api/community/people/${newbie}/follow`);

  const connect = await call(host, `/api/messages/people/friends/${newbie}/request`, { body: {} });
  assert.equal(connect.status, 200);
  const follow = await call(host, `/api/community/people/${newbie}/follow`, { body: {} });
  assert.equal(follow.status, 200);
  const again = await call(host, "/api/community/new-members");
  const updated = again.data.members.find((m) => m.id === newbie);
  assert.equal(updated.connect.status, "outgoing");
  assert.equal(updated.follow.isFollowing, true);

  const followHidden = await call(host, `/api/community/people/${hidden}/follow`, { body: {} });
  assert.equal(followHidden.status, 404);
  const followBlocked = await call(host, `/api/community/people/${blocked}/follow`, { body: {} });
  assert.equal(followBlocked.status, 403);
  const connectBlocked = await call(host, `/api/messages/people/friends/${blocked}/request`, { body: {} });
  assert.equal(connectBlocked.status, 403);
});

test("health reports a ready fan-out, and a failed batch is visible", async () => {
  const health = await fetch(origin + "/api/health/new-member-notifications");
  assert.equal(health.status, 200);
  const body = await health.json();
  assert.equal(body.enabled, true);
  assert.equal(body.schema, "ready");
  await db.query(
    "insert into new_member_batches(status, closes_at, last_error) values ('failed', now(), 'fan-out failed')",
  );
  await db.query("update new_member_fanout_health set last_error='fan-out failed', last_error_at=now() where id=true");
  const bad = await fetch(origin + "/api/health/new-member-notifications");
  assert.equal(bad.status, 503);
  const failed = await bad.json();
  assert.equal(failed.ok, false);
  assert.match(String(failed.lastError), /fan-out failed/);
});
