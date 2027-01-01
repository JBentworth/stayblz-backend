const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";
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
const barnWatchDryRun = require("../dist/lib/barnWatchDryRun");
const heartbeatStore = require("../dist/lib/barnWatchHeartbeatStore");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";

let database, db, server, origin, barnId;
let ownerToken, managerToken, memberToken;
const tokens = [];
const providerCalls = [];

function resetAll() {
  barnWatch.resetBarnWatchState();
  barnWatchCalls.resetBarnWatchCalls();
  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchDevices.resetBarnWatchDevices();
  barnWatchIngest.resetBarnWatchIngest();
  barnWatchEscalation.resetBarnWatchEscalation();
  barnWatchWatchdog.resetBarnWatchWatchdog();
  barnWatchPush.resetBarnWatchPush();
  heartbeatStore.resetBarnWatchHeartbeatStore();
}

function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  resetAll();
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner-reg@example.test"],
    [manager, "manager-reg@example.test"],
    [member, "member-reg@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch', phone_e164=$4 where id=$1", [
      id,
      email,
      email.split("@")[0],
      id === owner ? "+15555550100" : id === manager ? "+15555550101" : "+15555550102",
    ]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($1,$4,'Member','member')",
    [barnId, owner, manager, member],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner-reg@example.test", displayName: "Owner", role: "member", email: "owner-reg@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager-reg@example.test", displayName: "Manager", role: "member", email: "manager-reg@example.test" });
  memberToken = auth.createSession({ id: member, username: "member-reg@example.test", displayName: "Member", role: "member", email: "member-reg@example.test" });
  tokens.push(ownerToken, managerToken, memberToken);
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
  delete process.env.BARN_WATCH_SELF_TEST_TOKEN;
  barnWatchEscalation.useBarnWatchEscalationFetch(null);
  barnWatchCalls.useBarnWatchCallFetch(null);
  resetAll();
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

async function armFoaling() {
  await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
}

async function enableDefaultOnPrefs() {
  for (const token of [ownerToken, managerToken, memberToken]) {
    await call(`/api/barns/${barnId}/watch-alerts/me`, {
      method: "PUT",
      token,
      body: { inApp: true, sms: true, email: true, call: true },
    });
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stubProviders() {
  providerCalls.length = 0;
  const stub = async (url, init) => {
    providerCalls.push({ url: String(url), body: JSON.parse(String(init?.body || "{}")) });
    if (String(url).includes("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-reg" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-reg" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  barnWatchEscalation.useBarnWatchEscalationFetch(stub);
  barnWatchCalls.useBarnWatchCallFetch(stub);
}

test("device auth rejects a bad key", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const badBeat = await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer wrong-key" },
    body: { type: "heartbeat", camera: "stall-1", video_ok: true },
  });
  assert.equal(badBeat.status, 401);
  const badEvent = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "wrong-key" },
    body: { ts: "2027-01-01T09:00:00.000Z", camera: "stall-1", type: "restless", severity: "info" },
  });
  assert.equal(badEvent.status, 401);
  const badSelf = await call("/api/barn-watch/self-test", { method: "POST", headers: { Authorization: "Bearer wrong-key" }, body: {} });
  assert.equal(badSelf.status, 401);
});

test("each event type ingests", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const types = [
    ["restless", "info"],
    ["up_down", "warning"],
    ["down_long", "critical"],
    ["no_video", "critical"],
    ["video_restored", "info"],
  ];
  for (const [type, severity] of types) {
    const created = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { Authorization: "Bearer device-secret-1" },
      body: { id: "evt-" + type, ts: "2027-01-01T10:00:00.000Z", camera: "stall-1", type, severity, details: {} },
    });
    assert.equal(created.status, 200, type + " " + JSON.stringify(created.data));
    assert.equal(created.data.duplicate, false);
    assert.equal(created.data.type, type);
  }
});

test("critical down_long fans out to push, sms, and call for on-call recipients with defaults-on prefs", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  await enableDefaultOnPrefs();
  assert.equal((await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner, manager] } })).status, 200);
  stubProviders();
  const dry = await barnWatchDryRun.runBarnWatchDryRun({ barnId, cameraId: "stall-1", type: "down_long", severity: "critical" });
  assert.equal(dry.ok, true, JSON.stringify(dry.steps));
  assert.equal(dry.sent, false);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.onCall, [owner, manager]);
  assert.equal(dry.recipients.every((row) => row.inApp && row.sms && row.call), true);
  assert.equal(Boolean(dry.payloads.push), true);
  assert.equal(Boolean(dry.payloads.sms), true);
  assert.equal(Boolean(dry.payloads.call), true);
  assert.equal(dry.steps.some((step) => step.name === "provider_send" && /stubbed/.test(step.detail)), true);
  assert.equal(providerCalls.length, 0);
});

test("user opt-out is respected", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await enableDefaultOnPrefs();
  await call(`/api/barns/${barnId}/watch-alerts/me`, {
    method: "PUT",
    token: managerToken,
    body: { inApp: false, sms: false, call: false },
  });
  await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner, manager] } });
  const dry = await barnWatchDryRun.runBarnWatchDryRun({ barnId, cameraId: "stall-1", type: "down_long", severity: "critical" });
  const managerRow = dry.recipients.find((row) => row.userId === manager);
  assert.equal(managerRow.inApp, false);
  assert.equal(managerRow.sms, false);
  assert.equal(managerRow.call, false);
  const ownerRow = dry.recipients.find((row) => row.userId === owner);
  assert.equal(ownerRow.sms, true);
});

test("event retries dedupe and dead-man cooldown keeps one outage alert", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  const body = { id: "evt-dedupe-1", ts: "2027-01-01T11:00:00.000Z", camera: "stall-1", type: "restless", severity: "info", details: {} };
  const first = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "Idempotency-Key": "evt-dedupe-1" },
    body,
  });
  const retry = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "Idempotency-Key": "evt-dedupe-1" },
    body,
  });
  assert.equal(first.data.duplicate, false);
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.eventId, first.data.eventId);
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1" },
    body: { type: "heartbeat", camera: "stall-1", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: true },
  });
  const opened = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(opened.offline >= 1, true);
  const again = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(again.offline, 0);
  assert.equal(barnWatch.barnWatchEventsForBarn(barnId).filter((event) => event.type === "foal_watch_offline").length, 1);
});

test("dead-man fires for a configured foaling camera even when monitoring memory is still the default watch mode", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  assert.equal(barnWatchMonitor.getMonitoring(barnId, "foalingstall1").mode, "watch");
  const armedAt = Date.now();
  await barnWatchWatchdog.tickBarnWatchWatchdog(armedAt);
  const duringGrace = await barnWatchWatchdog.tickBarnWatchWatchdog(armedAt + 60 * 1000);
  assert.equal(duringGrace.offline, 0);
  const silent = await barnWatchWatchdog.tickBarnWatchWatchdog(armedAt + 6 * 60 * 1000);
  assert.equal(silent.offline >= 1, true);
  const opened = barnWatch.barnWatchEventsForBarn(barnId).find((event) => event.type === "foal_watch_offline");
  assert.match(opened.title, /Barn Watch has stopped watching/);
});

test("a watch-mode camera that is sending heartbeats is covered by the dead-man switch", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "paddock-1", name: "Paddock" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  assert.equal(barnWatchMonitor.getMonitoring(barnId, "paddock-1").mode, "watch");
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1" },
    body: { type: "heartbeat", camera: "paddock-1", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: true },
  });
  const stale = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(stale.offline >= 1, true);
});

test("dead-man fires on a stale heartbeat and on no_video, then sends watching restored", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1" },
    body: { type: "heartbeat", camera: "stall-1", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: true },
  });
  const stale = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(stale.offline >= 1, true);
  const staleEvent = barnWatch.barnWatchEventsForBarn(barnId).find((event) => event.type === "foal_watch_offline");
  assert.match(staleEvent.title, /Barn Watch has stopped watching/);
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1" },
    body: { type: "heartbeat", camera: "stall-1", ts: new Date().toISOString(), video_ok: true },
  });
  const restored = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(restored.resolved >= 1, true);
  const notices = (await db.query("select body from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
  assert.equal(notices.some((row) => /watching restored/i.test(row.body)), true);

  resetAll();
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.BARN_CAMERAS_JSON = JSON.stringify({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1" },
    body: {
      type: "heartbeat",
      cameras: [{ id: "stall-1", video_ok: false, status: "no_video", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString() }],
    },
  });
  const lost = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(lost.offline >= 1, true);
  const health = await call(`/api/barns/${barnId}/watch-health`, { token: ownerToken });
  assert.equal(health.status, 200, JSON.stringify(health.data));
  assert.equal(health.data.cameras[0].cameraId, "stall-1");
  assert.equal((await call(`/api/barns/${barnId}/watch-health`, { token: managerToken })).status, 403);
});

test("self-test runs the dry-run pipeline and never sends", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  stubProviders();
  const ran = await call("/api/barn-watch/self-test", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1" },
    body: {},
  });
  assert.equal(ran.status, 200, JSON.stringify(ran.data));
  assert.equal(ran.data.ok, true);
  assert.equal(ran.data.dryRun, true);
  assert.equal(ran.data.sent, false);
  assert.equal(providerCalls.length, 0);
  process.env.BARN_WATCH_SELF_TEST_TOKEN = "internal-self-test";
  const internal = await call("/api/barn-watch/self-test", {
    method: "POST",
    headers: { Authorization: "Bearer internal-self-test" },
    body: { barnId },
  });
  assert.equal(internal.status, 200, JSON.stringify(internal.data));
  assert.equal(internal.data.sent, false);
});

test("two workers reporting the same restless event notify once and keep both observations", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const before = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows.length;
  const first = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-1" },
    body: { id: "primary-restless-1", worker: "barnwatch-1", ts: "2027-01-01T16:00:00.000Z", camera: "foalingstall1", type: "restless", severity: "warning", details: {} },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.duplicate, false);
  const second = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-standby" },
    body: { id: "standby-restless-1", worker: "barnwatch-standby", ts: "2027-01-01T16:00:20.000Z", camera: "foalingstall1", type: "restless", severity: "critical", details: {} },
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.duplicate, true);
  assert.equal(second.data.merged, true);
  assert.equal(second.data.eventId, first.data.eventId);
  assert.equal(second.data.severity, "critical");
  assert.deepEqual(second.data.workers, ["barnwatch-1", "barnwatch-standby"]);
  const stored = barnWatch.barnWatchEventById(first.data.eventId);
  assert.equal(stored.details.workers.length, 2);
  const after = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows.length;
  assert.equal(after, before + 1);
});

test("a type change from restless to down_long is a new alert, and one worker alone still alerts", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const restless = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-1" },
    body: { id: "solo-restless-1", ts: "2027-01-01T16:10:00.000Z", camera: "stall-1", type: "restless", severity: "warning", details: {} },
  });
  assert.equal(restless.status, 200, JSON.stringify(restless.data));
  assert.equal(restless.data.duplicate, false);
  const down = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1" },
    body: { id: "standby-down-1", worker: "barnwatch-standby", ts: "2027-01-01T16:10:30.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: {} },
  });
  assert.equal(down.status, 200, JSON.stringify(down.data));
  assert.equal(down.data.duplicate, false);
  assert.notEqual(down.data.eventId, restless.data.eventId);
});

test("a camera stays healthy while any worker heartbeats it, and the dead-man waits until every worker is stale", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-1" },
    body: { type: "heartbeat", worker: "barnwatch-1", camera: "foalingstall1", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: true },
  });
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-standby" },
    body: { type: "heartbeat", worker: "barnwatch-standby", camera: "foalingstall1", ts: new Date().toISOString(), video_ok: true },
  });
  const covered = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(covered.offline, 0);
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-standby" },
    body: { type: "heartbeat", worker: "barnwatch-standby", camera: "foalingstall1", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: true },
  });
  const stale = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(stale.offline >= 1, true);
});

test("one worker silent for more than 10 minutes raises a low-priority redundancy notice", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-1" },
    body: { type: "heartbeat", worker: "barnwatch-1", camera: "foalingstall1", ts: new Date(Date.now() - 11 * 60 * 1000).toISOString(), video_ok: true },
  });
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-standby" },
    body: { type: "heartbeat", worker: "barnwatch-standby", camera: "foalingstall1", ts: new Date().toISOString(), video_ok: true },
  });
  await barnWatchWatchdog.tickBarnWatchWatchdog();
  const notices = (await db.query("select body from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
  assert.equal(notices.some((row) => /barnwatch-1/.test(row.body) && /silent for more than 10 minutes/i.test(row.body)), true);
  const health = await call(`/api/barns/${barnId}/watch-health`, { token: ownerToken });
  assert.equal(health.status, 200, JSON.stringify(health.data));
  assert.equal(health.data.cameras[0].workers.length, 2);
});

test("a second worker duplicate cannot escalate a capped Stall 1 up_down", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  camerasJson({ [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner] } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: true } });
  stubProviders();
  const first = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-1" },
    body: { id: "primary-updown-1", worker: "barnwatch-1", ts: "2027-01-01T16:20:00.000Z", camera: "foalingstall1", type: "up_down", severity: "critical", details: {} },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.severity, "warning");
  assert.equal(barnWatchEscalation.stagedEscalation(first.data.eventId), null);
  const second = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-standby" },
    body: { id: "standby-updown-1", worker: "barnwatch-standby", ts: "2027-01-01T16:20:15.000Z", camera: "foalingstall1", type: "up_down", severity: "critical", details: {} },
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.duplicate, true);
  assert.equal(second.data.merged, true);
  assert.equal(second.data.eventId, first.data.eventId);
  assert.equal(second.data.severity, "warning");
  assert.equal(barnWatch.barnWatchEventById(first.data.eventId).severity, "warning");
  assert.equal(barnWatchEscalation.stagedEscalation(first.data.eventId), null);
  await sleep(1200);
  assert.equal(providerCalls.some((row) => row.url.endsWith("/v2/messages")), false);
  assert.equal(providerCalls.some((row) => row.url.endsWith("/v2/calls")), false);
});

test("a critical Stall 1 down_long from two workers escalates exactly once", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  camerasJson({ [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const monitoring = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { severityOverrides: { up_down: "warning" } },
  });
  assert.equal(monitoring.status, 200, JSON.stringify(monitoring.data));
  assert.equal(monitoring.data.severityOverrides.up_down, "warning");
  assert.equal(monitoring.data.severityOverrides.down_long, undefined);
  await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner] } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: true } });
  stubProviders();
  const first = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-1" },
    body: { id: "primary-down-1", worker: "barnwatch-1", ts: "2027-01-01T16:30:00.000Z", camera: "foalingstall1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.severity, "critical");
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(first.data.eventId)), true);
  const second = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "X-Barn-Watch-Worker": "barnwatch-standby" },
    body: { id: "standby-down-1", worker: "barnwatch-standby", ts: "2027-01-01T16:30:20.000Z", camera: "foalingstall1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.duplicate, true);
  assert.equal(second.data.merged, true);
  assert.equal(second.data.eventId, first.data.eventId);
  assert.equal(second.data.severity, "critical");
  await sleep(1200);
  assert.equal(providerCalls.filter((row) => row.url.endsWith("/v2/messages")).length, 1);
  await sleep(1200);
  assert.equal(providerCalls.filter((row) => row.url.endsWith("/v2/calls")).length, 1);
  const ack = await call(`/api/barns/${barnId}/watch-events/${first.data.eventId}/ack`, { method: "POST", token: ownerToken });
  assert.equal(ack.status, 200, JSON.stringify(ack.data));
});

test("invites and viewers survive a simulated restart when persistence is merged", async (t) => {
  const persisted = typeof barnWatch.hydrateBarnWatchAccess === "function"
    || typeof barnWatch.reloadBarnWatchAccess === "function"
    || Boolean(barnWatch.barnWatchAccessTablesReady);
  if (!persisted) {
    t.skip("PR #604 persistence is not merged yet");
    return;
  }
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  const invite = barnWatch.createWatchInvite({ barnId, invitedBy: owner, email: "viewer-reg@example.test", phone: null, name: "Viewer" });
  barnWatch.resetBarnWatchState();
  if (typeof barnWatch.hydrateBarnWatchAccess === "function") await barnWatch.hydrateBarnWatchAccess();
  if (typeof barnWatch.reloadBarnWatchAccess === "function") await barnWatch.reloadBarnWatchAccess();
  assert.equal(Boolean(barnWatch.watchInviteByToken(invite.token)), true);
});
