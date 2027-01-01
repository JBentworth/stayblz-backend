const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";
delete process.env.FEATURE_BARN_WATCH;
delete process.env.BARN_WATCH_TEST_STREAM;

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
const heartbeatStore = require("../dist/lib/barnWatchHeartbeatStore");
const barnWatchConfig = require("../dist/lib/barnWatchConfig");
const barnWatchStaleAlerts = require("../dist/lib/barnWatchStaleAlerts");
const barnWatchEvents = require("../dist/lib/barnWatchEventStore");
const { randomUUID } = require("node:crypto");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";

let database, db, server, origin, barnId;
let ownerToken, managerToken;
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
  barnWatchFeedback.resetBarnWatchFeedback();
  heartbeatStore.resetBarnWatchHeartbeatStore();
  barnWatchConfig.resetBarnWatchConfigLog();
  barnWatchEvents.resetBarnWatchEventStore();
}

function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  resetAll();
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner-rel@example.test"],
    [manager, "manager-rel@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch', phone_e164=$4 where id=$1", [
      id,
      email,
      email.split("@")[0],
      id === owner ? "+15555550100" : "+15555550101",
    ]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Reliability Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager')",
    [barnId, owner, manager],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner-rel@example.test", displayName: "Owner", role: "member", email: "owner-rel@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager-rel@example.test", displayName: "Manager", role: "member", email: "manager-rel@example.test" });
  tokens.push(ownerToken, managerToken);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const token of tokens) auth.destroySession(token);
  delete process.env.FEATURE_BARN_WATCH;
  delete process.env.BARN_CAMERAS_JSON;
  delete process.env.BARN_WATCH_DEVICE_KEYS_JSON;
  delete process.env.BARN_WATCH_TEST_STREAM;
  barnWatchEscalation.useBarnWatchEscalationFetch(null);
  barnWatchCalls.useBarnWatchCallFetch(null);
  resetAll();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(pathName, { method = "GET", token, body, headers } = {}) {
  const response = await fetch(origin + pathName, {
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

test("invalid BARN_CAMERAS_JSON is reported and never treated as an empty healthy map", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  resetAll();
  process.env.BARN_CAMERAS_JSON = "{not-json";
  const parsed = barnWatchConfig.parseBarnCamerasJson();
  assert.equal(parsed.ok, false);
  assert.equal(parsed.issues[0].reason, "BARN_CAMERAS_JSON is not valid JSON");
  const status = await call("/api/status");
  assert.equal(status.data.barnWatch.configOk, false);
  assert.equal(status.data.barnWatch.camerasJsonParses, false);
  assert.equal(JSON.stringify(status.data).includes("{not-json"), false);
  const health = await call(`/api/barns/${barnId}/watch-health`, { token: ownerToken });
  assert.equal(health.status, 200, JSON.stringify(health.data));
  assert.equal(health.data.config.camerasJsonParses, false);
});

test("a bad camera upstream is misconfigured and does not become the test stream", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({
    [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2", subUrl: "not-a-url" }],
  });
  const camera = barnWatch.cameraForBarn(barnId, "foalingstall2");
  assert.equal(camera.misconfigured, true);
  assert.equal(camera.isTest, false);
  assert.equal(camera.upstreamHlsUrl, "");
  const listed = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(listed.data[0].status, "misconfigured");
  const health = await call(`/api/barns/${barnId}/watch-health`, { token: ownerToken });
  assert.equal(health.data.cameras[0].misconfigured, true);
  assert.equal(health.data.cameras[0].unhealthy, true);
});

test("startup grace still applies when stored heartbeat history exists", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2", subUrl: "https://example.test/stall-2.m3u8" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-rel" });
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date(Date.now() - 8 * 60 * 1000).toISOString(), video_ok: true },
  });
  barnWatchWatchdog.resetBarnWatchWatchdog();
  const duringGrace = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(duringGrace.offline, 0);
  barnWatchWatchdog.expireBarnWatchStartupGrace();
  const afterGrace = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(afterGrace.offline >= 1, true);
});

test("an unresolved foal_watch_offline auto-resolves after a healthy stable window and is recorded as recovered", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2", subUrl: "https://example.test/stall-2.m3u8" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-rel" });
  barnWatchWatchdog.expireBarnWatchStartupGrace();
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: true },
  });
  const opened = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(opened.offline >= 1, true);
  const event = barnWatch.barnWatchEventsForBarn(barnId).find((row) => row.type === "foal_watch_offline");
  assert.equal(Boolean(event), true);
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date().toISOString(), video_ok: true },
  });
  const activeBefore = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(activeBefore.data.some((row) => row.id === event.id), true);
  await barnWatchWatchdog.tickBarnWatchWatchdog();
  const resolved = await barnWatchWatchdog.tickBarnWatchWatchdog(Date.now() + 60_000);
  assert.equal(resolved.resolved >= 1, true);
  const after = barnWatch.barnWatchEventById(event.id);
  assert.equal(Boolean(after.resolvedAt), true);
  assert.match(String(after.title), /recovered at /);
  const stored = await db.query("select resolved_at, title from barn_watch_device_events where id=$1", [event.id]);
  assert.equal(Boolean(stored.rows[0].resolved_at), true);
  const activeAfter = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(activeAfter.data.some((row) => row.id === event.id), false);
  const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  const historyRow = history.data.find((row) => row.id === event.id);
  assert.match(historyRow.recoveryNote, /recovered at /);
  const health = await call(`/api/barns/${barnId}/watch-health`, { token: ownerToken });
  assert.equal(health.data.recovered.some((row) => row.eventId === event.id), true);
});

test("recovery SMS is sent only when the offline alarm actually texted or called", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.ESCALATION_SECONDS = "120";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  camerasJson({ [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2", subUrl: "https://example.test/stall-2.m3u8" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-rel" });
  barnWatchWatchdog.expireBarnWatchStartupGrace();
  providerCalls.length = 0;
  const stub = async (url, init) => {
    providerCalls.push({ url: String(url), body: JSON.parse(String(init?.body || "{}")) });
    return new Response(JSON.stringify({ data: { id: "msg-rel" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  barnWatchEscalation.useBarnWatchEscalationFetch(stub);
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: true },
  });
  await barnWatchWatchdog.tickBarnWatchWatchdog();
  const event = barnWatch.barnWatchEventsForBarn(barnId).find((row) => row.type === "foal_watch_offline");
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date().toISOString(), video_ok: true },
  });
  await barnWatchWatchdog.tickBarnWatchWatchdog();
  await barnWatchWatchdog.tickBarnWatchWatchdog(Date.now() + 60_000);
  assert.equal(providerCalls.some((row) => /watching .* again/i.test(row.body.text || "")), false);

  resetAll();
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.BARN_CAMERAS_JSON = JSON.stringify({ [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2", subUrl: "https://example.test/stall-2.m3u8" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-rel" });
  barnWatchWatchdog.expireBarnWatchStartupGrace();
  providerCalls.length = 0;
  barnWatchEscalation.useBarnWatchEscalationFetch(stub);
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: false, inApp: true } });
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: true },
  });
  await barnWatchWatchdog.tickBarnWatchWatchdog();
  const escalated = barnWatch.barnWatchEventsForBarn(barnId).find((row) => row.type === "foal_watch_offline");
  await barnWatchEscalation.handleBarnWatchAlert(escalated, "Foaling Stall 2");
  const staged = barnWatchEscalation.stagedEscalation(escalated.id);
  staged.step = 2;
  await barnWatchEscalation.notifyCameraBackOnline(barnId, "foalingstall2", "Foaling Stall 2", escalated.id);
  assert.equal(providerCalls.some((row) => /watching .* again/i.test(String(row.body.text || ""))), false);

  barnWatchEscalation.resetBarnWatchEscalation();
  await new Promise((resolve) => setTimeout(resolve, 80));
  await db.query(
    "insert into barn_watch_alert_attempts(event_id, stable_id, channel, recipient_user_id, status) values ($1,$2,'sms',$3,'sent')",
    [escalated.id, barnId, owner],
  );
  await barnWatchEscalation.notifyCameraBackOnline(barnId, "foalingstall2", "Foaling Stall 2", escalated.id);
  assert.equal(providerCalls.some((row) => /watching Foaling Stall 2 again/i.test(String(row.body.text || ""))), true);
  delete process.env.ESCALATION_SECONDS;
});

test("self-test checks each camera upstream and reports stream probes without secrets", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({
    [barnId]: [
      { id: "foalingstall2", name: "Foaling Stall 2", subUrl: "https://example.test/stall-2.m3u8" },
      { id: "bad-cam", name: "Bad cam", subUrl: "ftp://camera.example/live" },
    ],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-rel" });
  const ran = await call("/api/barn-watch/self-test", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: {},
  });
  assert.equal(ran.status, 503);
  assert.equal(ran.data.steps.some((step) => step.name === "upstream:foalingstall2" && step.ok === true), true);
  assert.equal(ran.data.steps.some((step) => step.name === "upstream:bad-cam" && step.ok === false), true);
  assert.equal(ran.data.steps.some((step) => step.name === "stream:foalingstall2" && step.blocking === false), true);
  assert.equal(JSON.stringify(ran.data).includes("example.test"), false);
  assert.equal(JSON.stringify(ran.data).includes("device-secret-rel"), false);
});

test("a watcher offline report while video is healthy is a transient blip and does not escalate", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2", subUrl: "https://example.test/stall-2.m3u8" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-rel" });
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date().toISOString(), video_ok: true },
  });
  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { id: "evt-blip-1", ts: new Date().toISOString(), camera: "foalingstall2", type: "foal_watch_offline", severity: "critical", details: {} },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  assert.equal(posted.data.blip, true);
  assert.equal(barnWatchEscalation.stagedEscalation(posted.data.eventId), null);
  const event = barnWatch.barnWatchEventById(posted.data.eventId);
  assert.equal(Boolean(event.resolvedAt), true);
  assert.equal(event.details.transientBlip, true);
  const active = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(active.data.some((row) => row.id === posted.data.eventId), false);
  const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  assert.equal(history.data.some((row) => row.id === posted.data.eventId), true);
  const again = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { id: "evt-blip-2", ts: new Date().toISOString(), camera: "foalingstall2", type: "foal_watch_offline", severity: "critical", details: {} },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.blip, true);
  assert.equal(barnWatch.barnWatchEventsForBarn(barnId).filter((row) => row.type === "foal_watch_offline" && !row.resolvedAt).length, 0);
});

test("a watcher offline report escalates only after the backend confirms the outage", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.BARN_WATCH_OFFLINE_CONFIRM_MS = "60000";
  camerasJson({ [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2", subUrl: "https://example.test/stall-2.m3u8" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-rel" });
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date().toISOString(), video_ok: false, status: "no_video" },
  });
  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { id: "evt-confirm-1", ts: new Date().toISOString(), camera: "foalingstall2", type: "foal_watch_offline", severity: "critical", details: {} },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  assert.equal(posted.data.confirming, true);
  assert.equal(barnWatchEscalation.stagedEscalation(posted.data.eventId), null);
  const repeat = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { id: "evt-confirm-2", ts: new Date().toISOString(), camera: "foalingstall2", type: "no_video", severity: "critical", details: {} },
  });
  assert.equal(repeat.data.debounced, true);
  await barnWatchWatchdog.tickBarnWatchWatchdog(Date.now() + 30_000);
  assert.equal(barnWatchEscalation.stagedEscalation(posted.data.eventId), null);
  await barnWatchWatchdog.tickBarnWatchWatchdog(Date.now() + 61_000);
  const confirmed = barnWatch.barnWatchEventById(posted.data.eventId);
  assert.equal(confirmed.severity, "critical");
  assert.equal(Boolean(confirmed.resolvedAt), false);
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(posted.data.eventId)), true);
  const active = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(active.data.some((row) => row.id === posted.data.eventId), true);
  delete process.env.BARN_WATCH_OFFLINE_CONFIRM_MS;
});

async function insertOpenEvent({ cameraId, type, severity, at, title }) {
  const id = randomUUID();
  await db.query(
    `insert into barn_watch_device_events
      (id, stable_id, camera_id, event_ts, type, severity, title, acknowledged_at, resolved_at)
     values ($1,$2,$3,$4,$5,$6,$7,null,null)`,
    [id, barnId, cameraId, at, type, severity, title ?? type],
  );
  return id;
}

test("startup sweep recovers every older open offline alert when camera health is OK", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1", subUrl: "https://example.test/stall-1.m3u8" },
      { id: "foalingstall2", name: "Foaling Stall 2", subUrl: "https://example.test/stall-2.m3u8" },
    ],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-rel" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const offlineIds = [];
  for (let i = 0; i < 3; i += 1) {
    offlineIds.push(await insertOpenEvent({
      cameraId: "foalingstall2",
      type: "foal_watch_offline",
      severity: "critical",
      at: new Date(Date.parse(old) + i * 1000).toISOString(),
      title: "Barn Watch has stopped watching Foaling Stall 2",
    }));
  }
  const downLong = await insertOpenEvent({
    cameraId: "foalingstall1",
    type: "down_long",
    severity: "critical",
    at: old,
    title: "Foaling Stall 1 down_long",
  });
  const restlessOld = await insertOpenEvent({
    cameraId: "foalingstall2",
    type: "restless",
    severity: "warning",
    at: old,
  });
  const restlessNew = await insertOpenEvent({
    cameraId: "foalingstall2",
    type: "restless",
    severity: "warning",
    at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  });
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: {
      type: "heartbeat",
      cameras: [
        { id: "foalingstall1", video_ok: true, last_frame_age_s: 1, ts: new Date().toISOString() },
        { id: "foalingstall2", video_ok: true, last_frame_age_s: 1, ts: new Date().toISOString() },
      ],
    },
  });
  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchEvents.forgetBarnWatchEventMemory();
  const health = await call(`/api/barns/${barnId}/watch-health`, { token: ownerToken });
  assert.equal(health.status, 200, JSON.stringify(health.data));
  const active = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  for (const id of offlineIds) {
    assert.equal(active.data.some((row) => row.id === id), false);
    const stored = await db.query("select resolved_at, title from barn_watch_device_events where id=$1", [id]);
    assert.equal(Boolean(stored.rows[0].resolved_at), true);
    assert.match(String(stored.rows[0].title), /recovered at /);
  }
  assert.equal(active.data.some((row) => row.id === downLong), true);
  const critical = await db.query("select resolved_at, acknowledged_at from barn_watch_device_events where id=$1", [downLong]);
  assert.equal(critical.rows[0].resolved_at, null);
  assert.equal(critical.rows[0].acknowledged_at, null);
  assert.equal(active.data.some((row) => row.id === restlessNew), true);
  const collapsed = await db.query("select resolved_at, details from barn_watch_device_events where id=$1", [restlessOld]);
  assert.equal(Boolean(collapsed.rows[0].resolved_at), true);
  const again = await barnWatchStaleAlerts.sweepBarnWatchStaleAlerts(barnId);
  assert.equal(again.recovered, 0);
  const stillCritical = barnWatch.barnWatchEventById(downLong);
  assert.equal(Boolean(stillCritical && !stillCritical.resolvedAt && !stillCritical.acknowledgedAt), true);
});

test("unhealthy camera collapses duplicate offline alerts and leaves one open", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({ [barnId]: [{ id: "foalingstall2", name: "Foaling Stall 2", subUrl: "https://example.test/stall-2.m3u8" }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-rel" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    ids.push(await insertOpenEvent({
      cameraId: "foalingstall2",
      type: "foal_watch_offline",
      severity: "critical",
      at: new Date(Date.now() - (3 - i) * 60 * 1000).toISOString(),
    }));
  }
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-rel" },
    body: { type: "heartbeat", camera: "foalingstall2", ts: new Date().toISOString(), video_ok: false, status: "no_video" },
  });
  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchEvents.forgetBarnWatchEventMemory();
  await barnWatch.hydrateBarnWatchEventLog();
  const swept = await barnWatchStaleAlerts.sweepBarnWatchStaleAlerts(barnId);
  assert.equal(swept.collapsed, 2);
  const open = [];
  for (const id of ids) {
    const row = await db.query("select resolved_at from barn_watch_device_events where id=$1", [id]);
    if (!row.rows[0].resolved_at) open.push(id);
  }
  assert.equal(open.length, 1);
  assert.equal(open[0], ids[2]);
});

test("server-logs workflow reports Barn Watch env presence without values", () => {
  const text = fs.readFileSync(path.join(__dirname, "../.github/workflows/server-logs.yml"), "utf8");
  assert.match(text, /SERVER_LOGS barn-watch env presence/);
  assert.match(text, /BARN_CAMERAS_JSON/);
  assert.match(text, /BARN_WATCH_TOKEN_SECRET/);
  assert.match(text, /BARN_WATCH_DEVICE_KEYS_JSON/);
  assert.match(text, /present=/);
  assert.match(text, /length=/);
  assert.match(text, /entries=/);
  assert.match(text, /parses=/);
  assert.doesNotMatch(text, /console\.log\([^)]*BARN_CAMERAS_JSON/);
});
