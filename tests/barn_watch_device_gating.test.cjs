const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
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
const barnWatchSettingsStore = require("../dist/lib/barnWatchSettingsStore");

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
}

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await resetAll();
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner-gating@example.test"],
    [manager, "manager-gating@example.test"],
    [member, "member-gating@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch' where id=$1", [id, email, email.split("@")[0]]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($1,$4,'Member','member')",
    [barnId, owner, manager, member],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner-gating@example.test", displayName: "Owner", role: "member", email: "owner-gating@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager-gating@example.test", displayName: "Manager", role: "member", email: "manager-gating@example.test" });
  memberToken = auth.createSession({ id: member, username: "member-gating@example.test", displayName: "Member", role: "member", email: "member-gating@example.test" });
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
  barnWatchEscalation.useBarnWatchEscalationFetch(null);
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

async function armBarn(cameraId = "foalingstall1", name = "Foaling Stall 1") {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({ [barnId]: [{ id: cameraId, name }] });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const saved = await call(`/api/barns/${barnId}/cameras/${cameraId}/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", timezone: "America/Denver", schedule: "always" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
}

function postEvent(body) {
  return call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body,
  });
}

test("device events store real confidence and keep missing confidence as null", async () => {
  await armBarn();
  const scored = await postEvent({
    id: "conf-score-1",
    ts: "2027-01-01T18:00:00.000Z",
    camera: "foalingstall1",
    type: "restless",
    severity: "warning",
    details: { score: 1.4 },
  });
  assert.equal(scored.status, 200, JSON.stringify(scored.data));
  assert.equal(scored.data.confidence, 1);
  const stored = barnWatch.barnWatchEventById(scored.data.eventId);
  assert.equal(stored.confidence, 1);

  const missing = await postEvent({
    id: "conf-missing-1",
    ts: "2027-01-01T18:01:00.000Z",
    camera: "foalingstall1",
    type: "up_down",
    severity: "warning",
    details: {},
  });
  assert.equal(missing.status, 200, JSON.stringify(missing.data));
  assert.equal(missing.data.confidence, null);
  assert.equal(missing.data.suppressedReason, null);
  assert.equal(barnWatch.barnWatchEventById(missing.data.eventId).confidence, null);
});

test("missing confidence is not threshold-suppressed", async () => {
  await armBarn();
  const created = await postEvent({
    id: "missing-conf-alert",
    ts: "2027-01-01T18:10:00.000Z",
    camera: "foalingstall1",
    type: "up_down",
    severity: "warning",
    details: { seconds: 40 },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.suppressedReason, null);
  const active = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(active.data.some((row) => row.id === created.data.eventId), true);
});

test("watch-mode suppression runs before threshold and zone gating", async () => {
  await armBarn();
  const saved = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch", zones: [{ include: true, points: [{ x: 0, y: 0 }, { x: 0.2, y: 0 }, { x: 0.2, y: 0.2 }, { x: 0, y: 0.2 }] }] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const created = await postEvent({
    id: "watch-before-gate-1",
    ts: "2027-01-01T18:10:00.000Z",
    camera: "foalingstall1",
    type: "restless",
    severity: "warning",
    confidence: 0.1,
    details: { point: { x: 0.9, y: 0.9 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.suppressedReason, "watch_mode");
  const stored = barnWatch.barnWatchEventById(created.data.eventId);
  assert.equal(stored.suppressedReason, "watch_mode");
});

test("below-threshold confidence is stored as history and not notified", async () => {
  await armBarn();
  const created = await postEvent({
    id: "below-1",
    ts: "2027-01-01T18:20:00.000Z",
    camera: "foalingstall1",
    type: "restless",
    severity: "warning",
    confidence: 0.4,
    details: {},
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.suppressedReason, "below_threshold");
  assert.equal(created.data.confidence, 0.4);
  const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  const row = history.data.find((item) => item.id === created.data.eventId);
  assert.equal(row.suppressedReason, "below_threshold");
  const active = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(active.data.some((item) => item.id === created.data.eventId), false);
  const attempts = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/attempts`, { token: ownerToken });
  assert.equal(attempts.status, 200, JSON.stringify(attempts.data));
  assert.equal((attempts.data.attempts ?? []).length, 0);
});

test("night and day thresholds follow barn local time, including DST", async () => {
  await armBarn();
  const config = barnWatchMonitor.getMonitoring(barnId, "foalingstall1");
  const cases = [
    ["2027-01-02T02:59:00.000Z", "day", 0.65],
    ["2027-01-02T03:00:00.000Z", "night", 0.5],
    ["2027-01-01T12:59:00.000Z", "night", 0.5],
    ["2027-01-01T13:00:00.000Z", "day", 0.65],
    ["2027-03-16T01:59:00.000Z", "day", 0.65],
    ["2027-03-16T02:00:00.000Z", "night", 0.5],
    ["2027-03-15T11:59:00.000Z", "night", 0.5],
    ["2027-03-15T12:00:00.000Z", "day", 0.65],
    ["2027-11-08T02:59:00.000Z", "day", 0.65],
    ["2027-11-08T03:00:00.000Z", "night", 0.5],
    ["2027-11-07T12:59:00.000Z", "night", 0.5],
    ["2027-11-07T13:00:00.000Z", "day", 0.65],
  ];
  for (const [iso, active, threshold] of cases) {
    assert.equal(barnWatchMonitor.profileActiveAt(config, new Date(iso)), active, iso);
    assert.equal(barnWatchMonitor.effectiveThresholdAt(config, new Date(iso)), threshold, iso);
  }

  const dayLow = await postEvent({
    id: "day-055",
    ts: "2027-01-02T02:59:00.000Z",
    camera: "foalingstall1",
    type: "restless",
    severity: "warning",
    details: { conf: 0.55 },
  });
  assert.equal(dayLow.data.suppressedReason, "below_threshold");

  const nightOk = await postEvent({
    id: "night-055",
    ts: "2027-01-02T03:00:00.000Z",
    camera: "foalingstall1",
    type: "restless",
    severity: "warning",
    details: { conf: 0.55 },
  });
  assert.equal(nightOk.data.suppressedReason, null);
});

test("exclude and include zones suppress only well-formed points", async () => {
  await armBarn();
  const saved = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: managerToken,
    body: {
      zones: [
        { include: true, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.8 }] },
        { include: false, points: [{ x: 0.4, y: 0.4 }, { x: 0.6, y: 0.4 }, { x: 0.6, y: 0.6 }, { x: 0.4, y: 0.6 }] },
      ],
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));

  const excluded = await postEvent({
    id: "zone-exclude",
    ts: "2027-01-01T18:30:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "warning",
    confidence: 0.9,
    details: { point: { x: 0.5, y: 0.5 } },
  });
  assert.equal(excluded.data.suppressedReason, "outside_zone");

  const outsideInclude = await postEvent({
    id: "zone-outside",
    ts: "2027-01-01T18:31:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "warning",
    confidence: 0.9,
    details: { bbox: { x: 0.0, y: 0.0, w: 0.1, h: 0.1 } },
  });
  assert.equal(outsideInclude.data.suppressedReason, "outside_zone");

  const inside = await postEvent({
    id: "zone-inside",
    ts: "2027-01-01T18:32:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "warning",
    confidence: 0.9,
    details: { bbox: [0.25, 0.25, 0.1, 0.1] },
  });
  assert.equal(inside.data.suppressedReason, null);

  const malformed = await postEvent({
    id: "zone-bad",
    ts: "2027-01-01T18:33:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "warning",
    confidence: 0.9,
    details: { point: { x: 1.5, y: 0.5 } },
  });
  assert.equal(malformed.data.suppressedReason, null);
});

test("offline and no_video events are never threshold- or zone-suppressed", async () => {
  await armBarn();
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { zones: [{ include: true, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }] }] },
  });
  const lost = await postEvent({
    id: "novideo-low",
    ts: "2027-01-01T18:40:00.000Z",
    camera: "foalingstall1",
    type: "no_video",
    severity: "critical",
    confidence: 0.1,
    details: { point: { x: 0.01, y: 0.01 } },
  });
  assert.equal(lost.status, 200, JSON.stringify(lost.data));
  assert.equal(lost.data.suppressedReason, null);
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(lost.data.eventId)), true);
});

test("device config advertises the watcher event types and night profile", async () => {
  await armBarn();
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });
  let device = await call(`/api/barn-watch/device/config?barnId=${barnId}`, {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(device.status, 200, JSON.stringify(device.data));
  assert.deepEqual(device.data.cameras[0].eventTypes, []);

  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling" },
  });
  device = await call(`/api/barn-watch/device/config?barnId=${barnId}`, {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  const camera = device.data.cameras[0];
  assert.deepEqual(camera.eventTypes, ["restless", "up_down", "down_long", "horse_not_visible", "no_video", "video_restored"]);
  assert.equal(camera.eventTypeAliases.mare_down_prolonged, "down_long");
  assert.equal(camera.eventTypeAliases.foaling_suspected, "up_down");
  assert.equal(camera.eventTypeAliases.no_horse, "horse_not_visible");
  assert.deepEqual(device.data.detector.states, ["standing", "lying", "not_visible", "person_present"]);
  assert.deepEqual(device.data.detector.notVisibleNeverMapsTo, ["down_long", "up_down"]);
  assert.equal(camera.profile.schedule.nightStart, "20:00");
  assert.equal(camera.profile.schedule.nightEnd, "06:00");
  assert.equal(camera.profile.minLyingFrameRatio, 0.8);
  assert.equal(camera.profile.day.upDownConfirmSec, 30);
  assert.equal(camera.profile.night.upDownConfirmSec, 15);
  assert.equal(camera.profile.day.downLongSec, 180);
  assert.equal(camera.profile.night.downLongSec, 108);
  assert.equal(["day", "night"].includes(camera.profile.active), true);
  assert.equal(typeof camera.profile.threshold, "number");
  assert.equal(camera.threshold, camera.profile.threshold);

  const alias = await postEvent({
    id: "alias-1",
    ts: "2027-01-01T18:50:00.000Z",
    camera: "foalingstall1",
    type: "mare_down_prolonged",
    severity: "warning",
    details: {},
  });
  assert.equal(alias.status, 200, JSON.stringify(alias.data));
  assert.equal(alias.data.type, "mare_down_prolonged");
  assert.equal(alias.data.severity, "critical");
  assert.equal(alias.data.suppressedReason, null);
});

test("managers can edit the night profile and members cannot", async () => {
  await armBarn();
  assert.equal((await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: memberToken,
    body: { profile: { nightSensitivity: "high" } },
  })).status, 403);
  const saved = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: managerToken,
    body: {
      profile: {
        nightStart: "21:00",
        nightEnd: "05:30",
        nightSensitivity: "high",
        daySensitivity: "low",
        day: { upDownConfirmSec: 40, downLongSec: 200 },
        night: { upDownConfirmSec: 12, downLongSec: 90 },
        minLyingFrameRatio: 0.75,
      },
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.profile.nightStart, "21:00");
  assert.equal(saved.data.profile.daySensitivity, "low");
  const audit = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring/audit`, { token: ownerToken });
  assert.equal(audit.status, 200, JSON.stringify(audit.data));
  assert.equal(audit.data.changes.some((row) => row.newValue?.profile?.nightStart === "21:00"), true);
  const row = await db.query("select profile from barn_watch_monitoring where stable_id=$1 and camera_id=$2", [barnId, "foalingstall1"]);
  assert.equal(row.rows[0].profile.nightStart, "21:00");
});

test("Stall 1 down_long above threshold still escalates push, SMS, and call", async () => {
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  await armBarn();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner] } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: true, push: true } });
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-gate-" + placed.length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-gate-" + placed.length } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await postEvent({
    id: "stall1-down-ok",
    ts: "2027-01-02T04:00:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "critical",
    confidence: 0.91,
    details: { seconds: 180 },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.severity, "critical");
  assert.equal(created.data.suppressedReason, null);
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(created.data.eventId)), true);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(placed.some((row) => row.url.endsWith("/v2/messages")), true);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), true);
});

test("horse_not_visible is info, titled, snapshotted, and never escalates", async () => {
  await armBarn();
  const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
  const created = await postEvent({
    id: "empty-stall-1",
    ts: "2027-01-01T17:17:00.000Z",
    camera: "foalingstall1",
    type: "no_horse",
    details: { state: "not_visible" },
    snapshot: jpeg,
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.type, "horse_not_visible");
  assert.equal(created.data.severity, "info");
  assert.equal(barnWatchEscalation.stagedEscalation(created.data.eventId), null);
  const stored = barnWatch.barnWatchEventById(created.data.eventId);
  assert.equal(stored.title, "Horse not in view");
  assert.equal(stored.type, "horse_not_visible");
  const snap = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/snapshot.jpg`, { token: ownerToken });
  assert.equal(snap.status, 200);
  const attempts = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/attempts`, { token: ownerToken });
  assert.equal(attempts.data.attempts.some((row) => row.channel === "sms" || row.channel === "call"), false);

  const again = await postEvent({
    id: "empty-stall-2",
    ts: "2027-01-01T17:30:00.000Z",
    camera: "foalingstall1",
    type: "horse_not_visible",
    severity: "critical",
    details: {},
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.severity, "info");
  assert.equal(barnWatchEscalation.stagedEscalation(again.data.eventId), null);
  const laterAttempts = await call(`/api/barns/${barnId}/watch-events/${again.data.eventId}/attempts`, { token: ownerToken });
  assert.equal((laterAttempts.data.attempts ?? []).some((row) => row.channel === "push" && row.status === "sent"), false);
});

test("down_long and up_down with explicit not-visible details become horse_not_visible", async () => {
  await armBarn();
  const hiddenHorse = await postEvent({
    id: "down-empty-1",
    ts: "2027-01-01T17:17:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "warning",
    details: { horseVisible: false, seconds: 180 },
  });
  assert.equal(hiddenHorse.status, 200, JSON.stringify(hiddenHorse.data));
  assert.equal(hiddenHorse.data.type, "horse_not_visible");
  assert.equal(hiddenHorse.data.severity, "info");
  assert.equal(barnWatchEscalation.stagedEscalation(hiddenHorse.data.eventId), null);

  const up = await postEvent({
    id: "up-empty-1",
    ts: "2027-01-01T17:18:00.000Z",
    camera: "foalingstall1",
    type: "up_down",
    severity: "warning",
    details: { horse_detected: false },
  });
  assert.equal(up.data.type, "horse_not_visible");

  const stillDown = await postEvent({
    id: "down-visible-absent",
    ts: "2027-01-01T17:19:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "critical",
    details: { seconds: 180 },
  });
  assert.equal(stillDown.data.type, "down_long");
  assert.equal(stillDown.data.severity, "critical");
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(stillDown.data.eventId)), true);
});

test("a monitoring read failure keeps last known settings and fails toward alerting", async () => {
  await armBarn();
  const first = await postEvent({
    id: "known-1",
    ts: "2027-01-01T19:00:00.000Z",
    camera: "foalingstall1",
    type: "restless",
    severity: "warning",
    confidence: 0.9,
    details: {},
  });
  assert.equal(first.data.suppressedReason, null);
  barnWatchMonitor.markBarnWatchMonitorUnhydratedForTest();
  barnWatchSettingsStore.forceBarnWatchSettingsReadError("barn_watch_monitoring");
  const created = await postEvent({
    id: "fail-open-1",
    ts: "2027-01-01T19:01:00.000Z",
    camera: "foalingstall1",
    type: "up_down",
    severity: "warning",
    confidence: 0.1,
    details: {},
  });
  barnWatchSettingsStore.forceBarnWatchSettingsReadError(null);
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.suppressedReason, null);
});

test("foaling alert types stay stored as posted and are never threshold- or zone-gated", async () => {
  await armBarn();
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { zones: [{ include: true, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.8 }] }] },
  });
  for (const [index, type] of ["foaling", "foaling_suspected", "mare_down_prolonged"].entries()) {
    const created = await postEvent({
      id: `foaling-keep-${index}`,
      ts: `2027-01-01T18:5${index}:00.000Z`,
      camera: "foalingstall1",
      type,
      severity: "warning",
      confidence: 0.1,
      details: { point: { x: 0.01, y: 0.01 } },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    assert.equal(created.data.type, type);
    assert.equal(created.data.severity, "critical");
    assert.equal(created.data.suppressedReason, null);
    const stored = barnWatch.barnWatchEventById(created.data.eventId);
    assert.equal(stored.type, type);
    assert.equal(stored.severity, "critical");
  }
  const cleared = await call(`/api/barn-watch/${barnId}/alerts/clear-all`, {
    method: "POST",
    token: ownerToken,
    body: { cameraId: "foalingstall1" },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  const active = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  assert.equal(active.data.filter((row) => ["foaling", "foaling_suspected", "mare_down_prolonged"].includes(row.type)).length, 3);
});

test("critical events and foaling types are not remapped to horse_not_visible", async () => {
  await armBarn();
  const criticalDown = await postEvent({
    id: "critical-visible-false",
    ts: "2027-01-01T17:40:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "critical",
    details: { horseVisible: false, seconds: 180 },
  });
  assert.equal(criticalDown.status, 200, JSON.stringify(criticalDown.data));
  assert.equal(criticalDown.data.type, "down_long");
  assert.equal(criticalDown.data.severity, "critical");
  assert.equal(Boolean(barnWatchEscalation.stagedEscalation(criticalDown.data.eventId)), true);

  const foaling = await postEvent({
    id: "foaling-visible-false",
    ts: "2027-01-01T17:41:00.000Z",
    camera: "foalingstall1",
    type: "foaling",
    severity: "warning",
    details: { horse_detected: false, state: "not_visible" },
  });
  assert.equal(foaling.status, 200, JSON.stringify(foaling.data));
  assert.equal(foaling.data.type, "foaling");
  assert.equal(foaling.data.severity, "critical");
});

test("legacy foaling alerts are not dropped below threshold or outside a zone", async () => {
  await armBarn();
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: {
      sensitivity: "high",
      zones: [{ include: true, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.8 }] }],
    },
  });
  const low = await call(`/api/barns/${barnId}/cameras/foalingstall1/events`, {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "foaling_suspected", confidence: 0.2, at: "2027-01-01T18:00:00.000Z" },
  });
  assert.equal(low.status, 202, JSON.stringify(low.data));
  assert.equal(low.data.accepted, true);
  const storedLow = barnWatch.barnWatchEventById(low.data.eventId);
  assert.equal(storedLow.type, "foaling_suspected");

  const outside = await call(`/api/barns/${barnId}/cameras/foalingstall1/events`, {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "mare_down_prolonged", confidence: 0.9, at: "2027-01-01T18:01:00.000Z", point: { x: 0.01, y: 0.01 } },
  });
  assert.equal(outside.status, 202, JSON.stringify(outside.data));
  assert.equal(outside.data.accepted, true);
  assert.equal(barnWatch.barnWatchEventById(outside.data.eventId).type, "mare_down_prolonged");
});

test("legacy foaling alerts bypass schedule and profile gating", async () => {
  await armBarn();
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: {
      schedule: { windows: [{ weekday: 1, start: "00:00", end: "00:01" }] },
      profile: { daySensitivity: "low", nightSensitivity: "low" },
    },
  });
  for (const [index, type] of ["foaling", "foaling_suspected", "mare_down_prolonged", "down_long"].entries()) {
    const created = await call(`/api/barns/${barnId}/cameras/foalingstall1/events`, {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { type, confidence: 0.2, at: "2027-01-01T18:0" + index + ":00.000Z" },
    });
    assert.equal(created.status, 202, JSON.stringify(created.data));
    assert.equal(created.data.accepted, true, type);
    assert.equal(barnWatch.barnWatchEventById(created.data.eventId).type, type);
  }
  const restless = await call(`/api/barns/${barnId}/cameras/foalingstall1/events`, {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "restless", confidence: 0.9, at: "2027-01-01T18:10:00.000Z" },
  });
  assert.equal(restless.status, 202, JSON.stringify(restless.data));
  assert.equal(restless.data.dropped, true);
  assert.equal(restless.data.reason, "outside_schedule");
});

test("legacy malformed confidence is accepted and not suppressed", async () => {
  await armBarn();
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { sensitivity: "low", schedule: "always" },
  });
  const cases = [false, [], "  ", null, "nope"];
  for (const [index, confidence] of cases.entries()) {
    const created = await call(`/api/barns/${barnId}/cameras/foalingstall1/events`, {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { type: "restless", confidence, at: "2027-01-01T19:0" + index + ":00.000Z" },
    });
    assert.equal(created.status, 202, JSON.stringify({ confidence, data: created.data }));
    assert.equal(created.data.accepted, true);
    assert.equal(created.data.dropped, undefined);
    const stored = barnWatch.barnWatchEventById(created.data.eventId);
    assert.equal(stored.confidence, null);
  }
  const missing = await call(`/api/barns/${barnId}/cameras/foalingstall1/events`, {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "restless", at: "2027-01-01T19:10:00.000Z" },
  });
  assert.equal(missing.status, 202, JSON.stringify(missing.data));
  assert.equal(missing.data.accepted, true);
  assert.equal(barnWatch.barnWatchEventById(missing.data.eventId).confidence, null);
  assert.equal(barnWatch.parseBarnWatchEvent({ type: "restless", confidence: Number.NaN }).ok, true);
  assert.equal(barnWatch.parseBarnWatchEvent({ type: "restless", confidence: Number.NaN }).event.confidence, null);
});

test("malformed confidence and points fail toward alerting", async () => {
  await armBarn();
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { zones: [{ include: true, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.8 }] }] },
  });
  const cases = [
    ["bad-false", false, "2027-01-01T19:10:00.000Z"],
    ["bad-array", [], "2027-01-01T19:40:00.000Z"],
    ["bad-space", "  ", "2027-01-01T20:10:00.000Z"],
  ];
  for (const [id, confidence, ts] of cases) {
    const created = await postEvent({
      id,
      ts,
      camera: "foalingstall1",
      type: "down_long",
      severity: "warning",
      confidence,
      details: { point: { x: null, y: null } },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    assert.equal(created.data.confidence, null);
    assert.equal(created.data.suppressedReason, null);
  }
  assert.equal(barnWatchMonitor.readEventConfidence({ confidence: false }), null);
  assert.equal(barnWatchMonitor.readEventConfidence({ details: { score: [] } }), null);
  assert.equal(barnWatchMonitor.readEventConfidence({ details: { conf: "  " } }), null);
  assert.equal(barnWatchMonitor.pointFromDetails({ point: { x: null, y: null } }), null);
});

test("legacy horse_not_visible stays info and never texts or calls", async () => {
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  await armBarn();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { sms: true, call: true, push: true, email: true } });
  const created = await call(`/api/barns/${barnId}/cameras/foalingstall1/events`, {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { type: "horse_not_visible", confidence: 0.9, at: "2027-01-01T17:50:00.000Z" },
  });
  assert.equal(created.status, 202, JSON.stringify(created.data));
  assert.equal(created.data.accepted, true);
  const stored = barnWatch.barnWatchEventById(created.data.eventId);
  assert.equal(stored.type, "horse_not_visible");
  assert.equal(stored.severity, "info");
  assert.equal(stored.title, "Horse not in view");
  assert.equal(barnWatchEscalation.stagedEscalation(created.data.eventId), null);
  const attempts = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/attempts`, { token: ownerToken });
  assert.equal(attempts.status, 200, JSON.stringify(attempts.data));
  assert.equal((attempts.data.attempts ?? []).some((row) => row.channel === "sms" || row.channel === "call" || row.channel === "email"), false);
});

test("an invalid camera timezone falls back to America/Denver", async () => {
  await armBarn();
  const saved = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { timezone: "Not/AZone" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.timezone, "America/Denver");
  const created = await postEvent({
    id: "tz-fallback-1",
    ts: "2027-01-01T18:00:00.000Z",
    camera: "foalingstall1",
    type: "up_down",
    severity: "warning",
    confidence: 0.9,
    details: {},
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.suppressedReason, null);
});
