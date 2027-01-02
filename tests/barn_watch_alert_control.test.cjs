const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";
process.env.ESCALATION_SECONDS = "30";
delete process.env.FEATURE_BARN_WATCH;
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const barnWatch = require("../dist/lib/barnWatch");
const barnWatchCalls = require("../dist/lib/barnWatchCalls");
const barnWatchMonitor = require("../dist/lib/barnWatchMonitor");
const barnWatchDevices = require("../dist/lib/barnWatchDevices");
const barnWatchIngest = require("../dist/lib/barnWatchIngest");
const barnWatchEscalation = require("../dist/lib/barnWatchEscalation");
const barnWatchWatchdog = require("../dist/lib/barnWatchWatchdog");
const barnWatchPush = require("../dist/lib/barnWatchPush");
const barnWatchFeedback = require("../dist/lib/barnWatchFeedback");
const barnWatchAlertControl = require("../dist/lib/barnWatchAlertControl");
const barnWatchEventStore = require("../dist/lib/barnWatchEventStore");
const webpush = require("web-push");
const { randomUUID } = require("node:crypto");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";
const stranger = "d4444444-4444-4444-8444-444444444444";
const viewer = "e5555555-5555-4555-8555-555555555555";
const admin = "f6666666-6666-4666-8666-666666666666";

let database, db, server, origin, barnId;
let ownerToken, managerToken, memberToken, strangerToken, viewerToken, adminToken;
const tokens = [];
let clock = Date.parse("2027-01-01T15:00:00.000Z");
let eventSeq = 0;

async function resetAll() {
  await barnWatch.resetBarnWatchState();
  barnWatchCalls.resetBarnWatchCalls();
  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchDevices.resetBarnWatchDevices();
  barnWatchIngest.resetBarnWatchIngest();
  barnWatchEscalation.resetBarnWatchEscalation();
  barnWatchWatchdog.resetBarnWatchWatchdog();
  barnWatchPush.resetBarnWatchPush();
  barnWatchFeedback.resetBarnWatchFeedback();
  barnWatchAlertControl.resetBarnWatchAlertControl();
  barnWatchAlertControl.setBarnWatchAlertNow(() => clock);
}

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await resetAll();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner-control@example.test"],
    [manager, "manager-control@example.test"],
    [member, "member-control@example.test"],
    [stranger, "stranger-control@example.test"],
    [viewer, "viewer-control@example.test"],
    [admin, "admin-control@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch' where id=$1", [id, email, email.split("@")[0]]);
  }
  await db.query("update accounts set platform_role='admin' where id=$1", [admin]);
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($1,$4,'Member','member')",
    [barnId, owner, manager, member],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner-control@example.test", displayName: "Owner", role: "member", email: "owner-control@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager-control@example.test", displayName: "Manager", role: "member", email: "manager-control@example.test" });
  memberToken = auth.createSession({ id: member, username: "member-control@example.test", displayName: "Member", role: "member", email: "member-control@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger-control@example.test", displayName: "Stranger", role: "member", email: "stranger-control@example.test" });
  viewerToken = auth.createSession({ id: viewer, username: "viewer-control@example.test", displayName: "Viewer", role: "member", email: "viewer-control@example.test" });
  adminToken = auth.createSession({ id: admin, username: "admin-control@example.test", displayName: "Admin", role: "admin", email: "admin-control@example.test" });
  tokens.push(ownerToken, managerToken, memberToken, strangerToken, viewerToken, adminToken);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const token of tokens) auth.destroySession(token);
  delete process.env.FEATURE_BARN_WATCH;
  delete process.env.FEATURE_BARN_WATCH_CALLS;
  delete process.env.BARN_CAMERAS_JSON;
  delete process.env.BARN_WATCH_DEVICE_KEYS_JSON;
  delete process.env.BARN_WATCH_VIEWERS_JSON;
  delete process.env.ESCALATION_SECONDS;
  barnWatchEscalation.useBarnWatchEscalationFetch(null);
  barnWatchCalls.useBarnWatchCallFetch(null);
  await resetAll();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", token, body, headers } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers,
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
  return { status: response.status, data, text };
}

async function arm() {
  process.env.FEATURE_BARN_WATCH = "on";
  clock = Date.parse("2027-01-01T15:00:00.000Z");
  eventSeq = 0;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const saved = await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
}

async function postEvent({ type, severity, camera = "stall-1", ts, snapshot } = {}) {
  eventSeq += 1;
  const at = ts ?? new Date(Date.parse("2027-01-01T16:00:00.000Z") + eventSeq * 1000).toISOString();
  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: `evt-control-${eventSeq}-${type}-${severity}`, ts: at, camera, type, severity, details: {}, ...(snapshot ? { snapshot } : {}) },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  return posted;
}

async function noticeCount() {
  return (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows.length;
}

test("migration 017 files exist and grant service_role", () => {
  assert.equal(fs.existsSync("migrations/202701090017_barn_watch_alert_control.sql"), true);
  assert.equal(fs.existsSync("migrations/202701090017_barn_watch_alert_control.down.sql"), true);
  assert.equal(fs.existsSync("db/apply-requests/202701090017_barn_watch_alert_control.apply"), true);
  const sql = fs.readFileSync("migrations/202701090017_barn_watch_alert_control.sql", "utf8");
  assert.match(sql, /grant select, insert, update, delete on public\.barn_watch_camera_pauses to service_role/);
  assert.match(sql, /notify pgrst, 'reload schema'/);
});

test("migration 024 files exist and grant service_role", () => {
  assert.equal(fs.existsSync("migrations/202701090024_barn_watch_alert_notes.sql"), true);
  assert.equal(fs.existsSync("migrations/202701090024_barn_watch_alert_notes.down.sql"), true);
  assert.equal(fs.existsSync("db/apply-requests/202701090024_barn_watch_alert_notes.apply"), true);
  const sql = fs.readFileSync("migrations/202701090024_barn_watch_alert_notes.sql", "utf8");
  assert.match(sql, /add column if not exists action text/);
  assert.match(sql, /alter column reason drop not null/);
  assert.match(sql, /char_length\(note\) <= 500/);
  assert.match(sql, /grant select, insert, update, delete on public\.barn_watch_alert_labels to service_role/);
  assert.match(sql, /notify pgrst, 'reload schema'/);
  const down = fs.readFileSync("migrations/202701090024_barn_watch_alert_notes.down.sql", "utf8");
  assert.equal(/\bdelete\b/i.test(down), false);
  assert.match(down, /drop column if exists snapshot_ref/);
  assert.match(down, /drop column if exists action/);
  assert.match(down, /drop constraint if exists barn_watch_alert_labels_action_check/);
});

test("migration 022 files exist and grant service_role", () => {
  assert.equal(fs.existsSync("migrations/202701090022_barn_watch_alert_labels.sql"), true);
  assert.equal(fs.existsSync("migrations/202701090022_barn_watch_alert_labels.down.sql"), true);
  assert.equal(fs.existsSync("db/apply-requests/202701090022_barn_watch_alert_labels.apply"), true);
  const sql = fs.readFileSync("migrations/202701090022_barn_watch_alert_labels.sql", "utf8");
  assert.match(sql, /create table if not exists public\.barn_watch_alert_labels/);
  assert.match(sql, /grant select, insert, update, delete on public\.barn_watch_alert_labels to service_role/);
  assert.match(sql, /notify pgrst, 'reload schema'/);
});

test("first normal tap quiets later non-critical events of that camera and type", async () => {
  await arm();
  const first = await postEvent({ type: "restless", severity: "warning" });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const before = await noticeCount();
  const tapped = await call(`/api/barn-watch/${barnId}/alerts/${first.data.eventId}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "normal" },
  });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  assert.equal(tapped.data.action, "normal");
  assert.equal(tapped.data.acknowledged, true);
  assert.equal(Boolean(tapped.data.quietUntil), true);
  const later = await postEvent({ type: "restless", severity: "warning" });
  assert.equal(later.status, 200, JSON.stringify(later.data));
  assert.equal(later.data.suppressedReason, "quieted");
  assert.equal(await noticeCount(), before);
  const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  const row = history.data.find((event) => event.id === later.data.eventId);
  assert.equal(row.suppressedReason, "quieted");
  const active = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(active.data.some((event) => event.id === later.data.eventId), false);
  const acted = history.data.find((event) => event.id === first.data.eventId);
  assert.equal(acted.action, "normal");
  assert.equal(acted.actionBy, member);
  assert.equal(Boolean(acted.actionAt), true);
  const feedback = await db.query("select label, reason from barn_watch_event_feedback where event_id=$1", [first.data.eventId]);
  assert.equal(feedback.rows[0].label, "false_alarm");
  assert.equal(feedback.rows[0].reason, "chores");
  const audit = await db.query("select action from barn_watch_alert_actions where event_id=$1", [first.data.eventId]);
  assert.equal(audit.rows.some((row) => row.action === "normal"), true);
});

test("normal taps extend the quiet window 60m to 2h to 4h and cap at 8h", async () => {
  await arm();
  const first = await postEvent({ type: "up_down", severity: "warning" });
  const tap1 = await call(`/api/barn-watch/${barnId}/alerts/${first.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal" },
  });
  assert.equal(Date.parse(tap1.data.quietUntil) - clock, 60 * 60 * 1000);
  clock += 5 * 60 * 1000;
  const second = await postEvent({ type: "up_down", severity: "warning" });
  const tap2 = await call(`/api/barn-watch/${barnId}/alerts/${second.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal" },
  });
  assert.equal(Date.parse(tap2.data.quietUntil) - clock, 2 * 60 * 60 * 1000);
  clock += 5 * 60 * 1000;
  const third = await postEvent({ type: "up_down", severity: "warning" });
  const tap3 = await call(`/api/barn-watch/${barnId}/alerts/${third.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal" },
  });
  assert.equal(Date.parse(tap3.data.quietUntil) - clock, 4 * 60 * 60 * 1000);
  clock += 5 * 60 * 1000;
  const fourth = await postEvent({ type: "up_down", severity: "warning" });
  const tap4 = await call(`/api/barn-watch/${barnId}/alerts/${fourth.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal" },
  });
  assert.equal(Date.parse(tap4.data.quietUntil) - clock, 8 * 60 * 60 * 1000);
  clock += 5 * 60 * 1000;
  const fifth = await postEvent({ type: "up_down", severity: "warning" });
  const tap5 = await call(`/api/barn-watch/${barnId}/alerts/${fifth.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal" },
  });
  assert.equal(Date.parse(tap5.data.quietUntil) - clock, 8 * 60 * 60 * 1000);
  const stored = await db.query(
    "select tap_count from barn_watch_quiet_windows where stable_id=$1 and camera_id=$2 and event_type=$3",
    [barnId, "stall-1", "up_down"],
  );
  assert.equal(stored.rows[0].tap_count, 5);
});

test("critical events are never quieted", async () => {
  await arm();
  const first = await postEvent({ type: "restless", severity: "warning" });
  await call(`/api/barn-watch/${barnId}/alerts/${first.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal" },
  });
  const before = await noticeCount();
  const critical = await postEvent({ type: "restless", severity: "critical" });
  assert.equal(critical.status, 200, JSON.stringify(critical.data));
  assert.equal(critical.data.suppressedReason, null);
  assert.equal(await noticeCount() > before, true);
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(critical.data.eventId)), true);
});

test("stall pause expires, hides restless and up_down, and never pauses offline", async () => {
  await arm();
  const paused = await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, {
    method: "POST",
    token: managerToken,
    body: { minutes: 15 },
  });
  assert.equal(paused.status, 200, JSON.stringify(paused.data));
  assert.equal(paused.data.pausedBy, manager);
  const monitoring = await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { token: ownerToken });
  assert.equal(monitoring.data.pausedUntil, paused.data.pausedUntil);
  assert.equal(monitoring.data.pausedBy, manager);
  const cameras = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(cameras.data[0].pausedUntil, paused.data.pausedUntil);
  const before = await noticeCount();
  eventSeq += 1;
  const pausedBatch = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: [
      { id: `evt-control-${eventSeq}-restless-warning`, ts: new Date(Date.parse("2027-01-01T16:00:00.000Z") + eventSeq * 1000).toISOString(), camera: "stall-1", type: "restless", severity: "warning", details: {} },
      { id: `evt-control-${eventSeq}-up_down-warning`, ts: new Date(Date.parse("2027-01-01T16:00:00.000Z") + (eventSeq + 1) * 1000).toISOString(), camera: "stall-1", type: "up_down", severity: "warning", details: {} },
    ],
  });
  eventSeq += 1;
  assert.equal(pausedBatch.status, 200, JSON.stringify(pausedBatch.data));
  const restless = { data: pausedBatch.data.results[0] };
  const upDown = { data: pausedBatch.data.results[1] };
  assert.equal(restless.data.suppressedReason, "paused");
  assert.equal(upDown.data.suppressedReason, "paused");
  assert.equal(await noticeCount(), before);
  const offline = await postEvent({ type: "no_video", severity: "critical" });
  assert.equal(offline.data.suppressedReason, null);
  assert.equal(await noticeCount() > before, true);
  clock += 16 * 60 * 1000;
  const after = await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { token: ownerToken });
  assert.equal(after.data.pausedUntil, null);
  const resumed = await postEvent({ type: "restless", severity: "warning" });
  assert.equal(resumed.data.suppressedReason, null);
});

async function armPauseTelnyx() {
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    return new Response(JSON.stringify({ data: { id: "msg-" + placed.length, call_control_id: "cc-" + placed.length } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  return placed;
}

async function pauseCamera() {
  const paused = await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, {
    method: "POST",
    token: ownerToken,
    body: { minutes: 30 },
  });
  assert.equal(paused.status, 200, JSON.stringify(paused.data));
  assert.equal(Boolean(paused.data.pausedUntil), true);
}

async function clearPushDevices() {
  await db.query("delete from push_subscriptions");
  barnWatchPush.resetBarnWatchPush();
}

async function subscribePush(token, endpoint) {
  const saved = await call("/api/notifications/push/subscribe", {
    method: "POST",
    token,
    body: { endpoint, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
}

function enableVapid() {
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
}

test("critical down_long during a cleaning pause sends one push and no SMS or call", async () => {
  await arm();
  enableVapid();
  await clearPushDevices();
  const placed = await armPauseTelnyx();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [manager, "+15555550101"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [member, "+15555550102"]);
  await subscribePush(ownerToken, "https://fcm.googleapis.com/fcm/send/pause-owner");
  await subscribePush(managerToken, "https://fcm.googleapis.com/fcm/send/pause-manager");
  await subscribePush(memberToken, "https://fcm.googleapis.com/fcm/send/pause-member");
  const pushed = [];
  const originalSend = barnWatchPush.barnWatchPushSender.send;
  barnWatchPush.barnWatchPushSender.send = async (target, payload) => {
    pushed.push({ endpoint: target.endpoint, payload: JSON.parse(payload) });
  };
  try {
    await pauseCamera();
    const down = await postEvent({ type: "down_long", severity: "critical" });
    assert.equal(down.status, 200, JSON.stringify(down.data));
    const event = barnWatch.barnWatchEventById(down.data.eventId);
    assert.match(String(event.title || ""), /during cleaning pause/);
    assert.equal(barnWatchEscalation.stagedEscalation(down.data.eventId), null);
    await sleep(50);
    assert.equal(pushed.length >= 3, true);
    assert.equal(pushed.every((row) => String(row.payload.body || "").includes("during cleaning pause")), true);
    assert.equal(placed.some((row) => row.url.endsWith("/v2/messages")), false);
    assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), false);
    const attempts = barnWatchEscalation.attemptsForEvent(barnId, down.data.eventId);
    assert.equal(attempts.some((row) => row.channel === "sms" || row.channel === "call" || row.channel === "in_app"), false);
    assert.equal(attempts.filter((row) => row.channel === "push" && row.status === "sent").length, 3);
  } finally {
    barnWatchPush.barnWatchPushSender.send = originalSend;
    delete process.env.PUSH_VAPID_PUBLIC_KEY;
    delete process.env.PUSH_VAPID_PRIVATE_KEY;
  }
});

test("paused down_long sends one SMS and no call when push is disabled", async () => {
  await arm();
  enableVapid();
  await clearPushDevices();
  const placed = await armPauseTelnyx();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [manager, "+15555550101"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [member, "+15555550102"]);
  assert.equal((await call(`/api/barns/${barnId}/watch-alerts/me`, {
    method: "PUT",
    token: ownerToken,
    body: { inApp: true, push: false, sms: true, email: true, call: true },
  })).status, 200);
  await subscribePush(managerToken, "https://fcm.googleapis.com/fcm/send/pause-manager-on");
  await subscribePush(memberToken, "https://fcm.googleapis.com/fcm/send/pause-member-on");
  const originalSend = barnWatchPush.barnWatchPushSender.send;
  barnWatchPush.barnWatchPushSender.send = async () => undefined;
  try {
    await pauseCamera();
    const down = await postEvent({ type: "down_long", severity: "critical" });
    assert.equal(down.status, 200, JSON.stringify(down.data));
    assert.equal(barnWatchEscalation.stagedEscalation(down.data.eventId), null);
    await sleep(50);
    const sms = placed.filter((row) => row.url.endsWith("/v2/messages"));
    assert.equal(sms.length, 1);
    assert.equal(sms[0].body.to, "+15555550100");
    assert.match(String(sms[0].body.text || ""), /during cleaning pause/);
    assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), false);
    const attempts = barnWatchEscalation.attemptsForEvent(barnId, down.data.eventId);
    assert.equal(attempts.some((row) => row.channel === "sms" && row.recipientUserId === owner && row.status === "sent"), true);
    assert.equal(attempts.some((row) => row.channel === "push" && row.recipientUserId === owner && row.status === "alerts_off"), true);
    assert.equal(attempts.some((row) => row.channel === "sms" && row.recipientUserId === manager), false);
    assert.equal(attempts.some((row) => row.channel === "push" && row.recipientUserId === manager && row.status === "sent"), true);
    assert.equal(attempts.some((row) => row.channel === "call"), false);
  } finally {
    barnWatchPush.barnWatchPushSender.send = originalSend;
    delete process.env.PUSH_VAPID_PUBLIC_KEY;
    delete process.env.PUSH_VAPID_PRIVATE_KEY;
  }
});

test("paused down_long sends one SMS and no call when the recipient has no push device", async () => {
  await arm();
  enableVapid();
  await clearPushDevices();
  const placed = await armPauseTelnyx();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [manager, "+15555550101"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [member, "+15555550102"]);
  await subscribePush(managerToken, "https://fcm.googleapis.com/fcm/send/pause-manager-device");
  await subscribePush(memberToken, "https://fcm.googleapis.com/fcm/send/pause-member-device");
  const originalSend = barnWatchPush.barnWatchPushSender.send;
  barnWatchPush.barnWatchPushSender.send = async () => undefined;
  try {
    await pauseCamera();
    const down = await postEvent({ type: "down_long", severity: "critical" });
    assert.equal(down.status, 200, JSON.stringify(down.data));
    assert.equal(barnWatchEscalation.stagedEscalation(down.data.eventId), null);
    await sleep(50);
    const sms = placed.filter((row) => row.url.endsWith("/v2/messages"));
    assert.equal(sms.length, 1);
    assert.equal(sms[0].body.to, "+15555550100");
    assert.match(String(sms[0].body.text || ""), /during cleaning pause/);
    assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), false);
    const attempts = barnWatchEscalation.attemptsForEvent(barnId, down.data.eventId);
    assert.equal(attempts.some((row) => row.channel === "push" && row.recipientUserId === owner && row.status === "no_subscription"), true);
    assert.equal(attempts.some((row) => row.channel === "sms" && row.recipientUserId === owner && row.status === "sent"), true);
    assert.equal(attempts.some((row) => row.channel === "sms" && (row.recipientUserId === manager || row.recipientUserId === member)), false);
    assert.equal(attempts.filter((row) => row.channel === "push" && row.status === "sent").length, 2);
    const again = await barnWatchEscalation.notifyPausePushOnly(barnWatch.barnWatchEventById(down.data.eventId), "Foaling stall");
    assert.equal(again.pausePush, true);
    assert.equal(placed.filter((row) => row.url.endsWith("/v2/messages")).length, 1);
  } finally {
    barnWatchPush.barnWatchPushSender.send = originalSend;
    delete process.env.PUSH_VAPID_PUBLIC_KEY;
    delete process.env.PUSH_VAPID_PRIVATE_KEY;
  }
});

test("non-critical restless and up_down roll up for 20 minutes", async () => {
  await arm();
  const first = await postEvent({ type: "restless", severity: "warning" });
  const before = await noticeCount();
  const second = await postEvent({ type: "restless", severity: "warning" });
  assert.equal(second.data.suppressedReason, "rolled_up");
  assert.equal(await noticeCount(), before);
  const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  const parent = history.data.find((event) => event.id === first.data.eventId);
  assert.equal(parent.rollupCount, 2);
  assert.match(parent.rollupLabel, /^x 2 since /);
  const active = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(active.data.some((event) => event.id === second.data.eventId), false);
  assert.equal(active.data.some((event) => event.id === first.data.eventId), true);
  clock += 21 * 60 * 1000;
  const third = await postEvent({ type: "restless", severity: "warning" });
  assert.equal(third.data.suppressedReason, null);
  assert.equal(await noticeCount() > before, true);
  const down = await postEvent({ type: "down_long", severity: "warning" });
  const downAgain = await postEvent({ type: "down_long", severity: "warning" });
  assert.equal(down.data.suppressedReason, null);
  assert.equal(downAgain.data.suppressedReason, null);
});

test("clear-all acknowledges open non-critical alerts and leaves critical ones", async () => {
  await arm();
  const warn = await postEvent({ type: "up_down", severity: "warning" });
  clock += 21 * 60 * 1000;
  const critical = await postEvent({ type: "down_long", severity: "critical" });
  const cleared = await call(`/api/barn-watch/${barnId}/alerts/clear-all`, {
    method: "POST",
    token: memberToken,
    body: {},
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.cleared.includes(warn.data.eventId), true);
  assert.equal(cleared.data.skippedCritical.includes(critical.data.eventId), true);
  assert.equal(Boolean(barnWatch.barnWatchEventById(warn.data.eventId).acknowledgedAt), true);
  assert.equal(barnWatch.barnWatchEventById(critical.data.eventId).acknowledgedAt, null);
});

async function storeAlertEvent(type, severity) {
  const at = new Date(clock).toISOString();
  const event = {
    id: randomUUID(),
    barnId,
    cameraId: "stall-1",
    type,
    confidence: 0.99,
    snapshotUrl: null,
    at,
    receivedAt: at,
    acknowledgedBy: null,
    acknowledgedAt: null,
    severity,
  };
  barnWatch.storeBarnWatchEvent(event);
  await barnWatchEventStore.persistBarnWatchEvent(event);
  return barnWatch.barnWatchEventById(event.id);
}

async function storeFoalingWarning(type) {
  const at = new Date(clock).toISOString();
  const event = {
    id: randomUUID(),
    barnId,
    cameraId: "stall-1",
    type,
    confidence: 0.99,
    snapshotUrl: null,
    at,
    receivedAt: at,
    acknowledgedBy: null,
    acknowledgedAt: null,
    severity: "warning",
  };
  barnWatch.storeBarnWatchEvent(event);
  await barnWatchEventStore.persistBarnWatchEvent(event);
  return barnWatch.barnWatchEventById(event.id);
}

test("foaling types stay critical at warning severity for clear-all and normal quieting", async () => {
  await arm();
  const warn = await postEvent({ type: "up_down", severity: "warning" });
  const foaling = await storeFoalingWarning("foaling");
  const suspected = await storeFoalingWarning("foaling_suspected");
  const prolonged = await storeFoalingWarning("mare_down_prolonged");
  const cleared = await call(`/api/barn-watch/${barnId}/alerts/clear-all`, {
    method: "POST",
    token: memberToken,
    body: {},
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.cleared.includes(warn.data.eventId), true);
  assert.equal(cleared.data.skippedCritical.includes(foaling.id), true);
  assert.equal(cleared.data.skippedCritical.includes(suspected.id), true);
  assert.equal(cleared.data.skippedCritical.includes(prolonged.id), true);
  assert.equal(barnWatch.barnWatchEventById(foaling.id).acknowledgedAt, null);

  const tapped = await call(`/api/barn-watch/${barnId}/alerts/${foaling.id}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal" },
  });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  assert.equal(tapped.data.quietUntil, null);
  const later = await storeFoalingWarning("foaling");
  const decision = await barnWatchAlertControl.decideBarnWatchDelivery(later);
  assert.equal(decision.notify, true);
  assert.equal(decision.suppressedReason, null);
  assert.equal(later.suppressedReason ?? null, null);
  const before = await noticeCount();
  await barnWatchEscalation.handleBarnWatchAlert(later, "Foaling stall");
  assert.equal(await noticeCount() > before, true);
});

test("alert actions and pause are barn-member only", async () => {
  await arm();
  const event = await postEvent({ type: "restless", severity: "warning" });
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, { method: "POST", body: { action: "real" } })).status, 401);
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: strangerToken,
    body: { action: "real" },
  })).status, 403);
  process.env.BARN_WATCH_VIEWERS_JSON = JSON.stringify({ [barnId]: [viewer] });
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: viewerToken,
    body: { action: "real", note: "viewer note" },
  })).status, 403);
  const viewerLabels = await db.query("select id from barn_watch_alert_labels where event_id=$1", [event.data.eventId]);
  assert.equal(viewerLabels.rows.length, 0);
  delete process.env.BARN_WATCH_VIEWERS_JSON;
  assert.equal((await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, {
    method: "POST",
    token: strangerToken,
    body: { minutes: 30 },
  })).status, 403);
  const real = await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "real" },
  });
  assert.equal(real.status, 200, JSON.stringify(real.data));
  assert.equal(real.data.action, "real");
  const feedback = await db.query("select label from barn_watch_event_feedback where event_id=$1", [event.data.eventId]);
  assert.equal(feedback.rows[0].label, "real");
});

test("pause and quiet survive a process restart", async () => {
  await arm();
  const first = await postEvent({ type: "restless", severity: "warning" });
  await call(`/api/barn-watch/${barnId}/alerts/${first.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal" },
  });
  await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, {
    method: "POST",
    token: ownerToken,
    body: { minutes: 60 },
  });
  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchAlertControl.forgetBarnWatchAlertControlMemory();
  barnWatchEscalation.forgetBarnWatchEscalationRuntime();
  const monitoring = await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { token: ownerToken });
  assert.equal(Boolean(monitoring.data.pausedUntil), true);
  const later = await postEvent({ type: "up_down", severity: "warning" });
  assert.equal(later.data.suppressedReason, "paused");
  await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, { method: "DELETE", token: ownerToken });
  const quieted = await postEvent({ type: "restless", severity: "warning" });
  assert.equal(quieted.data.suppressedReason, "quieted");
});

test("database_busy during a pause or rollup check retries, then alerts if still unreadable", async () => {
  await arm();
  await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, {
    method: "POST",
    token: ownerToken,
    body: { minutes: 30 },
  });
  barnWatchAlertControl.forgetBarnWatchAlertControlMemory();
  barnWatchAlertControl.forceBarnWatchAlertControlBusyReads(20);
  const beforePause = await noticeCount();
  const started = Date.now();
  const pausedBusy = await postEvent({ type: "restless", severity: "warning" });
  assert.equal(pausedBusy.status, 200, JSON.stringify(pausedBusy.data));
  assert.equal(pausedBusy.data.suppressedReason, null);
  assert.equal(await noticeCount() > beforePause, true);
  assert.equal(Date.now() - started >= 20, true);
  barnWatchAlertControl.forceBarnWatchAlertControlBusyReads(0);

  await arm();
  const first = await postEvent({ type: "up_down", severity: "warning" });
  assert.equal(first.data.suppressedReason, null);
  barnWatchAlertControl.forgetBarnWatchAlertControlMemory();
  barnWatchAlertControl.forceBarnWatchAlertControlBusyReads(20);
  const beforeRollup = await noticeCount();
  const rolledBusy = await postEvent({ type: "up_down", severity: "warning" });
  assert.equal(rolledBusy.data.suppressedReason, null);
  assert.equal(await noticeCount() > beforeRollup, true);
  barnWatchAlertControl.forceBarnWatchAlertControlBusyReads(0);
});

test("a failed pause read fails toward alerting", async () => {
  await arm();
  await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, {
    method: "POST",
    token: ownerToken,
    body: { minutes: 30 },
  });
  barnWatchAlertControl.forgetBarnWatchAlertControlMemory();
  barnWatchAlertControl.forceBarnWatchAlertControlReadError({
    table: "barn_watch_camera_pauses",
    code: "57014",
    message: "forced test read error",
  });
  const before = await noticeCount();
  const restless = await postEvent({ type: "restless", severity: "warning" });
  assert.equal(restless.data.suppressedReason, null);
  assert.equal(await noticeCount() > before, true);
  barnWatchAlertControl.forceBarnWatchAlertControlReadError(null);
});

const FALSE_ALARM_REASONS = ["horse_standing", "no_horse", "people_in_stall", "lighting_or_shadow", "other"];

test("false_alarm requires a reason and rejects a long note", async () => {
  await arm();
  const event = await postEvent({ type: "restless", severity: "warning" });
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "false_alarm" },
  })).status, 400);
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "false_alarm", reason: "chores" },
  })).data.code, "barn_watch_false_alarm_reason_invalid");
  const tooLong = await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "false_alarm", reason: "other", note: "x".repeat(501) },
  });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.data.code, "barn_watch_alert_note_invalid");
  assert.equal(tooLong.data.alias, "barn_watch_false_alarm_note_invalid");
});

for (const reason of FALSE_ALARM_REASONS) {
  test(`false_alarm ${reason} acks a non-critical alert and quiets later events of that type`, async () => {
    await arm();
    const jpeg = Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
      "base64",
    ).toString("base64");
    const first = await postEvent({ type: "restless", severity: "warning", snapshot: jpeg });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const tapped = await call(`/api/barn-watch/${barnId}/alerts/${first.data.eventId}/action`, {
      method: "POST",
      token: memberToken,
      body: { action: "false_alarm", reason, note: reason === "other" ? "stall light" : undefined },
    });
    assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
    assert.equal(tapped.data.action, "false_alarm");
    assert.equal(tapped.data.reason, reason);
    assert.equal(tapped.data.feedbackReason, reason);
    assert.equal(tapped.data.acknowledged, true);
    assert.equal(Boolean(tapped.data.quietUntil), true);
    const later = await postEvent({ type: "restless", severity: "warning" });
    assert.equal(later.data.suppressedReason, "quieted");
    const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
    const row = history.data.find((event) => event.id === first.data.eventId);
    assert.equal(row.feedbackReason, reason);
    assert.equal(row.action, "false_alarm");
    const stored = await db.query(
      "select event_id, stable_id, camera_id, event_type, reason, note, user_id, has_snapshot from barn_watch_alert_labels where event_id=$1",
      [first.data.eventId],
    );
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].reason, reason);
    assert.equal(stored.rows[0].camera_id, "stall-1");
    assert.equal(stored.rows[0].event_type, "restless");
    assert.equal(stored.rows[0].user_id, member);
    assert.equal(stored.rows[0].has_snapshot, true);
    if (reason === "other") assert.equal(stored.rows[0].note, "stall light");
  });
}

test("false_alarm on a critical down_long acks and never quiets later critical events", async () => {
  await arm();
  const down = await postEvent({ type: "down_long", severity: "critical" });
  assert.equal(down.status, 200, JSON.stringify(down.data));
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(down.data.eventId)), true);
  const tapped = await call(`/api/barn-watch/${barnId}/alerts/${down.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "false_alarm", reason: "horse_standing", note: "horse is up" },
  });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  assert.equal(tapped.data.quietUntil, null);
  assert.equal(barnWatchEscalation.stagedEscalation(down.data.eventId)?.acknowledged, true);
  assert.equal(Boolean(barnWatch.barnWatchEventById(down.data.eventId).acknowledgedAt), true);
  const later = await postEvent({ type: "down_long", severity: "critical" });
  assert.equal(later.status, 200, JSON.stringify(later.data));
  assert.equal(later.data.suppressedReason, null);
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(later.data.eventId)), true);
});

test("false_alarm on a warning foaling event acks and does not quiet later foaling alerts", async () => {
  await arm();
  const foaling = await storeFoalingWarning("foaling");
  const tapped = await call(`/api/barn-watch/${barnId}/alerts/${foaling.id}/action`, {
    method: "POST",
    token: managerToken,
    body: { action: "false_alarm", reason: "people_in_stall" },
  });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  assert.equal(tapped.data.quietUntil, null);
  const later = await storeFoalingWarning("foaling");
  const decision = await barnWatchAlertControl.decideBarnWatchDelivery(later);
  assert.equal(decision.notify, true);
  assert.equal(decision.suppressedReason, null);
});

test("alert labels are owner-only and include snapshot URLs", async () => {
  await arm();
  process.env.BARN_WATCH_VIEWERS_JSON = JSON.stringify({ [barnId]: [viewer] });
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
    "base64",
  ).toString("base64");
  const event = await postEvent({ type: "up_down", severity: "warning", snapshot: jpeg });
  const tapped = await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "false_alarm", reason: "lighting_or_shadow" },
  });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  assert.equal((await call(`/api/barn-watch/${barnId}/alert-labels`)).status, 401);
  for (const token of [managerToken, memberToken, viewerToken, strangerToken, adminToken]) {
    assert.equal((await call(`/api/barn-watch/${barnId}/alert-labels`, { token })).status, 403);
    assert.equal((await call(`/api/barn-watch/${barnId}/alert-labels?format=csv`, { token })).status, 403);
  }
  const listed = await call(`/api/barn-watch/${barnId}/alert-labels`, { token: ownerToken });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const row = listed.data.labels.find((label) => label.eventId === event.data.eventId);
  assert.equal(row.reason, "lighting_or_shadow");
  assert.equal(row.hasSnapshot, true);
  assert.equal(row.snapshotUrl, `/api/barns/${barnId}/watch-events/${event.data.eventId}/snapshot.jpg`);
  assert.equal(row.userId, member);
  const csv = await call(`/api/barn-watch/${barnId}/alert-labels?format=csv`, { token: ownerToken });
  assert.equal(csv.status, 200, csv.text);
  delete process.env.BARN_WATCH_VIEWERS_JSON;
});

test("alert labels record hasSnapshot from durable snapshot presence", async () => {
  await arm();
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
    "base64",
  ).toString("base64");

  eventSeq += 1;
  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: [
      { id: "evt-label-snap-none", ts: "2027-01-01T16:20:00.000Z", camera: "stall-1", type: "restless", severity: "warning", details: {} },
      { id: "evt-label-snap-durable", ts: "2027-01-01T16:20:01.000Z", camera: "stall-1", type: "up_down", severity: "warning", details: {}, snapshot: jpeg },
    ],
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  const bareId = posted.data.results[0].eventId;
  const snappedId = posted.data.results[1].eventId;
  const bareStored = await db.query("select event_id from barn_watch_event_snapshots where event_id=$1", [bareId]);
  assert.equal(bareStored.rows.length, 0);
  const bareTap = await call(`/api/barn-watch/${barnId}/alerts/${bareId}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "real", note: "no image" },
  });
  assert.equal(bareTap.status, 200, JSON.stringify(bareTap.data));
  const bareListed = await call(`/api/barn-watch/${barnId}/alert-labels`, { token: ownerToken });
  assert.equal(bareListed.status, 200, JSON.stringify(bareListed.data));
  const bareRow = bareListed.data.labels.find((label) => label.eventId === bareId);
  assert.equal(bareRow.hasSnapshot, false);
  assert.equal(bareRow.snapshotUrl, null);
  const bareLabel = await db.query(
    "select has_snapshot, snapshot_ref from barn_watch_alert_labels where event_id=$1",
    [bareId],
  );
  assert.equal(bareLabel.rows.length, 1);
  assert.equal(bareLabel.rows[0].has_snapshot, false);
  assert.equal(bareLabel.rows[0].snapshot_ref, null);

  const snappedStored = await db.query("select event_id from barn_watch_event_snapshots where event_id=$1", [snappedId]);
  assert.equal(snappedStored.rows.length, 1);
  barnWatchFeedback.forgetBarnWatchFeedbackMemory();
  barnWatchIngest.forgetBarnWatchIngestSnapshots();
  assert.equal(barnWatchFeedback.memoryHasEventSnapshot(barnId, snappedId), false);
  const snappedTap = await call(`/api/barn-watch/${barnId}/alerts/${snappedId}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "real", note: "stored image" },
  });
  assert.equal(snappedTap.status, 200, JSON.stringify(snappedTap.data));
  const snappedListed = await call(`/api/barn-watch/${barnId}/alert-labels`, { token: ownerToken });
  assert.equal(snappedListed.status, 200, JSON.stringify(snappedListed.data));
  const snappedRow = snappedListed.data.labels.find((label) => label.eventId === snappedId);
  assert.equal(snappedRow.hasSnapshot, true);
  assert.equal(snappedRow.snapshotUrl, `/api/barns/${barnId}/watch-events/${snappedId}/snapshot.jpg`);
  const snappedLabel = await db.query(
    "select has_snapshot, snapshot_ref from barn_watch_alert_labels where event_id=$1",
    [snappedId],
  );
  assert.equal(snappedLabel.rows.length, 1);
  assert.equal(snappedLabel.rows[0].has_snapshot, true);
  assert.equal(snappedLabel.rows[0].snapshot_ref, `/api/barns/${barnId}/watch-events/${snappedId}/snapshot.jpg`);
});

test("false_alarm still acks when the label write fails", async () => {
  await arm();
  const event = await postEvent({ type: "down_long", severity: "critical" });
  barnWatchAlertControl.forceBarnWatchAlertLabelWriteError({ code: "57014", message: "forced label write error" });
  const tapped = await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "false_alarm", reason: "no_horse" },
  });
  barnWatchAlertControl.forceBarnWatchAlertLabelWriteError(null);
  assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  assert.equal(tapped.data.acknowledged, true);
  assert.equal(Boolean(barnWatch.barnWatchEventById(event.data.eventId).acknowledgedAt), true);
  assert.equal(barnWatchEscalation.stagedEscalation(event.data.eventId)?.acknowledged, true);
});

test("false_alarm action is barn-member only", async () => {
  await arm();
  const event = await postEvent({ type: "restless", severity: "warning" });
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    body: { action: "false_alarm", reason: "other" },
  })).status, 401);
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: strangerToken,
    body: { action: "false_alarm", reason: "other" },
  })).status, 403);
});

test("optional notes trim, ignore blanks, and store on every action", async () => {
  await arm();
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
    "base64",
  ).toString("base64");
  for (const action of ["real", "cleaning", "normal", "false_alarm"]) {
    await arm();
    const event = await postEvent({ type: "up_down", severity: "warning", snapshot: jpeg });
    const body = {
      action,
      note: "  stall check  ",
      ...(action === "false_alarm" ? { reason: "horse_standing" } : {}),
      ...(action === "cleaning" ? { pauseMinutes: 15 } : {}),
    };
    const tapped = await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
      method: "POST",
      token: memberToken,
      body,
    });
    assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
    assert.equal(tapped.data.note, "stall check");
    assert.equal(tapped.data.feedbackNote, "stall check");
    assert.equal(tapped.data.feedbackAction, action);
    assert.equal(tapped.data.feedbackBy, member);
    assert.equal(Boolean(tapped.data.feedbackAt), true);
    const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
    const row = history.data.find((item) => item.id === event.data.eventId);
    assert.equal(row.feedbackNote, "stall check");
    assert.equal(row.feedbackAction, action);
    assert.equal(row.feedbackBy, member);
    assert.equal(Boolean(row.feedbackAt), true);
    const stored = await db.query(
      "select action, reason, note, has_snapshot, snapshot_ref from barn_watch_alert_labels where event_id=$1",
      [event.data.eventId],
    );
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].action, action);
    assert.equal(stored.rows[0].note, "stall check");
    assert.equal(stored.rows[0].has_snapshot, true);
    assert.equal(stored.rows[0].snapshot_ref, `/api/barns/${barnId}/watch-events/${event.data.eventId}/snapshot.jpg`);
    if (action === "false_alarm") assert.equal(stored.rows[0].reason, "horse_standing");
    else assert.equal(stored.rows[0].reason, null);
  }

  await arm();
  const blank = await postEvent({ type: "restless", severity: "warning" });
  const blankTap = await call(`/api/barn-watch/${barnId}/alerts/${blank.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "real", note: "   " },
  });
  assert.equal(blankTap.status, 200, JSON.stringify(blankTap.data));
  assert.equal(blankTap.data.note, null);
  assert.equal(blankTap.data.acknowledged, true);
  const blankRows = await db.query("select id from barn_watch_alert_labels where event_id=$1", [blank.data.eventId]);
  assert.equal(blankRows.rows.length, 0);

  const exact = await postEvent({ type: "restless", severity: "warning" });
  const okNote = await call(`/api/barn-watch/${barnId}/alerts/${exact.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal", note: "n".repeat(500) },
  });
  assert.equal(okNote.status, 200, JSON.stringify(okNote.data));
  assert.equal(okNote.data.note.length, 500);
  const over = await postEvent({ type: "up_down", severity: "warning" });
  const overTap = await call(`/api/barn-watch/${barnId}/alerts/${over.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "cleaning", note: "n".repeat(501) },
  });
  assert.equal(overTap.status, 400);
  assert.equal(overTap.data.code, "barn_watch_alert_note_invalid");
});

test("alert label export includes notes from every action and csv", async () => {
  await arm();
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
    "base64",
  ).toString("base64");
  const event = await postEvent({ type: "restless", severity: "warning", snapshot: jpeg });
  const tapped = await call(`/api/barn-watch/${barnId}/alerts/${event.data.eventId}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "real", note: "looked fine" },
  });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  assert.equal((await call(`/api/barn-watch/${barnId}/alert-labels`, { token: memberToken })).status, 403);
  assert.equal((await call(`/api/barn-watch/${barnId}/alert-labels`, { token: managerToken })).status, 403);
  const listed = await call(`/api/barn-watch/${barnId}/alert-labels`, { token: ownerToken });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const row = listed.data.labels.find((label) => label.eventId === event.data.eventId);
  assert.equal(row.action, "real");
  assert.equal(row.reason, null);
  assert.equal(row.note, "looked fine");
  assert.equal(row.snapshotUrl, `/api/barns/${barnId}/watch-events/${event.data.eventId}/snapshot.jpg`);
  const csv = await call(`/api/barn-watch/${barnId}/alert-labels?format=csv`, { token: ownerToken });
  assert.equal(csv.status, 200, csv.text);
  assert.match(csv.text, /^id,eventId,barnId,cameraId,type,action,reason,note,userId,at,hasSnapshot,snapshotUrl/);
  assert.match(csv.text, /looked fine/);
  assert.match(csv.text, /,real,/);
});

test("alert label csv prefixes formula cells", async () => {
  await arm();
  const notes = ["=HYPERLINK(\"http://evil.example\",\"x\")", "+1", "-2", "@x"];
  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: notes.map((note, index) => ({
      id: `evt-csv-formula-${index}`,
      ts: new Date(Date.parse("2027-01-01T16:10:00.000Z") + index * 1000).toISOString(),
      camera: "stall-1",
      type: "restless",
      severity: "warning",
      details: {},
    })),
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  const eventIds = (posted.data.results ?? posted.data.events ?? []).map((row) => row.eventId);
  assert.equal(eventIds.length, notes.length, JSON.stringify(posted.data));
  for (const [index, note] of notes.entries()) {
    const tapped = await call(`/api/barn-watch/${barnId}/alerts/${eventIds[index]}/action`, {
      method: "POST",
      token: memberToken,
      body: { action: "real", note },
    });
    assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  }
  const csv = await call(`/api/barn-watch/${barnId}/alert-labels?format=csv`, { token: ownerToken });
  assert.equal(csv.status, 200, csv.text);
  assert.match(csv.text, /"'=HYPERLINK\(""http:\/\/evil.example"",""x""\)"/);
  assert.match(csv.text, /,'\+1,/);
  assert.match(csv.text, /,'-2,/);
  assert.match(csv.text, /,'@x,/);
  assert.equal((await call(`/api/barn-watch/${barnId}/alert-labels?format=csv`, { token: managerToken })).status, 403);

  const escaped = barnWatchAlertControl.barnWatchAlertLabelsCsv([
    { id: "1", eventId: "e1", barnId, cameraId: "stall-1", type: "restless", action: "real", reason: null, note: "\tleading tab", userId: member, at: "2027-01-01T16:00:00.000Z", hasSnapshot: false, snapshotUrl: null },
    { id: "2", eventId: "e2", barnId, cameraId: "stall-1", type: "restless", action: "real", reason: null, note: "\rleading cr", userId: member, at: "2027-01-01T16:00:01.000Z", hasSnapshot: false, snapshotUrl: null },
  ]);
  assert.match(escaped, /,'\tleading tab,/);
  assert.match(escaped, /"'\rleading cr"/);
});

test("024 down drops added columns without deleting label rows", async () => {
  const eventId = randomUUID();
  await db.query(
    "insert into barn_watch_alert_labels(event_id, stable_id, camera_id, event_type, action, reason, note, user_id, has_snapshot) values ($1,$2,'stall-1','up_down','real',null,'keep this note',$3,false)",
    [eventId, barnId, member],
  );
  const before = await db.query("select count(*)::int as n from barn_watch_alert_labels");
  assert.ok(before.rows[0].n > 0);
  await db.exec(fs.readFileSync("migrations/202701090024_barn_watch_alert_notes.down.sql", "utf8"));
  const after = await db.query("select count(*)::int as n from barn_watch_alert_labels");
  assert.equal(after.rows[0].n, before.rows[0].n);
  const kept = await db.query("select note from barn_watch_alert_labels where event_id=$1", [eventId]);
  assert.equal(kept.rows[0].note, "keep this note");
  const columns = await db.query(
    "select column_name from information_schema.columns where table_name='barn_watch_alert_labels' and column_name in ('action','snapshot_ref')",
  );
  assert.equal(columns.rows.length, 0);
  await db.exec(fs.readFileSync("migrations/202701090024_barn_watch_alert_notes.sql", "utf8"));
});

test("a note on a critical down_long does not quiet later critical events", async () => {
  await arm();
  const down = await postEvent({ type: "down_long", severity: "critical" });
  const tapped = await call(`/api/barn-watch/${barnId}/alerts/${down.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "normal", note: "horse stood up" },
  });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  assert.equal(tapped.data.quietUntil, null);
  assert.equal(tapped.data.feedbackNote, "horse stood up");
  const later = await postEvent({ type: "down_long", severity: "critical" });
  assert.equal(later.data.suppressedReason, null);
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(later.data.eventId)), true);
});

test("a follow-up note stores the note and does not repeat the alert action", async () => {
  await arm();
  const event = await storeAlertEvent("up_down", "warning");
  const tapped = await call(`/api/barn-watch/${barnId}/alerts/${event.id}/action`, {
    method: "POST",
    token: memberToken,
    body: { action: "normal" },
  });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.data));
  const quietUntil = tapped.data.quietUntil;
  const actionAt = tapped.data.actionAt;
  assert.equal(Date.parse(quietUntil) - clock, 60 * 60 * 1000);

  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.id}/note`, {
    method: "POST",
    body: { note: "stood up" },
  })).status, 401);
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.id}/note`, {
    method: "POST",
    token: strangerToken,
    body: { note: "stood up" },
  })).status, 403);
  process.env.BARN_WATCH_VIEWERS_JSON = JSON.stringify({ [barnId]: [viewer] });
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${event.id}/note`, {
    method: "POST",
    token: viewerToken,
    body: { note: "viewer note" },
  })).status, 403);
  delete process.env.BARN_WATCH_VIEWERS_JSON;

  const tooLong = await call(`/api/barn-watch/${barnId}/alerts/${event.id}/note`, {
    method: "POST",
    token: memberToken,
    body: { note: "x".repeat(501) },
  });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.data.code, "barn_watch_alert_note_invalid");

  clock += 60 * 1000;
  const noted = await call(`/api/barn-watch/${barnId}/alerts/${event.id}/note`, {
    method: "POST",
    token: memberToken,
    body: { note: "  stood up after the ping  " },
  });
  assert.equal(noted.status, 200, JSON.stringify(noted.data));
  assert.equal(noted.data.note, "stood up after the ping");
  assert.equal(noted.data.feedbackNote, "stood up after the ping");
  assert.equal(noted.data.feedbackBy, member);
  assert.equal(noted.data.action, "normal");
  assert.equal(noted.data.actionAt, actionAt);
  assert.equal(noted.data.feedbackAction, "normal");

  const stored = barnWatch.barnWatchEventById(event.id);
  assert.equal(stored.alertAction, "normal");
  assert.equal(stored.alertActionAt, actionAt);
  assert.equal(stored.feedbackNote, "stood up after the ping");
  assert.equal(stored.feedbackBy, member);

  const labels = await db.query(
    "select action, note, user_id from barn_watch_alert_labels where event_id=$1 order by labeled_at",
    [event.id],
  );
  assert.equal(labels.rows.at(-1).note, "stood up after the ping");
  assert.equal(labels.rows.at(-1).user_id, member);
  assert.equal(labels.rows.at(-1).action, "normal");

  const feedback = await db.query("select label from barn_watch_event_feedback where event_id=$1", [event.id]);
  assert.equal(feedback.rows.length, 1);
  const audit = await db.query("select action from barn_watch_alert_actions where event_id=$1", [event.id]);
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0].action, "normal");

  const quiet = await db.query(
    "select quiet_until, tap_count from barn_watch_quiet_windows where stable_id=$1 and camera_id='stall-1' and event_type='up_down'",
    [barnId],
  );
  assert.equal(quiet.rows[0].tap_count, 1);
  assert.equal(new Date(quiet.rows[0].quiet_until).toISOString(), new Date(quietUntil).toISOString());
});

test("a follow-up note does not restart a cleaning pause that was already cleared", async () => {
  await arm();
  const event = await storeAlertEvent("restless", "warning");
  const cleaned = await call(`/api/barn-watch/${barnId}/alerts/${event.id}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "cleaning", pauseMinutes: 30 },
  });
  assert.equal(cleaned.status, 200, JSON.stringify(cleaned.data));
  assert.equal(Boolean(cleaned.data.pausedUntil), true);
  const cleared = await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, {
    method: "DELETE",
    token: ownerToken,
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.pausedUntil, null);

  const noted = await call(`/api/barn-watch/${barnId}/alerts/${event.id}/note`, {
    method: "POST",
    token: ownerToken,
    body: { note: "bedding the stall" },
  });
  assert.equal(noted.status, 200, JSON.stringify(noted.data));
  assert.equal(noted.data.feedbackNote, "bedding the stall");
  assert.equal(noted.data.action, "cleaning");
  assert.equal(noted.data.actionAt, cleaned.data.actionAt);

  const monitoring = await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { token: ownerToken });
  assert.equal(monitoring.data.pausedUntil, null);
  const feedback = await db.query("select label from barn_watch_event_feedback where event_id=$1", [event.id]);
  assert.equal(feedback.rows.length, 1);
});

test("a follow-up note needs an earlier cleaning, normal, or real action", async () => {
  await arm();
  const event = await storeAlertEvent("restless", "warning");
  const early = await call(`/api/barn-watch/${barnId}/alerts/${event.id}/note`, {
    method: "POST",
    token: memberToken,
    body: { note: "too soon" },
  });
  assert.equal(early.status, 400);
  assert.equal(early.data.code, "barn_watch_alert_note_action_required");
  const labels = await db.query("select id from barn_watch_alert_labels where event_id=$1", [event.id]);
  assert.equal(labels.rows.length, 0);
});
