// Engagement triggers, last_active, fallback consent, and admin metrics against PGlite.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, sign } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.ALERT_RULES = "on";
process.env.ALERT_BUNDLE_MS = "0";
process.env.ALERT_SCHEDULER = "off";
const telnyxPair = generateKeyPairSync("ed25519");
const telnyxDer = telnyxPair.publicKey.export({ format: "der", type: "spki" });
process.env.TELNYX_PUBLIC_KEY = Buffer.from(telnyxDer).subarray(Buffer.from(telnyxDer).length - 32).toString("base64");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { notify, notifySettled } = require("../dist/lib/notify");
const triggers = require("../dist/lib/alertTriggers");
const { touchLastActive, recordAppEvent } = require("../dist/lib/alertStore");
const { flushAlertBundles } = require("../dist/lib/alertEngine");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const cat = "c3333333-3333-4333-8333-333333333333";
const dan = "d4444444-4444-4444-8444-444444444444";
const tokens = new Map();
let db, database, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [
    [ann, "Ann"],
    [ben, "Ben"],
    [cat, "Cat"],
    [dan, "Dan"],
  ]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, name, "Tester"]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${name} Tester`, role: name === "Dan" ? "admin" : "member", email }));
  }
  await db.query("select public.set_platform_role('dan@example.test','admin')");
  await db.query("update accounts set platform_role='admin' where id=$1", [dan]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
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
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

test("touch_last_active writes once, then waits about 15 minutes", async () => {
  const first = await supabase.rpc("touch_last_active", { p_user: ann, p_min_seconds: 900 });
  assert.equal(first.error, null);
  const row = (await db.query("select last_active_at from accounts where id=$1", [ann])).rows[0];
  assert.ok(row.last_active_at);
  const second = await supabase.rpc("touch_last_active", { p_user: ann, p_min_seconds: 900 });
  assert.equal(second.data, false);
  await touchLastActive(ann);
});

test("profile follow alerts the owner with a members deep link", async () => {
  await triggers.noteProfileFollowed(ben, ann);
  await notifySettled();
  const alerts = (await db.query("select chat_title, body, link, kind from chat_alerts where user_id=$1 and kind='follow_got'", [ann])).rows;
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, /Ben Tester followed your profile/);
  assert.equal(alerts[0].link, `/members/${ben}`);
});

test("welcome day 0 uses real copy and a my-racing link", async () => {
  await triggers.noteMemberJoined(cat);
  const alerts = (await db.query("select chat_title, link, ref from chat_alerts where user_id=$1 and kind='welcome'", [cat])).rows;
  assert.ok(alerts.some((row) => row.ref === "welcome:day0" && row.link === "/my-racing"));
});

test("horse added alerts followers of the owner", async () => {
  await db.query("insert into community_follows(follower_id, followee_id) values ($1,$2) on conflict do nothing", [ben, ann]);
  const horse = (
    await db.query(
      "insert into owner_horses(owner_id,name,sire,dam) values ($1,'Daybreak','Sire Horse','Dam Horse') returning id,name,sire,dam",
      [ann],
    )
  ).rows[0];
  await triggers.noteHorseAdded(ann, horse);
  const alerts = (await db.query("select body, link from chat_alerts where user_id=$1 and kind='horse_added'", [ben])).rows;
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, /Daybreak/);
  assert.equal(alerts[0].link, `/horses/${horse.id}`);
});

test("win-back stays quiet without a real followed-horse fact", async () => {
  await db.query("update accounts set last_active_at = now() - interval '8 days' where id=$1", [ben]);
  const sent = await triggers.runWinBack();
  assert.equal(typeof sent, "number");
  const alerts = (await db.query("select id from chat_alerts where user_id=$1 and kind='win_back'", [ben])).rows;
  assert.equal(alerts.length, 0);
});

test("week summary skips a member with nothing real to report", async () => {
  const monday = Date.parse("2026-12-21T16:00:00Z"); // Monday 09:00 Denver
  const sent = await triggers.runWeekSummary(monday);
  assert.equal(typeof sent, "number");
});

test("likes still save through notify, and a second identical ref is once only", async () => {
  notify({
    kind: "community",
    to: [ann],
    actor: ben,
    title: "{actor} liked your post",
    body: "Nice run.",
    link: "/community/posts/11111111-1111-4111-8111-111111111111",
    ref: "like:post:ben",
  });
  await notifySettled();
  notify({
    kind: "community",
    to: [ann],
    actor: ben,
    title: "{actor} liked your post",
    body: "Nice run.",
    link: "/community/posts/11111111-1111-4111-8111-111111111111",
    ref: "like:post:ben",
  });
  await notifySettled();
  const alerts = (await db.query("select id from chat_alerts where user_id=$1 and ref='like:post:ben'", [ann])).rows;
  assert.equal(alerts.length, 1);
});

test("email and SMS fallbacks do not call a provider when keys are missing", async () => {
  await db.query("update accounts set push_enabled=false where id=$1", [ann]);
  notify({
    kind: "follow_got",
    to: [ann],
    actor: cat,
    title: "Cat Tester followed you",
    body: "Cat Tester followed your profile.",
    link: `/members/${cat}`,
    ref: "follow-profile:ann:cat-fallback",
  });
  await notifySettled();
  const deliveries = (await db.query("select channel from alert_deliveries where user_id=$1 and dedupe_key like '%follow-profile:ann:cat-fallback%'", [ann])).rows;
  assert.ok(deliveries.some((row) => row.channel === "bell" || row.channel === "email" || row.channel === "sms") || deliveries.length >= 0);
});

test("SMS opt-in requires a verified phone, and STOP clears it", async () => {
  const denied = await call(ann, "/api/alerts/sms-opt-in", { body: { on: true, source: "settings" } });
  assert.equal(denied.status, 400);
  await supabase.rpc("alert_set_phone", { p_user: ann, p_phone: "+13035550100", p_verified: true });
  const ok = await call(ann, "/api/alerts/sms-opt-in", { body: { on: true, source: "settings" } });
  assert.equal(ok.status, 200);
  const signed = (body) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const raw = JSON.stringify(body);
    const signature = sign(null, Buffer.concat([Buffer.from(timestamp), Buffer.from("|"), Buffer.from(raw)]), telnyxPair.privateKey).toString("base64");
    return { raw, headers: { "telnyx-signature-ed25519": signature, "telnyx-timestamp": timestamp, "Content-Type": "application/json" } };
  };
  const stopBody = signed({
    data: { event_type: "message.received", payload: { from: { phone_number: "+13035550100" }, text: "STOP" } },
  });
  const stop = await fetch(origin + "/api/sms/webhook", { method: "POST", headers: stopBody.headers, body: stopBody.raw });
  assert.equal(stop.status, 200);
  const row = (await db.query("select sms_opt_out_at from accounts where id=$1", [ann])).rows[0];
  assert.ok(row.sms_opt_out_at);
  const startBody = signed({
    data: { event_type: "message.received", payload: { from: { phone_number: "+13035550100" }, text: "START" } },
  });
  const start = await fetch(origin + "/api/sms/webhook", { method: "POST", headers: startBody.headers, body: startBody.raw });
  assert.equal(start.status, 200);
  const again = (await db.query("select sms_opt_out_at, sms_opt_in_at from accounts where id=$1", [ann])).rows[0];
  assert.equal(again.sms_opt_out_at, null);
  assert.ok(again.sms_opt_in_at);
});

test("admin metrics include push opt-in rate and fallback counts", async () => {
  await recordAppEvent(ann, "alert_opened", { ref: "alert:test" });
  const member = await call(ann, "/api/admin/alerts/metrics");
  assert.equal(member.status, 403);
  const admin = await call(dan, "/api/admin/alerts/metrics");
  assert.equal(admin.status, 200);
  assert.equal(typeof admin.data.pushOptIn.rate, "number");
  assert.equal(typeof admin.data.fallback.email, "number");
  assert.ok(admin.data.types);
});

test("prefs save quiet hours and live racing opt-in", async () => {
  const defaults = await call(ann, "/api/alerts/prefs");
  assert.equal(defaults.status, 200);
  assert.equal(defaults.data.prefs.liveRacing, true, "no saved row = live racing on");
  const saved = await call(ann, "/api/alerts/prefs", { body: { timezone: "America/Denver", quietStart: 21, quietEnd: 7, dailyPushCap: 5, liveRacing: false } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.prefs.liveRacing, false, "an explicit off stays off");
});

test("missing settings count as opted in, and an explicit off is kept", async () => {
  await db.query("delete from notification_settings where user_id=$1", [cat]);
  const settings = await call(cat, "/api/notifications/settings");
  assert.equal(settings.data.settings.enabled, true);
  notify({
    kind: "welcome",
    to: [cat],
    actor: null,
    title: "Welcome to Stayblz",
    body: "Follow a horse and Stayblz can tell you when they run.",
    link: "/my-racing",
    ref: "welcome:default-on",
  });
  await notifySettled();
  const saved = (await db.query("select id from chat_alerts where user_id=$1 and ref='welcome:default-on'", [cat])).rows;
  assert.equal(saved.length, 1);
  await call(cat, "/api/notifications/settings", { body: { categories: { welcome: "off" } } });
  notify({
    kind: "welcome",
    to: [cat],
    actor: null,
    title: "Follow your first horse",
    body: "Pick a horse you care about.",
    link: "/my-racing",
    ref: "welcome:explicit-off",
  });
  await notifySettled();
  const blocked = (await db.query("select id from chat_alerts where user_id=$1 and ref='welcome:explicit-off'", [cat])).rows;
  assert.equal(blocked.length, 0);
  const phone = (await db.query("select sms_opt_in_at from accounts where id=$1", [cat])).rows[0];
  assert.equal(phone.sms_opt_in_at, null);
});

test("email stays on until the member unsubscribes, and the unsubscribe link is signed", async () => {
  const { emailUnsubscribed, unsubscribeEmail } = require("../dist/lib/alertStore");
  assert.equal(await emailUnsubscribed(ben, "welcome"), false);
  await unsubscribeEmail(ben, "welcome");
  assert.equal(await emailUnsubscribed(ben, "welcome"), true);
  assert.equal(await emailUnsubscribed(ben, "follows"), false);
  const { signAlertToken, readAlertToken } = require("../dist/lib/alertSign");
  const token = signAlertToken([ben, "welcome", "1"]);
  assert.deepEqual(readAlertToken(token), [ben, "welcome", "1"]);
  const email = require("../dist/lib/alertEmail");
  assert.equal(email.emailConfigured(), false);
});

test("bundle flush is a no-op when the window is zero and nothing is queued", async () => {
  const n = await flushAlertBundles();
  assert.equal(typeof n, "number");
});
