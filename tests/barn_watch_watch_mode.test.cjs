const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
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
const barnWatchFeedback = require("../dist/lib/barnWatchFeedback");
const barnWatchSettingsStore = require("../dist/lib/barnWatchSettingsStore");
const barnWatchAlertControl = require("../dist/lib/barnWatchAlertControl");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";

let database, db, server, origin, barnId;
let ownerToken, managerToken, memberToken;
const tokens = [];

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
    [owner, "owner-watch-mode@example.test"],
    [manager, "manager-watch-mode@example.test"],
    [member, "member-watch-mode@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch' where id=$1", [id, email, email.split("@")[0]]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Mode Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($1,$4,'Member','member')",
    [barnId, owner, manager, member],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner-watch-mode@example.test", displayName: "Owner", role: "member", email: "owner-watch-mode@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager-watch-mode@example.test", displayName: "Manager", role: "member", email: "manager-watch-mode@example.test" });
  memberToken = auth.createSession({ id: member, username: "member-watch-mode@example.test", displayName: "Member", role: "member", email: "member-watch-mode@example.test" });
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
  delete process.env.ESCALATION_SECONDS;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_FROM_NUMBER;
  delete process.env.TELNYX_CONNECTION_ID;
  delete process.env.TELNYX_MESSAGING_PROFILE_ID;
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

async function armFoaling(camera = "foalingstall2") {
  const saved = await call(`/api/barns/${barnId}/cameras/${camera}/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  return saved;
}

test("saved watch mode stores device events as inactive history and sends no automatic alerts", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2", mode: "foaling" },
    ],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner] } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: true, push: true, inApp: true } });

  const stall2 = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, { token: ownerToken });
  assert.equal(stall2.data.mode, "watch", JSON.stringify(stall2.data));
  const watched = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });
  assert.equal(watched.status, 200, JSON.stringify(watched.data));
  assert.equal(watched.data.watchdogEnabled, false);

  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    return new Response(JSON.stringify({ data: { id: "msg-watch", call_control_id: "cc-watch" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const before = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows.length;
  for (const [index, type] of ["restless", "up_down", "down_long", "no_video"].entries()) {
    const created = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: {
        id: `evt-watch-${type}`,
        ts: `2027-01-01T18:0${index}:00.000Z`,
        camera: "foalingstall2",
        type,
        severity: type === "restless" ? "warning" : "critical",
        details: { n: index },
      },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    assert.equal(created.data.suppressedReason, "watch_mode");
    assert.equal(barnWatchEscalation.stagedEscalation(created.data.eventId), null);
  }

  await sleep(1200);
  assert.equal(placed.length, 0);
  const after = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows.length;
  assert.equal(after, before);

  const banner = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  assert.equal(banner.status, 200, JSON.stringify(banner.data));
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(banner.data.some((row) => row.cameraId === "foalingstall2"), false, JSON.stringify(banner.data));
  const stored = history.data.find((row) => row.cameraId === "foalingstall2" && row.type === "down_long");
  assert.ok(stored, JSON.stringify(history.data));
  assert.equal(stored.suppressedReason, "watch_mode");
  assert.equal(stored.acknowledged, true);
});

test("legacy fan-out and handleBarnWatchAlert stay quiet for a watch camera", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });

  const dropped = await call(`/api/barns/${barnId}/cameras/foalingstall2/events`, {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "foaling", confidence: 0.95, at: "2027-01-01T18:10:00.000Z" },
  });
  assert.equal(dropped.status, 202, JSON.stringify(dropped.data));
  assert.equal(dropped.data.accepted, false);
  assert.equal(dropped.data.reason, "watch_mode");

  const event = {
    id: "11111111-1111-4111-8111-111111111111",
    barnId,
    cameraId: "foalingstall2",
    type: "down_long",
    confidence: 1,
    snapshotUrl: null,
    at: "2027-01-01T18:11:00.000Z",
    receivedAt: "2027-01-01T18:11:00.000Z",
    acknowledgedBy: null,
    acknowledgedAt: null,
    severity: "critical",
  };
  const handled = await barnWatchEscalation.handleBarnWatchAlert(event, "Foaling Stall 2");
  assert.equal(handled.suppressed, true);
  assert.equal(barnWatchEscalation.stagedEscalation(event.id), null);
});

test("watchdog, watch-health, and seed follow saved mode only", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1", mode: "foaling" },
      { id: "foalingstall2", name: "Foaling Stall 2", mode: "foaling" },
    ],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });

  const stall1 = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  const stall2 = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, { token: ownerToken });
  assert.equal(stall1.data.mode, "watch");
  assert.equal(stall2.data.mode, "watch");
  assert.equal(barnWatchMonitor.watchdogOn(barnId, "foalingstall2"), false);

  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: true },
  });
  const stale = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(stale.offline, 0);
  const health = await call(`/api/barns/${barnId}/watch-health`, { token: ownerToken });
  assert.equal(health.status, 200, JSON.stringify(health.data));
  assert.equal(health.data.cameras.find((row) => row.cameraId === "foalingstall2").foaling, false);
  assert.equal(health.data.monitoring, false);

  await armFoaling("foalingstall1");
  const healthFoaling = await call(`/api/barns/${barnId}/watch-health`, { token: ownerToken });
  assert.equal(healthFoaling.data.cameras.find((row) => row.cameraId === "foalingstall1").foaling, true);
  const armedAt = Date.now();
  await barnWatchWatchdog.tickBarnWatchWatchdog(armedAt);
  const silent = await barnWatchWatchdog.tickBarnWatchWatchdog(armedAt + 6 * 60 * 1000);
  assert.equal(silent.offline >= 1, true);
});

test("switching a foaling camera to watch cancels escalations and leaves history", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  await camerasJson({
    [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling("foalingstall2");
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner] } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: true } });

  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-cancel" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-cancel" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-cancel-1", ts: "2027-01-01T18:20:00.000Z", camera: "foalingstall2", type: "down_long", severity: "critical" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(created.data.eventId)), true);

  const switched = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  assert.equal(switched.data.mode, "watch");
  assert.equal(switched.data.watchdogEnabled, false);
  assert.equal(barnWatchEscalation.stagedEscalation(created.data.eventId).acknowledged, true);

  await sleep(1300);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/messages")), false);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), false);

  const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  assert.equal(history.data.some((row) => row.id === created.data.eventId), true);
  const banner = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(banner.data.some((row) => row.id === created.data.eventId), false);

  const audit = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring/audit`, { token: ownerToken });
  assert.equal(audit.status, 200, JSON.stringify(audit.data));
  assert.equal(audit.data.changes.some((row) => row.source === "mode_watch_cancel"), true);
});

test("delayed SMS and resumed escalations re-check watch mode before sending", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  await camerasJson({
    [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling("foalingstall2");
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner] } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true } });

  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    return new Response(JSON.stringify({ data: { id: "msg-delay" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-delay-1", ts: "2027-01-01T18:30:00.000Z", camera: "foalingstall2", type: "no_video", severity: "critical" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  barnWatchMonitor.setMonitoring(barnId, "foalingstall2", {
    ...barnWatchMonitor.getMonitoring(barnId, "foalingstall2"),
    mode: "watch",
    watchdogEnabled: false,
  });
  await sleep(1300);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/messages")), false);
  const staged = barnWatchEscalation.stagedEscalation(created.data.eventId);
  assert.equal(staged.acknowledged, true);
});

test("stall 1 foaling still caps up_down and leaves down_long uncapped", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling("foalingstall1");
  const monitoring = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(monitoring.data.mode, "foaling");
  assert.equal(monitoring.data.severityOverrides.up_down, "warning");
  assert.equal(monitoring.data.severityOverrides.down_long, undefined);

  const upDown = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-stall1-up", ts: "2027-01-01T18:40:00.000Z", camera: "foalingstall1", type: "up_down", severity: "critical" },
  });
  assert.equal(upDown.status, 200, JSON.stringify(upDown.data));
  assert.equal(upDown.data.severity, "warning");
  assert.equal(barnWatchEscalation.stagedEscalation(upDown.data.eventId), null);

  const downLong = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-stall1-down", ts: "2027-01-01T18:41:00.000Z", camera: "foalingstall1", type: "down_long", severity: "critical" },
  });
  assert.equal(downLong.status, 200, JSON.stringify(downLong.data));
  assert.equal(downLong.data.severity, "critical");
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(downLong.data.eventId)), true);
});

test("TEST alerts still send while a camera is in watch mode", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2" }],
  });
  await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });
  const fired = await call(`/api/barns/${barnId}/watch-test-alert`, { method: "POST", token: ownerToken });
  assert.equal(fired.status, 201, JSON.stringify(fired.data));
  const listed = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: memberToken });
  assert.equal(listed.data.some((event) => event.id === fired.data.eventId && event.test === true), true);
});

test("a failed monitoring read alerts only when the last known mode was foaling", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
    ],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling("foalingstall1");
  await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });

  barnWatchMonitor.markBarnWatchMonitorUnhydratedForTest();
  barnWatchSettingsStore.forceBarnWatchSettingsReadError("barn_watch_monitoring");
  assert.equal(barnWatchMonitor.cameraAutomaticAlertsAllowed(barnId, "foalingstall1"), true);
  assert.equal(barnWatchMonitor.cameraAutomaticAlertsAllowed(barnId, "foalingstall2"), false);
  assert.equal(barnWatchMonitor.watchdogOn(barnId, "foalingstall1"), true);
  assert.equal(barnWatchMonitor.watchdogOn(barnId, "foalingstall2"), false);

  barnWatchMonitor.forgetBarnWatchMonitorMemory();
  barnWatchSettingsStore.forceBarnWatchSettingsReadError("barn_watch_monitoring");
  await barnWatchMonitor.hydrateBarnWatchMonitor();
  assert.equal(barnWatchMonitor.barnWatchMonitorLoaded(), false);
  assert.equal(barnWatchMonitor.cameraAutomaticAlertsAllowed(barnId, "foalingstall1"), false);
  assert.equal(barnWatchMonitor.watchdogOn(barnId, "foalingstall2"), false);
  barnWatchSettingsStore.forceBarnWatchSettingsReadError(null);
});

test("a failed monitoring read keeps last known modes, skips seeding, and retries", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
    ],
  });
  await armFoaling("foalingstall1");
  await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });
  const before = await db.query(
    "select camera_id, mode, updated_at from barn_watch_monitoring where stable_id=$1 order by camera_id",
    [barnId],
  );

  barnWatchMonitor.markBarnWatchMonitorUnhydratedForTest();
  barnWatchSettingsStore.forceBarnWatchSettingsReadError("barn_watch_monitoring");
  await barnWatchMonitor.hydrateBarnWatchMonitor();
  assert.equal(barnWatchMonitor.barnWatchMonitorLoaded(), false);
  assert.equal(barnWatchMonitor.getMonitoring(barnId, "foalingstall1").mode, "foaling");
  assert.equal(barnWatchMonitor.getMonitoring(barnId, "foalingstall2").mode, "watch");
  assert.equal(barnWatchMonitor.cameraAutomaticAlertsAllowed(barnId, "foalingstall1"), true);
  assert.equal(barnWatchMonitor.cameraAutomaticAlertsAllowed(barnId, "foalingstall2"), false);

  const failed = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(failed.status, 503, JSON.stringify(failed.data));
  const during = await db.query(
    "select camera_id, mode, updated_at from barn_watch_monitoring where stable_id=$1 order by camera_id",
    [barnId],
  );
  assert.deepEqual(
    during.rows.map((row) => [row.camera_id, row.mode, String(row.updated_at)]),
    before.rows.map((row) => [row.camera_id, row.mode, String(row.updated_at)]),
  );

  barnWatchSettingsStore.forceBarnWatchSettingsReadError(null);
  await sleep(80);
  await barnWatchMonitor.hydrateBarnWatchMonitor();
  assert.equal(barnWatchMonitor.barnWatchMonitorLoaded(), true);
  assert.equal(barnWatchMonitor.getMonitoring(barnId, "foalingstall1").mode, "foaling");
});

test("a boot read failure seeds nothing and does not treat unknown cameras as foaling", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
    ],
  });
  await armFoaling("foalingstall1");
  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchCalls.resetBarnWatchCalls();
  barnWatchMonitor.forgetBarnWatchMonitorMemory();
  barnWatchDevices.resetBarnWatchDevices();
  barnWatchIngest.resetBarnWatchIngest();
  barnWatchEscalation.forgetBarnWatchEscalationRuntime();
  barnWatchWatchdog.resetBarnWatchWatchdog();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
    ],
  });
  process.env.FEATURE_BARN_WATCH = "on";
  barnWatchSettingsStore.forceBarnWatchSettingsReadError("barn_watch_monitoring");
  await barnWatchMonitor.hydrateBarnWatchMonitor();
  assert.equal(barnWatchMonitor.barnWatchMonitorLoaded(), false);
  assert.equal(barnWatchMonitor.cameraAutomaticAlertsAllowed(barnId, "foalingstall1"), false);
  assert.equal(barnWatchMonitor.watchdogOn(barnId, "foalingstall2"), false);
  const seeded = await db.query("select camera_id, mode from barn_watch_monitoring where stable_id=$1 order by camera_id", [barnId]);
  assert.equal(seeded.rows.find((row) => row.camera_id === "foalingstall1").mode, "foaling");
  barnWatchSettingsStore.forceBarnWatchSettingsReadError(null);
});

test("watch mode suppresses before pause, quiet, and rollup", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling("foalingstall2");
  const first = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: {
      id: "evt-pause-setup",
      ts: "2027-01-01T18:20:00.000Z",
      camera: "foalingstall2",
      type: "restless",
      severity: "warning",
    },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const paused = await call(`/api/barn-watch/${barnId}/alerts/${first.data.eventId}/action`, {
    method: "POST",
    token: ownerToken,
    body: { action: "cleaning", pauseMinutes: 30 },
  });
  assert.equal(paused.status, 200, JSON.stringify(paused.data));
  const watched = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });
  assert.equal(watched.status, 200, JSON.stringify(watched.data));
  const later = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: {
      id: "evt-watch-before-pause",
      ts: "2027-01-01T18:21:00.000Z",
      camera: "foalingstall2",
      type: "restless",
      severity: "warning",
    },
  });
  assert.equal(later.status, 200, JSON.stringify(later.data));
  assert.equal(later.data.suppressedReason, "watch_mode");
  const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  const stored = history.data.find((row) => row.id === later.data.eventId);
  assert.equal(stored.suppressedReason, "watch_mode");
});

test("opening a watch-mode live view does not raise an offline alert", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
    res.end("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n");
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamOrigin = "http://127.0.0.1:" + upstream.address().port;
  try {
    await camerasJson({
      [barnId]: [
        { id: "foalingstall1", name: "Foaling Stall 1", subUrl: upstreamOrigin + "/stall1.m3u8" },
        { id: "foalingstall2", name: "Foaling Stall 2", subUrl: upstreamOrigin + "/stall2.m3u8" },
      ],
    });
    process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
    await armFoaling("foalingstall1");
    const watched = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
      method: "PUT",
      token: ownerToken,
      body: { mode: "watch" },
    });
    assert.equal(watched.status, 200, JSON.stringify(watched.data));
    assert.equal(watched.data.mode, "watch");
    assert.equal(watched.data.watchdogEnabled, false);

    await call("/api/barn-watch/device/heartbeat", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: {
        type: "heartbeat",
        cameras: [
          { id: "foalingstall1", video_ok: true, ts: new Date().toISOString() },
          { id: "foalingstall2", video_ok: false, status: "no_video", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString() },
        ],
      },
    });

    const listed = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    const token = await call(`/api/barns/${barnId}/cameras/foalingstall2/token`, { method: "POST", token: ownerToken });
    assert.equal(token.status, 200, JSON.stringify(token.data));
    const live = await call(`/api/barns/${barnId}/cameras/foalingstall2/hls/index.m3u8?t=${encodeURIComponent(token.data.token)}`, { token: ownerToken });
    assert.equal(live.status, 200, live.text);
    const health = await call(`/api/barns/${barnId}/watch-health`, { token: ownerToken });
    assert.equal(health.status, 200, JSON.stringify(health.data));
    assert.equal(health.data.cameras.find((row) => row.cameraId === "foalingstall2").foaling, false);

    const posted = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: {
        id: "evt-stall2-offline",
        ts: new Date().toISOString(),
        camera: "foalingstall2",
        type: "foal_watch_offline",
        severity: "critical",
      },
    });
    assert.equal(posted.status, 200, JSON.stringify(posted.data));
    assert.equal(posted.data.suppressedReason, "watch_mode");

    const tick = await barnWatchWatchdog.tickBarnWatchWatchdog();
    assert.equal(tick.offline, 0);
    const offline = barnWatch.barnWatchEventsForBarn(barnId).filter((event) => event.type === "foal_watch_offline" && event.cameraId === "foalingstall2" && !event.resolvedAt);
    assert.equal(offline.length, 0, JSON.stringify(offline));
    const banner = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
    assert.equal(banner.data.some((row) => row.cameraId === "foalingstall2"), false, JSON.stringify(banner.data));
    const pushes = (await db.query("select body from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
    assert.equal(pushes.some((row) => /stopped watching Foaling Stall 2/i.test(String(row.body))), false);
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
  }
});
