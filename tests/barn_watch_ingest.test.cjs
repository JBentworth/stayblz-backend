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
const barnWatchCache = require("../dist/lib/barnWatchCache");
const barnWatchCapture = require("../dist/lib/barnWatchEventCapture");

const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";
const stranger = "d4444444-4444-4444-8444-444444444444";

let database, db, server, origin, barnId, otherBarnId;
let ownerToken, managerToken, memberToken, strangerToken;
let upstream, upstreamOrigin;
const snapshotHits = { count: 0, hang: false };
const hangingSnapshots = [];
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
  barnWatchCache.resetBarnWatchCache();
  barnWatchCapture.resetBarnWatchEventCapture();
  snapshotHits.count = 0;
  snapshotHits.hang = false;
  while (hangingSnapshots.length) {
    const res = hangingSnapshots.pop();
    res.destroy();
  }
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
    [owner, "owner-ingest@example.test"],
    [manager, "manager-ingest@example.test"],
    [member, "member-ingest@example.test"],
    [stranger, "stranger-ingest@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch' where id=$1", [id, email, email.split("@")[0]]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  otherBarnId = (await db.query("insert into member_stables(name, owner_id) values ('Other Barn', $1) returning id", [stranger])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($1,$4,'Member','member'), ($5,$6,'Stranger','owner')",
    [barnId, owner, manager, member, otherBarnId, stranger],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner-ingest@example.test", displayName: "Owner", role: "member", email: "owner-ingest@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager-ingest@example.test", displayName: "Manager", role: "member", email: "manager-ingest@example.test" });
  memberToken = auth.createSession({ id: member, username: "member-ingest@example.test", displayName: "Member", role: "member", email: "member-ingest@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger-ingest@example.test", displayName: "Stranger", role: "member", email: "stranger-ingest@example.test" });
  tokens.push(ownerToken, managerToken, memberToken, strangerToken);
  upstream = http.createServer((req, res) => {
    if (req.url === "/live.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n");
      return;
    }
    if (req.url === "/snap.jpg") {
      snapshotHits.count += 1;
      if (snapshotHits.hang) {
        hangingSnapshots.push(res);
        return;
      }
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.end(TINY_JPEG);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamOrigin = "http://127.0.0.1:" + upstream.address().port;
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
  await new Promise((resolve) => upstream.close(resolve));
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

async function armFoaling(id = barnId, camera = "stall-1", token = ownerToken) {
  await call(`/api/barns/${id}/cameras/${camera}/monitoring`, {
    method: "PUT",
    token,
    body: { mode: "foaling", sensitivity: "high" },
  });
}

test("device heartbeat stores per-camera video state and stays barn scoped", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({
    [barnId]: "device-secret-1",
    [otherBarnId]: "device-secret-2",
  });
  const beat = await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "heartbeat", camera: "stall-1", ts: "2027-01-01T08:00:00.000Z", video_ok: true, last_frame_age_s: 1.5, fps: 8 },
  });
  assert.equal(beat.status, 200, JSON.stringify(beat.data));
  assert.equal(beat.data.camera.id, "stall-1");
  assert.equal(beat.data.camera.videoOk, true);
  assert.equal(beat.data.camera.lastFrameAgeS, 1.5);
  const stored = barnWatchIngest.cameraHeartbeat(barnId, "stall-1");
  assert.equal(stored.videoOk, true);
  assert.equal(stored.lastFrameAgeS, 1.5);
  const crossed = await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "heartbeat", camera: "other-stall", ts: "2027-01-01T08:00:00.000Z", video_ok: true, last_frame_age_s: 1 },
  });
  assert.equal(crossed.status, 404);
});

test("device events dedupe retries and reject cameras outside the device barn", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({
    [barnId]: "device-secret-1",
    [otherBarnId]: "device-secret-2",
  });
  const body = {
    ts: "2027-01-01T09:00:00.000Z",
    camera: "stall-1",
    type: "restless",
    severity: "info",
    details: { n: 1 },
  };
  const first = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body,
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.duplicate, false);
  const retry = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body,
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.eventId, first.data.eventId);
  const foreign = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { ...body, camera: "other-stall", ts: "2027-01-01T09:01:00.000Z" },
  });
  assert.equal(foreign.status, 404);
  const otherKey = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-2" },
    body: { ...body, camera: "stall-1", ts: "2027-01-01T09:02:00.000Z" },
  });
  assert.equal(otherKey.status, 404);
  const batch = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: [
      { ts: "2027-01-01T09:03:00.000Z", camera: "stall-1", type: "up_down", severity: "info", details: {} },
      { ts: "2027-01-01T09:00:00.000Z", camera: "stall-1", type: "restless", severity: "info", details: { n: 1 } },
    ],
  });
  assert.equal(batch.status, 200, JSON.stringify(batch.data));
  assert.equal(batch.data.results[1].duplicate, true);
});

test("dead-man opens one offline alert and resolves when heartbeats recover", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.ESCALATION_SECONDS = "30";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  const staleTs = new Date(Date.now() - 6 * 60 * 1000).toISOString();
  const beat = await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "heartbeat", camera: "stall-1", ts: staleTs, video_ok: true, last_frame_age_s: 2 },
  });
  assert.equal(beat.status, 200, JSON.stringify(beat.data));
  const first = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(first.offline, 1);
  const opened = barnWatch.barnWatchEventsForBarn(barnId).filter((event) => event.type === "foal_watch_offline");
  assert.equal(opened.length, 1);
  assert.match(opened[0].title, /Barn Watch has stopped watching/);
  const second = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(second.offline, 0);
  assert.equal(barnWatch.barnWatchEventsForBarn(barnId).filter((event) => event.type === "foal_watch_offline").length, 1);
  const recovered = await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "heartbeat", camera: "stall-1", ts: new Date().toISOString(), video_ok: true, last_frame_age_s: 0.4 },
  });
  assert.equal(recovered.status, 200);
  const resolved = await barnWatchWatchdog.tickBarnWatchWatchdog();
  assert.equal(resolved.resolved, 1);
  const after = barnWatch.barnWatchEventById(opened[0].id);
  assert.equal(Boolean(after.resolvedAt), true);
  const notices = (await db.query("select body from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
  assert.equal(notices.some((row) => /watching restored/i.test(row.body)), true);
});

test("critical escalation goes in-app, then SMS, then call, and an ack stops the rest", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [manager, "+15555550101"]);
  assert.equal((await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner, manager] } })).status, 200);
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: true } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: managerToken, body: { sms: true, call: true } });

  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-" + placed.length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-" + placed.length } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { ts: "2027-01-01T10:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(placed.length, 0);
  const ownerAlerts = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
  assert.equal(ownerAlerts.length >= 1, true);
  await sleep(1200);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/messages")), true);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), false);
  await sleep(1200);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), true);
  const ack = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/ack`, { method: "POST", token: memberToken });
  assert.equal(ack.status, 200, JSON.stringify(ack.data));
  const afterAck = placed.length;
  await sleep(1300);
  assert.equal(placed.length, afterAck);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/attempts`, { token: managerToken })).status, 403);
  const attempts = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/attempts`, { token: ownerToken });
  assert.equal(attempts.status, 200, JSON.stringify(attempts.data));
  assert.equal(attempts.data.attempts.some((row) => row.channel === "in_app"), true);
  assert.equal(attempts.data.attempts.some((row) => row.channel === "sms"), true);
  assert.equal(attempts.data.attempts.some((row) => row.channel === "push" && row.status === "provider not configured"), true);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/ack`, { method: "POST", token: strangerToken })).status, 403);
});

test("test alerts are marked TEST and the daily schedule stays off until the owner enables it", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  const schedule = await call(`/api/barns/${barnId}/watch-test-schedule`, { token: ownerToken });
  assert.equal(schedule.status, 200, JSON.stringify(schedule.data));
  assert.equal(schedule.data.enabled, false);
  assert.equal(schedule.data.time, "20:00");
  assert.equal(schedule.data.timezone, "America/Denver");
  assert.equal((await call(`/api/barns/${barnId}/watch-test-schedule`, { token: managerToken })).status, 403);
  const saved = await call(`/api/barns/${barnId}/watch-test-schedule`, {
    method: "PUT",
    token: ownerToken,
    body: { enabled: false, time: "20:00", timezone: "America/Denver" },
  });
  assert.equal(saved.status, 200);
  assert.equal((await call(`/api/barns/${barnId}/watch-test-alert`, { method: "POST", token: managerToken })).status, 403);
  const fired = await call(`/api/barns/${barnId}/watch-test-alert`, { method: "POST", token: ownerToken });
  assert.equal(fired.status, 201, JSON.stringify(fired.data));
  assert.equal(fired.data.test, true);
  assert.match(fired.data.title, /^TEST: Barn Watch daily check for Watch Barn\. Reply SEEN$/);
  const listed = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: memberToken });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.some((event) => event.id === fired.data.eventId && event.test === true), true);
  const ownerAlerts = (await db.query("select body from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
  assert.equal(ownerAlerts.some((row) => String(row.body).includes("TEST:")), true);
  const ack = await call(`/api/barns/${barnId}/watch-events/${fired.data.eventId}/ack`, { method: "POST", token: ownerToken });
  assert.equal(ack.status, 200);
  const attempts = await call(`/api/barns/${barnId}/watch-events/${fired.data.eventId}/attempts`, { token: ownerToken });
  assert.equal(attempts.data.test, true);
  assert.equal(attempts.data.testAcked, true);
  assert.equal(attempts.data.testAckedBy, owner);
});

test("warn events notify in-app and info events stay logged", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  const before = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows.length;
  const info = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { ts: "2027-01-01T11:00:00.000Z", camera: "stall-1", type: "restless", severity: "info", details: {} },
  });
  assert.equal(info.status, 200, JSON.stringify(info.data));
  const afterInfo = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows.length;
  assert.equal(afterInfo, before);
  const warn = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { ts: "2027-01-01T11:01:00.000Z", camera: "stall-1", type: "up_down", severity: "warn", details: {} },
  });
  assert.equal(warn.status, 200, JSON.stringify(warn.data));
  const afterWarn = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows.length;
  assert.equal(afterWarn > afterInfo, true);
  assert.equal(barnWatchEscalation.stagedEscalation(warn.data.eventId), null);
});

test("video_restored resolves an open offline alert", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "heartbeat", camera: "stall-1", ts: new Date(Date.now() - 6 * 60 * 1000).toISOString(), video_ok: false, last_frame_age_s: 40 },
  });
  await barnWatchWatchdog.tickBarnWatchWatchdog();
  const opened = barnWatchWatchdog.openOfflineEventId(barnId, "stall-1");
  assert.equal(typeof opened, "string");
  const restored = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { ts: "2027-01-01T12:00:00.000Z", camera: "stall-1", type: "video_restored", severity: "info", details: {} },
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
  assert.equal(barnWatchWatchdog.openOfflineEventId(barnId, "stall-1"), null);
  assert.equal(Boolean(barnWatch.barnWatchEventById(opened).resolvedAt), true);
});

test("push subscription routes stay behind the barn watch flag", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  const saved = await call("/api/me/push-subscriptions", {
    method: "POST",
    token: ownerToken,
    body: {
      endpoint: "https://fcm.googleapis.com/fcm/send/barn-watch-test",
      keys: { p256dh: "abcdefghijklmnopqrstuvwxyz0123456789ABCD", auth: "authauth" },
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const removed = await call("/api/me/push-subscriptions", {
    method: "DELETE",
    token: ownerToken,
    body: { endpoint: "https://fcm.googleapis.com/fcm/send/barn-watch-test" },
  });
  assert.equal(removed.status, 200);
  delete process.env.FEATURE_BARN_WATCH;
  assert.equal((await call("/api/me/push-subscriptions", { method: "POST", token: ownerToken, body: {} })).status, 404);
});

test("device routes accept a Bearer token and heartbeat extras are owner-visible", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const beat = await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1" },
    body: {
      type: "heartbeat",
      camera: "foalingstall1",
      ts: "2027-01-01T13:00:00.000Z",
      video_ok: true,
      last_frame_age_s: 0.8,
      fps_sampled: 7.5,
      cpu: 0.22,
      mem: 0.41,
      producer_ok: true,
      producer_status: "ok",
      pending_events: 2,
      uptime_s: 99,
    },
  });
  assert.equal(beat.status, 200, JSON.stringify(beat.data));
  assert.equal(beat.data.camera.fpsSampled, 7.5);
  assert.equal(beat.data.camera.producerOk, true);
  assert.equal((await call(`/api/barns/${barnId}/watch-heartbeats`, { token: managerToken })).status, 403);
  const listed = await call(`/api/barns/${barnId}/watch-heartbeats`, { token: ownerToken });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data[0].cameraId, "foalingstall1");
  assert.equal(listed.data[0].pendingEvents, 2);
  assert.equal(listed.data[0].uptimeS, 99);
  assert.equal(listed.data[0].producerStatus, "ok");
});

test("event ids dedupe, warning is accepted, and foalingstall1 still caps up_down", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling(barnId, "foalingstall1");
  const monitoring = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(monitoring.data.severityOverrides.up_down, "warning");
  assert.equal(monitoring.data.severityOverrides.down_long, undefined);
  const body = {
    id: "evt-down-1",
    ts: "2027-01-01T14:00:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "critical",
    details: { seconds: 90 },
    snapshot: "barn/foalingstall1/snap.jpg",
  };
  const first = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { Authorization: "Bearer device-secret-1", "Idempotency-Key": "evt-down-1" },
    body,
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.duplicate, false);
  assert.equal(first.data.severity, "critical");
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(first.data.eventId)), true);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${first.data.eventId}/ack`, { method: "POST", token: ownerToken })).status, 200);
  const retry = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1", "Idempotency-Key": "evt-down-1" },
    body,
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.duplicate, true);
  const warn = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-warn-1", ts: "2027-01-01T14:01:00.000Z", camera: "foalingstall1", type: "up_down", severity: "warn", details: {} },
  });
  assert.equal(warn.status, 200, JSON.stringify(warn.data));
  assert.equal(warn.data.severity, "warning");
  const upDownCritical = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-updown-crit-1", ts: "2027-01-01T14:02:00.000Z", camera: "foalingstall1", type: "up_down", severity: "critical", details: {} },
  });
  assert.equal(upDownCritical.status, 200, JSON.stringify(upDownCritical.data));
  assert.equal(upDownCritical.data.severity, "warning");
  assert.equal(barnWatchEscalation.stagedEscalation(upDownCritical.data.eventId), null);
});

test("foalingstall1 critical down_long escalates in-app, then SMS, then call", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling(barnId, "foalingstall1");
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [manager, "+15555550101"]);
  assert.equal((await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner, manager] } })).status, 200);
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: true } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: managerToken, body: { sms: true, call: true } });

  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-stall1-" + placed.length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-stall1-" + placed.length } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-stall1-down-long", ts: "2027-01-01T14:30:00.000Z", camera: "foalingstall1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.severity, "critical");
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(created.data.eventId)), true);
  assert.equal(placed.length, 0);
  const ownerAlerts = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
  assert.equal(ownerAlerts.length >= 1, true);
  await sleep(1200);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/messages")), true);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), false);
  await sleep(1200);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), true);
  const attempts = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/attempts`, { token: ownerToken });
  assert.equal(attempts.status, 200, JSON.stringify(attempts.data));
  assert.equal(attempts.data.attempts.some((row) => row.channel === "in_app"), true);
  assert.equal(attempts.data.attempts.some((row) => row.channel === "sms"), true);
  assert.equal(attempts.data.attempts.some((row) => row.channel === "call"), true);
  const ack = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/ack`, { method: "POST", token: ownerToken });
  assert.equal(ack.status, 200, JSON.stringify(ack.data));
});

test("oversized JPEG snapshots return 413 and no_video critical escalates until restored", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.ESCALATION_SECONDS = "30";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  const huge = Buffer.alloc(512 * 1024 + 8, 1);
  huge[0] = 0xff;
  huge[1] = 0xd8;
  const tooBig = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: {
      id: "evt-snap-1",
      ts: "2027-01-01T15:00:00.000Z",
      camera: "stall-1",
      type: "restless",
      severity: "info",
      snapshot: huge.toString("base64"),
    },
  });
  assert.equal(tooBig.status, 413, JSON.stringify(tooBig.data));
  const lost = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-novideo-1", ts: "2027-01-01T15:01:00.000Z", camera: "stall-1", type: "no_video", severity: "critical", details: {} },
  });
  assert.equal(lost.status, 200, JSON.stringify(lost.data));
  assert.equal(lost.data.severity, "critical");
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(lost.data.eventId)), true);
  const restored = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-restored-1", ts: "2027-01-01T15:02:00.000Z", camera: "stall-1", type: "video_restored", severity: "info", details: {} },
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
  assert.equal(Boolean(barnWatch.barnWatchEventById(lost.data.eventId).resolvedAt), true);
  assert.equal(barnWatchEscalation.stagedEscalation(lost.data.eventId).acknowledged, true);
});

test("voice calls use the voice number and SMS stays on the Stayblz sender", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "sms-key";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.TELNYX_VOICE_API_KEY = "voice-key";
  process.env.TELNYX_VOICE_FROM_NUMBER = "+15555550888";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_OUTBOUND_VOICE_PROFILE_ID = "voice-profile";
  process.env.ESCALATION_SECONDS = "1";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner] } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: true } });
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({
      url: String(url),
      auth: String(init.headers?.Authorization || init.headers?.authorization || ""),
      body: JSON.parse(String(init.body || "{}")),
    });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-voice" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-sms" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "evt-split-1", ts: "2027-01-01T16:00:00.000Z", camera: "stall-1", type: "no_video", severity: "critical", details: {} },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  const sms = placed.find((row) => row.url.endsWith("/v2/messages"));
  assert.equal(Boolean(sms), true);
  assert.equal(sms.auth, "Bearer sms-key");
  assert.equal(sms.body.from, "+15555550999");
  await sleep(1200);
  const voice = placed.find((row) => row.url.endsWith("/v2/calls"));
  assert.equal(Boolean(voice), true);
  assert.equal(voice.auth, "Bearer voice-key");
  assert.equal(voice.body.from, "+15555550888");
  assert.equal(voice.body.outbound_voice_profile_id, "voice-profile");
  delete process.env.TELNYX_VOICE_API_KEY;
  delete process.env.TELNYX_VOICE_FROM_NUMBER;
  delete process.env.TELNYX_OUTBOUND_VOICE_PROFILE_ID;
});

test("owner test call rings only the requesting owner", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "sms-key";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_VOICE_API_KEY = "voice-key";
  process.env.TELNYX_VOICE_FROM_NUMBER = "+15555550888";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  const placed = [];
  barnWatchCalls.useBarnWatchCallFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")), auth: String(init.headers?.Authorization || "") });
    return new Response(JSON.stringify({ data: { call_control_id: "cc-owner" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  assert.equal((await call(`/api/barns/${barnId}/watch-test-alert?channel=call&to=me`, { method: "POST", token: managerToken })).status, 403);
  const fired = await call(`/api/barns/${barnId}/watch-test-alert?channel=call&to=me`, { method: "POST", token: ownerToken });
  assert.equal(fired.status, 201, JSON.stringify(fired.data));
  assert.equal(fired.data.channel, "call");
  assert.equal(fired.data.placed, true);
  assert.equal(placed.length, 1);
  assert.equal(placed[0].url.endsWith("/v2/calls"), true);
  assert.equal(placed[0].body.to, "+15555550100");
  assert.equal(placed[0].body.from, "+15555550888");
  assert.equal(placed.some((row) => row.url.endsWith("/v2/messages")), false);
  delete process.env.TELNYX_VOICE_API_KEY;
  delete process.env.TELNYX_VOICE_FROM_NUMBER;
});

test("alert prefs default every channel on and keep an explicit off", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  const ownerPrefs = await call(`/api/barns/${barnId}/watch-alerts/me`, { token: ownerToken });
  assert.equal(ownerPrefs.status, 200, JSON.stringify(ownerPrefs.data));
  assert.deepEqual(ownerPrefs.data, { inApp: true, push: true, sms: true, email: true, call: true });
  const managerPrefs = await call(`/api/barns/${barnId}/watch-alerts/me`, { token: managerToken });
  assert.equal(managerPrefs.status, 200, JSON.stringify(managerPrefs.data));
  assert.deepEqual(managerPrefs.data, { inApp: true, push: true, sms: true, email: true, call: true });
  const saved = await call(`/api/barns/${barnId}/watch-alerts/me`, {
    method: "PUT",
    token: ownerToken,
    body: { sms: false },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(saved.data, { inApp: true, push: true, sms: false, email: true, call: true });
  const again = await call(`/api/barns/${barnId}/watch-alerts/me`, { token: ownerToken });
  assert.deepEqual(again.data, { inApp: true, push: true, sms: false, email: true, call: true });
  const managerAgain = await call(`/api/barns/${barnId}/watch-alerts/me`, { token: managerToken });
  assert.deepEqual(managerAgain.data, { inApp: true, push: true, sms: true, email: true, call: true });
});

test("owner channel test alerts only the requesting owner", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "sms-key";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.TELNYX_VOICE_API_KEY = "voice-key";
  process.env.TELNYX_VOICE_FROM_NUMBER = "+15555550888";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [manager, "+15555550101"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [member, "+15555550102"]);
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-owner-channels" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-owner-channels" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  assert.equal((await call(`/api/barns/${barnId}/watch-test-alert?channels=push,sms,call`, { method: "POST", token: managerToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/watch-test-alert?channels=push,fax`, { method: "POST", token: ownerToken })).status, 400);
  const memberBefore = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [member])).rows.length;
  const managerBefore = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [manager])).rows.length;
  const fired = await call(`/api/barns/${barnId}/watch-test-alert?channels=push,sms,call`, { method: "POST", token: ownerToken });
  assert.equal(fired.status, 201, JSON.stringify(fired.data));
  assert.equal(fired.data.test, true);
  assert.equal(fired.data.to, "me");
  assert.match(fired.data.title, /^TEST: Barn Watch alert check for Watch Barn\. Reply SEEN$/);
  assert.equal(fired.data.channels.push.delivered, true);
  assert.equal(fired.data.channels.sms.delivered, true);
  assert.equal(fired.data.channels.sms.id, "msg-owner-channels");
  assert.equal(fired.data.channels.call.placed, true);
  assert.equal(fired.data.channels.call.callControlId, "cc-owner-channels");
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/messages")).length, 1);
  assert.equal(placed.find((row) => row.url.endsWith("/v2/messages")).body.to, "+15555550100");
  assert.match(placed.find((row) => row.url.endsWith("/v2/messages")).body.text, /^TEST:/);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, 1);
  assert.equal(placed.find((row) => row.url.endsWith("/v2/calls")).body.to, "+15555550100");
  const ownerAlerts = (await db.query("select body from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
  assert.equal(ownerAlerts.some((row) => String(row.body).includes("TEST: Barn Watch alert check")), true);
  assert.equal((await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [member])).rows.length, memberBefore);
  assert.equal((await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [manager])).rows.length, managerBefore);
  barnWatchEscalation.useBarnWatchEscalationFetch(null);
  delete process.env.TELNYX_VOICE_API_KEY;
  delete process.env.TELNYX_VOICE_FROM_NUMBER;
  delete process.env.TELNYX_MESSAGING_PROFILE_ID;
});

test("production call webhook URL uses the API host and the #579 path", async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  assert.equal(barnWatchCalls.barnWatchCallWebhookUrl(), "https://api.stayblz-app.com/api/barns/watch-calls/webhook");
  process.env.NODE_ENV = previous;
});

async function armCaptureCamera() {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{
      id: "stall-1",
      name: "Foaling stall",
      subUrl: upstreamOrigin + "/live.m3u8",
      snapshotUrl: upstreamOrigin + "/snap.jpg",
    }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
}

async function postCaptureEvent({ id, ts, type = "restless", severity = "warning", snapshot }) {
  return call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1", "Idempotency-Key": id },
    body: {
      id,
      ts,
      camera: "stall-1",
      type,
      severity,
      details: {},
      ...(snapshot ? { snapshot } : {}),
    },
  });
}

test("fallback capture stores one camera frame without delaying the alert", async () => {
  await armCaptureCamera();
  snapshotHits.hang = true;
  const started = Date.now();
  const created = await postCaptureEvent({ id: "evt-capture-slow", ts: new Date().toISOString() });
  const elapsed = Date.now() - started;
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(elapsed < 3000, true, `alert path took ${elapsed}ms`);
  await barnWatchCapture.waitForBarnWatchEventCaptures();
  assert.equal(snapshotHits.count >= 1, true);
  const stored = await db.query("select event_id from barn_watch_event_snapshots where event_id=$1", [created.data.eventId]);
  assert.equal(stored.rows.length, 0);
  snapshotHits.hang = false;
});

test("fallback capture stores a JPEG for a new event and a silently stored watch-mode event", async () => {
  await armCaptureCamera();
  const created = await postCaptureEvent({ id: "evt-capture-live", ts: new Date().toISOString() });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await barnWatchCapture.waitForBarnWatchEventCaptures();
  const stored = await db.query("select jpeg_base64 from barn_watch_event_snapshots where event_id=$1", [created.data.eventId]);
  assert.equal(stored.rows.length, 1);
  const listed = await call(`/api/barns/${barnId}/watch-events`, { token: memberToken });
  const row = listed.data.find((event) => event.id === created.data.eventId);
  assert.equal(row.hasSnapshot, true);
  assert.equal(row.snapshotStatus, "available");

  await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch", sensitivity: "high" },
  });
  const silent = await postCaptureEvent({ id: "evt-capture-watch", ts: new Date().toISOString() });
  assert.equal(silent.status, 200, JSON.stringify(silent.data));
  assert.equal(silent.data.suppressedReason, "watch_mode");
  await barnWatchCapture.waitForBarnWatchEventCaptures();
  const silentStored = await db.query("select event_id from barn_watch_event_snapshots where event_id=$1", [silent.data.eventId]);
  assert.equal(silentStored.rows.length, 1);
});

test("fallback capture skips watcher JPEGs, duplicates, delayed events, offline events, and test cameras", async () => {
  await armCaptureCamera();
  const watcher = await postCaptureEvent({
    id: "evt-capture-watcher",
    ts: new Date().toISOString(),
    snapshot: TINY_JPEG.toString("base64"),
  });
  assert.equal(watcher.status, 200, JSON.stringify(watcher.data));
  await barnWatchCapture.waitForBarnWatchEventCaptures();
  assert.equal(snapshotHits.count, 0);

  const first = await postCaptureEvent({ id: "evt-capture-dup", ts: new Date().toISOString() });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  await barnWatchCapture.waitForBarnWatchEventCaptures();
  const hitsAfterFirst = snapshotHits.count;
  assert.equal(hitsAfterFirst >= 1, true);
  const dup = await postCaptureEvent({ id: "evt-capture-dup", ts: new Date().toISOString() });
  assert.equal(dup.status, 200, JSON.stringify(dup.data));
  assert.equal(dup.data.duplicate, true);
  await barnWatchCapture.waitForBarnWatchEventCaptures();
  assert.equal(snapshotHits.count, hitsAfterFirst);

  const delayed = await postCaptureEvent({
    id: "evt-capture-old",
    ts: new Date(Date.now() - 120_000).toISOString(),
  });
  assert.equal(delayed.status, 200, JSON.stringify(delayed.data));
  await barnWatchCapture.waitForBarnWatchEventCaptures();
  assert.equal(snapshotHits.count, hitsAfterFirst);
  const delayedStored = await db.query("select event_id from barn_watch_event_snapshots where event_id=$1", [delayed.data.eventId]);
  assert.equal(delayedStored.rows.length, 0);

  const offline = await postCaptureEvent({
    id: "evt-capture-offline",
    ts: new Date().toISOString(),
    type: "no_video",
    severity: "critical",
  });
  assert.equal(offline.status, 200, JSON.stringify(offline.data));
  await barnWatchCapture.waitForBarnWatchEventCaptures();
  assert.equal(snapshotHits.count, hitsAfterFirst);

  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  snapshotHits.count = 0;
  const testCam = await postCaptureEvent({ id: "evt-capture-testcam", ts: new Date().toISOString() });
  assert.equal(testCam.status, 200, JSON.stringify(testCam.data));
  await barnWatchCapture.waitForBarnWatchEventCaptures();
  assert.equal(snapshotHits.count, 0);
});
