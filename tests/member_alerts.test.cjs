// "New member joined" alerts (boss, 2026-11-29): confirming a sign-up tells every active admin and superadmin once
// (202611300001_member_joined_alerts.sql + lib/memberAlerts.ts). The email provider is a stub: nothing is sent.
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
const { identity } = require("../dist/lib/identity");
const { memberAlertsSettled } = require("../dist/lib/memberAlerts");

const boss = "61111111-1111-4111-8111-111111111111"; // superadmin
const dev = "62222222-2222-4222-8222-222222222222"; // admin
const fan = "63333333-3333-4333-8333-333333333333"; // customer
const offline = "64444444-4444-4444-8444-444444444444"; // admin, suspended
const newbie = "65555555-5555-4555-8555-555555555555";
const veteran = "66666666-6666-4666-8666-666666666666";
let database, db, server, origin;
const tokens = {};

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  const people = [
    [boss, "boss", "Boss", "Owner"],
    [dev, "dev", "Rafa", "Dev"],
    [fan, "fan", "Fran", "Fan"],
    [offline, "offline", "Off", "Line"],
    [newbie, "newbie", "Nina", "New"],
    [veteran, "veteran", "Vic", "Old"],
  ];
  for (const [id, mail, first, last] of people) {
    const email = `${mail}@example.test`;
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [id, first, last]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: "member", email });
  }
  await db.query("select public.set_platform_role('boss@example.test','superadmin')");
  await db.query("select public.set_platform_role('dev@example.test','admin')");
  await db.query("select public.set_platform_role('offline@example.test','admin')");
  await db.query("update accounts set status='suspended' where id=$1", [offline]);
  await db.query("update accounts set created_at = now() - interval '60 days' where id=$1", [veteran]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

/** The email link's page sends the link's token here; the provider stub says it belongs to `id`. */
async function confirm(id, type) {
  const original = identity.client;
  const email = (await db.query("select email from accounts where id=$1", [id])).rows[0].email;
  const user = { id, email, email_confirmed_at: new Date().toISOString(), app_metadata: {}, user_metadata: {} };
  identity.client = () => ({ auth: { verifyOtp: async () => ({ data: { user, session: { access_token: "a.b.c", refresh_token: "r", expires_in: 3600 } }, error: null }) } });
  try {
    const r = await fetch(origin + "/api/auth/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tokenHash: "test-hash-at-least-16-characters", type }),
    });
    await memberAlertsSettled();
    return r.status;
  } finally {
    identity.client = original;
  }
}
const memberAlerts = async (user) =>
  (await db.query("select * from chat_alerts where user_id=$1 and kind='member' order by created_at", [user])).rows;
async function call(user, path) {
  const r = await fetch(origin + path, { headers: { Authorization: "Bearer " + tokens[user] } });
  return { status: r.status, data: await r.json() };
}

test("a confirmed sign-up alerts every active admin and superadmin once, naming the new member", async () => {
  assert.equal(await confirm(newbie, "email"), 200);
  for (const who of [boss, dev]) {
    const rows = await memberAlerts(who);
    assert.equal(rows.length, 1, who);
    assert.equal(rows[0].chat_title, "New member");
    assert.equal(rows[0].body, "Nina New just joined Stayblz.");
    assert.equal(rows[0].link, `/community/people/${newbie}`);
    assert.equal(rows[0].actor_id, newbie);
  }
  // Not customers, not suspended staff, not the new member.
  for (const who of [fan, offline, newbie]) assert.equal((await memberAlerts(who)).length, 0, who);

  // The bell shows it (newer apps), with the words and link; older apps' lists leave it out.
  const bell = await call(dev, "/api/notifications/alerts?racing=1");
  assert.equal(bell.status, 200);
  const item = bell.data.items.find((a) => a.kind === "member");
  assert.deepEqual([item.title, item.body, item.link, item.read], ["New member", "Nina New just joined Stayblz.", `/community/people/${newbie}`, false]);
  const old = await call(dev, "/api/notifications/alerts");
  assert.equal(old.data.items.some((a) => a.kind === "member"), false);

  // Opening the link again (or another confirm) never sends it twice.
  assert.equal(await confirm(newbie, "signup"), 200);
  assert.equal((await memberAlerts(boss)).length, 1);
});

test("password resets, email changes and older accounts never count as new members", async () => {
  assert.equal(await confirm(fan, "recovery"), 200);
  assert.equal(await confirm(fan, "email_change"), 200);
  assert.equal((await memberAlerts(boss)).filter((a) => a.actor_id === fan).length, 0);
  // An account made two months ago that confirms some other link isn't "new".
  assert.equal(await confirm(veteran, "email"), 200);
  assert.equal((await memberAlerts(boss)).filter((a) => a.actor_id === veteran).length, 0);
  // An invited person accepting is new.
  await db.query("delete from member_join_alerts where account_id=$1", [fan]);
  assert.equal(await confirm(fan, "invite"), 200);
  assert.equal((await memberAlerts(dev)).filter((a) => a.actor_id === fan).length, 1);
});

test("the alert table and function stay closed to browsers", async () => {
  const grants = await db.query(
    "select grantee from information_schema.role_table_grants where table_name='member_join_alerts' and grantee in ('anon','authenticated')",
  );
  assert.equal(grants.rows.length, 0);
  const rls = await db.query("select relrowsecurity from pg_class where relname='member_join_alerts'");
  assert.equal(rls.rows[0].relrowsecurity, true);
  for (const role of ["anon", "authenticated"]) {
    const can = await db.query("select has_function_privilege($1, 'public.member_joined_alert(uuid)', 'execute') as ok", [role]);
    assert.equal(can.rows[0].ok, false, role);
  }
});
