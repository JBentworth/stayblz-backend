const { test } = require("node:test");
const assert = require("node:assert/strict");
const { planTvAlert, quietUntil, bundleLine, streamMoments, tvLink, tvAlertRef } = require("../dist/lib/tvAlerts");

const zone = "America/Denver";

test("quiet hours hold alerts until 7am, except a live alert the person opted into", () => {
  const night = new Date("2026-12-13T05:30:00.000Z"); // 10:30pm Denver (MST)
  const quiet = quietUntil(night, zone);
  assert.ok(quiet);
  assert.equal(quietUntil(new Date("2026-12-13T18:00:00.000Z"), zone), null);
  assert.deepEqual(
    planTvAlert({ enabled: true, now: night, timeZone: zone, liveDuringQuiet: false, alertType: "replay", alreadyThisHour: false }),
    { action: "queue", sendAfter: quiet.toISOString() },
  );
  assert.equal(
    planTvAlert({ enabled: true, now: night, timeZone: zone, liveDuringQuiet: true, alertType: "live", alreadyThisHour: false }).action,
    "send",
  );
  assert.equal(
    planTvAlert({ enabled: false, now: night, timeZone: zone, liveDuringQuiet: true, alertType: "live", alreadyThisHour: false }).action,
    "skip",
  );
  assert.equal(
    planTvAlert({ enabled: true, now: night, timeZone: zone, liveDuringQuiet: true, alertType: "live", alreadyThisHour: true }).action,
    "skip",
  );
});

test("a stream heads-up is 15 minutes out, and workouts bundle", () => {
  const start = new Date("2026-12-13T20:00:00.000Z");
  assert.deepEqual(streamMoments(start, new Date("2026-12-13T19:50:00.000Z"), true), ["stream_heads_up"]);
  assert.deepEqual(streamMoments(start, new Date("2026-12-13T20:00:00.000Z"), true), ["stream_start"]);
  assert.deepEqual(streamMoments(start, new Date("2026-12-13T19:50:00.000Z"), false), []);
  assert.equal(bundleLine(3, "workouts", "Los Alamitos"), "3 new workouts from Los Alamitos");
  assert.equal(bundleLine(1, "workouts", "Los Alamitos"), null);
  assert.equal(tvLink("live"), "/tv?tab=live");
  assert.equal(tvLink("workouts", "abc"), "/tv/workouts/abc");
  assert.match(tvAlertRef("horse", "abc", start), /^tv:horse:abc:2026-12-13T20$/);
});

const { before, after } = require("node:test");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_TV_ALERTS;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { offerTvAlert, offerConfirmedWorkout, flushQueuedTvAlerts } = require("../dist/lib/tvAlertSend");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, method = "GET", body) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("members subscribe, and a confirmed workout alerts once while a suggestion does not", async () => {
  assert.equal((await fetch(origin + "/api/tv/alerts/mine")).status, 401);
  const created = await call("/api/tv/alerts", "POST", { targetType: "horse", targetId: "horse-1" });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const mine = await call("/api/tv/alerts/mine");
  assert.equal(mine.data.subscriptions.length, 1);
  assert.equal(mine.data.preferences.timezone, "America/Denver");
  const now = new Date();
  assert.equal(await offerConfirmedWorkout({ horseId: "horse-1", horseName: "Jes Golden", clipId: "clip-1", track: "Los Alamitos", count: 3 }), 1);
  const rows = await database.db.query("select alert_type, body, link, status from tv_alert_deliveries where user_id=$1", [ann]);
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].body, "3 new workouts from Los Alamitos");
  assert.equal(rows.rows[0].link, "/tv?tab=workouts");
  assert.equal(rows.rows[0].status, "sent");
  const again = await offerTvAlert({
    userId: ann, alertType: "workout", targetType: "horse", targetId: "horse-1",
    title: "New workout", body: "again", link: "/tv?tab=workouts",
  }, { send: async () => {} }, now);
  assert.equal(again, "skipped");
  const opened = await call("/api/tv/alerts/opened", "POST", { id: (await database.db.query("select id from tv_alert_deliveries where user_id=$1", [ann])).rows[0].id });
  assert.equal(opened.status, 200);
  assert.equal(opened.data.alert.status, "opened");
  process.env.FEATURE_TV_ALERTS = "off";
  assert.equal((await call("/api/tv/alerts/mine")).status, 404);
  delete process.env.FEATURE_TV_ALERTS;
  const removed = await call("/api/tv/alerts", "DELETE", { targetType: "horse", targetId: "horse-1" });
  assert.equal(removed.status, 200);
  assert.equal((await call("/api/tv/alerts/mine")).data.subscriptions.length, 0);
  assert.equal(await flushQueuedTvAlerts(now), 0);
});
