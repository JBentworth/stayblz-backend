// Notifications everywhere (202612030002_notifications_everywhere.sql + lib/notify.ts, user 2026-12-03): one registry of
// alert kinds, one sender with strict audience rules, a level per category (device + bell / bell only / off), the bell
// for newer and older apps, and the features that now notify: stables, Community, Stallions, Marketplace, account
// security, Paddock, Stayblz news. Push is stubbed (nothing leaves the machine).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const webpush = require("web-push");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const push = require("../dist/lib/push");
const { notify, notifySettled, NOTIFY_KINDS } = require("../dist/lib/notify");
const { accountStore } = require("../dist/lib/accounts");
const { deviceLabel, SECURITY_EVENTS } = require("../dist/lib/securityAlerts");
const { announceUpdate } = require("../dist/lib/updates");
const paddockAlerts = require("../dist/lib/paddockAlerts");
const keys = webpush.generateVAPIDKeys();
process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;

const ann = "a1111111-1111-4111-8111-111111111111", // stable owner, customer
  ben = "b2222222-2222-4222-8222-222222222222", // teammate
  cat = "c3333333-3333-4333-8333-333333333333", // outsider
  dan = "d4444444-4444-4444-8444-444444444444", // admin
  eve = "e5555555-5555-4555-8555-555555555555"; // suspended
const people = { [ann]: ["Ann", "Archer"], [ben]: ["Ben", "Bishop"], [cat]: ["Cat", "Carter"], [dan]: ["Dan", "Dale"], [eve]: ["Eve", "Ember"] };
const tokens = new Map();
const pushed = [];
let db, database, server, origin;

const device = (id) => `https://fcm.googleapis.com/fcm/send/${id}`;
const pushesTo = (id) => pushed.filter((p) => p.endpoint === device(id)).map((p) => p.payload);
const alertsOf = async (id, kind) =>
  (await db.query("select * from chat_alerts where user_id=$1 and ($2::text is null or kind=$2) order by created_at", [id, kind ?? null])).rows;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: "member", email }));
  }
  await db.query("select public.set_platform_role('dan@example.test','admin')");
  push.pushSender.send = async (target, payload) => void pushed.push({ endpoint: target.endpoint, payload: JSON.parse(payload) });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  for (const id of Object.keys(people)) {
    await call(id, "/api/notifications/settings", { body: { enabled: true } });
    const sub = { endpoint: device(id), keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } };
    assert.equal((await call(id, "/api/notifications/push/subscribe", { body: sub })).status, 201);
  }
  await db.query("update accounts set status='suspended' where id=$1", [eve]);
});
after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  push.resetPush();
  paddockAlerts.resetAlerts();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, url, { body, stable, method } = {}) {
  const response = await fetch(origin + url, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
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

test("every kind lib/notify.ts can send is registered, and every registered kind has a category", async () => {
  const kinds = new Map((await db.query("select kind, category from notification_kinds")).rows.map((r) => [r.kind, r.category]));
  for (const kind of NOTIFY_KINDS) {
    assert.ok(kinds.has(kind), `${kind} must be registered in notification_kinds`);
    assert.notEqual(kinds.get(kind), "chat", `${kind} can't use Stayblz Chat's category`);
  }
  const categories = (await db.query("select key from notification_categories")).rows.map((r) => r.key);
  for (const key of categories) assert.ok([...kinds.values()].includes(key), `category ${key} has no kinds`);
  // Every kind a notify() call in the code uses is one NOTIFY_KINDS knows (TypeScript checks it too).
  const used = new Set();
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) return walk(file);
      if (!file.endsWith(".ts")) return;
      for (const m of fs.readFileSync(file, "utf8").matchAll(/kind: "([a-z_]+)",?\s*\n?\s*to:/g)) used.add(m[1]);
    });
  walk(path.join(__dirname, "../src"));
  for (const kind of used) assert.ok(NOTIFY_KINDS.includes(kind), `notify() uses unregistered kind ${kind}`);
  // Every security event has words and the browser roles can't reach the registry.
  assert.ok(SECURITY_EVENTS.includes("auth.password_changed"));
  for (const role of ["anon", "authenticated"]) {
    await db.exec("set role " + role);
    try {
      await assert.rejects(db.query("select * from public.notification_kinds"), /permission denied/);
      await assert.rejects(db.query("select public.notify_people('stable', array[]::uuid[], null, 'x', 'y', '/x', null)"), /permission denied/);
    } finally {
      await db.exec("reset role");
    }
  }
});

test("notify() reaches only the people named: never the actor, a suspended account, or a non-admin for staff alerts", async () => {
  pushed.length = 0;
  notify({ kind: "stable", to: [ann, ben, eve, "not-a-uuid", null], actor: ann, title: "Test stable", body: "Hello team.", link: "/workspace" });
  await notifySettled();
  assert.equal((await alertsOf(ann, "stable")).length, 0, "the actor never hears about their own action");
  assert.equal((await alertsOf(eve, "stable")).length, 0, "suspended accounts get nothing");
  const [saved] = await alertsOf(ben, "stable");
  assert.equal(saved.actor_name, "Ann Archer");
  assert.equal(saved.body, "Hello team.");
  assert.deepEqual(pushesTo(ben).map(({ alertId, ...rest }) => rest), [
    { kind: "alert", alert: "stable", tag: `stable-${saved.id}`, url: "/workspace", title: "Test stable", body: "Hello team." },
  ]);
  // Bad links are dropped, not followed.
  notify({ kind: "stable", to: [ben], actor: null, title: "x", body: "Odd link", link: "https://evil.example/" });
  await notifySettled();
  assert.equal((await alertsOf(ben, "stable")).at(-1).link, null);
  // Staff-only kinds (admin category) through the SQL directly: customers are skipped.
  const r = await db.query("select public.notify_people('member', $1, null, 'New member', 'Someone joined.', '/community', null) as out", [[ann, dan]]);
  assert.deepEqual(r.rows[0].out.alerts.map((a) => a.userId), [dan]);
  await assert.rejects(db.query("select public.notify_people('message', $1, null, 'x', 'y', '/x', null)", [[ben]]), /unknown_alert_kind/);
});

test("a ref is once only, and each person's category level decides bell / device / nothing", async () => {
  pushed.length = 0;
  for (let i = 0; i < 2; i++) notify({ kind: "community", to: [ben], actor: cat, title: "Liked your post", body: "“Hi”", link: "/community", ref: "like:x" });
  await notifySettled();
  assert.equal((await alertsOf(ben, "community")).length, 1);
  assert.equal(pushesTo(ben).length, 1);

  // Bell only: saved, no push.
  assert.equal((await call(ben, "/api/notifications/settings", { body: { categories: { community: "bell" } } })).status, 200);
  pushed.length = 0;
  notify({ kind: "community", to: [ben], actor: cat, title: "Commented", body: "“Nice”", link: "/community", ref: "c:1" });
  await notifySettled();
  assert.equal((await alertsOf(ben, "community")).length, 2);
  assert.equal(pushesTo(ben).length, 0);

  // Off: nothing saved, and earlier ones leave the bell.
  await call(ben, "/api/notifications/settings", { body: { categories: { community: "off" } } });
  notify({ kind: "community", to: [ben], actor: cat, title: "Commented", body: "“Again”", link: "/community", ref: "c:2" });
  await notifySettled();
  assert.equal((await alertsOf(ben, "community")).length, 2);
  const bell = await call(ben, "/api/notifications/alerts?all=1");
  assert.equal(bell.data.items.filter((a) => a.kind === "community").length, 0);
  await call(ben, "/api/notifications/settings", { body: { categories: { community: "all" } } });

  // The main switch off: still saved for the bell, never pushed.
  await call(cat, "/api/notifications/settings", { body: { enabled: false } });
  pushed.length = 0;
  notify({ kind: "community", to: [cat], actor: ben, title: "Liked your post", body: "“Yo”", link: "/community" });
  await notifySettled();
  assert.equal((await alertsOf(cat, "community")).length, 1);
  assert.equal(pushesTo(cat).length, 0);
  await call(cat, "/api/notifications/settings", { body: { enabled: true } });
});

test("settings list the categories you can set; locked ones can't be lowered", async () => {
  const mine = await call(ann, "/api/notifications/settings");
  const keys = mine.data.categories.map((c) => c.key);
  assert.ok(keys.includes("security") && keys.includes("stables") && keys.includes("news"));
  assert.ok(!keys.includes("admin"), "customers don't see the admin category");
  assert.equal(mine.data.categories.find((c) => c.key === "news").level, "all", "news defaults on");
  assert.equal(mine.data.categories.find((c) => c.key === "weekly_racing_digest").level, "all", "weekly digest defaults on");
  assert.equal(mine.data.settings.enabled, true, "no saved switch = alerts on");
  assert.equal(mine.data.categories.find((c) => c.key === "chat").ownSwitches, true);
  const admin = await call(dan, "/api/notifications/settings");
  assert.ok(admin.data.categories.some((c) => c.key === "admin"));
  for (const bad of [{ security: "bell" }, { billing: "off" }, { chat: "off" }, { nope: "all" }, { stables: "loud" }, {}]) {
    const r = await call(ann, "/api/notifications/settings", { body: { categories: bad } });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  const ok = await call(ann, "/api/notifications/settings", { body: { categories: { billing: "bell", news: "all" }, sound: false } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.categories.find((c) => c.key === "billing").level, "bell");
  assert.equal(ok.data.settings.sound, false);
  await call(ann, "/api/notifications/settings", { body: { categories: { billing: "all", news: "bell" }, sound: true } });
});

test("older apps (racing=1) only get kinds they can draw; newer apps (all=1) get everything", async () => {
  const old = await call(ben, "/api/notifications/alerts?racing=1");
  assert.ok(old.data.items.every((a) => !["stable", "community", "security", "news", "call", "stallion", "marketplace"].includes(a.kind)));
  const now = await call(ben, "/api/notifications/alerts?all=1");
  assert.ok(now.data.items.some((a) => a.kind === "stable"));
  assert.ok(now.data.items.every((a) => typeof a.category === "string"));
  const since = new Date(Date.now() - 60_000).toISOString();
  const poll = await call(ben, `/api/messages/unread?since=${encodeURIComponent(since)}&all=1`);
  assert.ok(poll.data.alerts.some((a) => a.kind === "stable"));
  const oldPoll = await call(ben, `/api/messages/unread?since=${encodeURIComponent(since)}&racing=1`);
  assert.ok(!oldPoll.data.alerts.some((a) => a.kind === "stable"));
});

test("stables: invite, join, role change, removal, leaving and hand-over reach only the people involved", async () => {
  const stable = (await db.query("select public.create_member_stable($1,$2,$3) as id", [ann, "Archer Racing", "Ann Archer"])).rows[0].id;
  await db.query("delete from chat_alerts where kind='stable'");
  // Ann invites Ben (has an account) and someone without one.
  let r = await call(ann, "/api/workspaces/invitations", { body: { email: "ben@example.test", role: "member" }, stable });
  assert.equal(r.status, 201);
  await call(ann, "/api/workspaces/invitations", { body: { email: "nobody@example.test" }, stable });
  await notifySettled();
  let [invite] = await alertsOf(ben, "stable");
  assert.equal(invite.body, "Ann Archer invited you to join Archer Racing as a team member.");
  assert.equal((await alertsOf(cat, "stable")).length, 0, "outsiders hear nothing");
  // Ben accepts: Ann (owner + inviter) hears once.
  const mine = await call(ben, "/api/workspaces/my-invitations");
  r = await call(ben, `/api/workspaces/my-invitations/${mine.data.invitations[0].id}/accept`, { body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await notifySettled();
  const joined = await alertsOf(ann, "stable");
  assert.equal(joined.length, 1);
  assert.equal(joined[0].body, "Ben Bishop joined your team.");
  assert.equal(joined[0].actor_name, "Ben Bishop");
  assert.equal(joined[0].link, `/workspace?stable=${stable}`);
  // Role change → Ben.
  await call(ann, `/api/workspaces/members/${ben}`, { body: { role: "manager" }, stable, method: "PATCH" });
  await notifySettled();
  assert.equal((await alertsOf(ben, "stable")).at(-1).body, "Ann Archer made you a manager on this team.");
  // Removal → that person only (Dan was added directly).
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Dan Dale','member')", [stable, dan]);
  r = await call(ann, `/api/workspaces/members/${dan}/remove`, { body: {}, stable });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await notifySettled();
  assert.equal((await alertsOf(dan, "stable")).at(-1).body, "Ann Archer removed you from Archer Racing.");
  // Ben leaves → Ann, the owner, hears.
  r = await call(ben, "/api/workspaces/leave", { body: {}, stable });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await notifySettled();
  assert.equal((await alertsOf(ann, "stable")).at(-1).body, "Ben Bishop left your team.");
  // Hand-over → Cat is the new owner; Ann hears nothing about her own action.
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Cat Carter','member')", [stable, cat]);
  const before = (await alertsOf(ann, "stable")).length;
  r = await call(ann, "/api/workspaces/transfer", { body: { memberId: cat }, stable });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await notifySettled();
  assert.equal((await alertsOf(cat, "stable")).at(-1).body, "Ann Archer handed Archer Racing over to you. You're the owner now.");
  assert.equal((await alertsOf(ann, "stable")).length, before);
  assert.equal((await alertsOf(ben, "stable")).filter((a) => /handed/.test(a.body)).length, 0, "Ben left: he hears nothing more");
});

test("Community: the post's author hears about likes (once per person) and comments, never about their own", async () => {
  const made = await call(ann, "/api/community/posts", { body: { body: "First gallop of the year" } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const post = made.data.post.id;
  await db.query("delete from chat_alerts where kind='community'");
  for (const on of [true, false, true]) {
    const liked = await call(ben, `/api/community/posts/${post}/like`, { body: { on } });
    assert.equal(liked.status, 200, JSON.stringify(liked.data));
  }
  await call(ann, `/api/community/posts/${post}/like`, { body: { on: true } });
  await call(cat, `/api/community/posts/${post}/comments`, { body: { body: "Looks great" } });
  await notifySettled();
  const got = await alertsOf(ann, "community");
  assert.deepEqual(got.map((a) => [a.chat_title, a.actor_name, a.body]), [
    ["Ben Bishop liked your post", "Ben Bishop", "“First gallop of the year”"],
    ["Cat Carter commented on your post", "Cat Carter", "“Looks great”"],
  ]);
  assert.equal(got[0].link, `/community/posts/${post}`);
});

test("account security: password and 2-step changes always alert; a sign-in only from a new device", async () => {
  await db.query("delete from chat_alerts where kind='security'");
  assert.equal(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"), "Safari on iPhone");
  assert.equal(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0"), "Edge on Windows");
  const signIn = (device) => accountStore.record("auth.signed_in", cat, cat, { device });
  // A device name unique to this test, so another file that shares the process cannot have already recorded it.
  const phone = `Safari on iPhone ${process.pid}`;
  // Sign-ins from before this release recorded no device: they don't make every device look new.
  await accountStore.record("auth.signed_in", cat, cat, { remember: true });
  await signIn("Chrome on Windows"); // first with a device: starts the list, nothing
  await signIn("Chrome on Windows"); // same device: nothing
  await signIn(phone); // new device
  await accountStore.record("auth.password_changed", cat, cat);
  await accountStore.record("auth.mfa_failed", cat, cat);
  await accountStore.record("auth.mfa_failed", cat, cat); // once an hour
  await notifySettled();
  const got = await alertsOf(cat, "security");
  const titles = got.map((a) => a.chat_title);
  assert.equal(titles.filter((title) => title === "New sign-in").length, 1);
  assert.equal(titles.filter((title) => title === "Your password was changed").length, 1);
  assert.equal(titles.filter((title) => title === "Wrong 2-step code").length, 1);
  const alert = got.find((a) => a.chat_title === "New sign-in");
  assert.ok(alert.body.includes(phone));
  assert.equal(alert.link, "/account/security");
  // Can't be turned down.
  assert.equal((await call(cat, "/api/notifications/settings", { body: { categories: { security: "off" } } })).status, 400);
});

test("Paddock: a missed call and an invitation stay in the bell", async () => {
  await db.query("delete from chat_alerts where kind='call'");
  const meeting = { id: "f6666666-6666-4666-8666-666666666666", code: "abc-defg-hij", title: "Morning works" };
  paddockAlerts.raise({ kind: "invited", meeting, from: { id: ann, name: "Ann Archer" }, to: [{ id: ben, name: "Ben Bishop" }] });
  const [ring] = paddockAlerts.raise({ kind: "ring", meeting: { ...meeting, id: "f7777777-7777-4777-8777-777777777777" }, from: { id: ann, name: "Ann Archer" }, to: [{ id: cat, name: "Cat Carter" }] });
  ring.expiresAt = 0;
  paddockAlerts.sweepAlerts();
  await notifySettled();
  assert.deepEqual((await alertsOf(ben, "call")).map((a) => [a.chat_title, a.body]), [["Meeting invitation", "Ann Archer invited you to Morning works"]]);
  assert.deepEqual((await alertsOf(cat, "call")).map((a) => a.chat_title), ["Missed video call"]);
});

test("Stayblz news: a published post reaches every active member's bell once; drafts and old posts don't", async () => {
  await db.query("delete from chat_alerts where kind='news'");
  await call(ben, "/api/notifications/settings", { body: { categories: { news: "all" } } });
  pushed.length = 0;
  const post = { id: "f8888888-8888-4888-8888-888888888888", slug: "big-news", title: "Big news", summary: "Alerts everywhere.", status: "published", publishedAt: new Date().toISOString() };
  assert.equal(announceUpdate(post), true);
  assert.equal(announceUpdate(post), true);
  assert.equal(announceUpdate({ ...post, id: "f9999999-9999-4999-8999-999999999999", status: "draft" }), false);
  assert.equal(announceUpdate({ ...post, id: "f9999999-9999-4999-8999-999999999999", publishedAt: "2026-01-01T00:00:00Z" }), false);
  await notifySettled();
  for (const id of [ann, ben, cat, dan]) assert.equal((await alertsOf(id, "news")).length, 1, id);
  assert.equal((await alertsOf(eve, "news")).length, 0);
  // News defaults on, so subscribed members who have not turned it off get the device alert.
  const newsPush = pushed.map((p) => p.endpoint);
  for (const id of [ben, cat, dan]) assert.ok(newsPush.includes(device(id)), id);
  assert.equal(newsPush.includes(device(eve)), false);
  assert.equal(pushesTo(ben)[0].url, "/updates/big-news");
});

test("/api/status says whether phone and computer alerts are on", async () => {
  let r = await call(null, "/api/status");
  assert.equal(r.data.pushAlerts, "on");
  const saved = process.env.PUSH_VAPID_PRIVATE_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  r = await call(null, "/api/status");
  assert.equal(r.data.pushAlerts, "off");
  process.env.PUSH_VAPID_PRIVATE_KEY = saved;
});
