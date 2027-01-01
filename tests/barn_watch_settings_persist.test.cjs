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
const barnWatchSettingsStore = require("../dist/lib/barnWatchSettingsStore");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";
const stranger = "d4444444-4444-4444-8444-444444444444";

let database, db, server, origin, barnId, otherBarnId;
let ownerToken, managerToken, memberToken, strangerToken;
const tokens = [];

function resetRuntime() {
  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchCalls.resetBarnWatchCalls();
  barnWatchMonitor.forgetBarnWatchMonitorMemory();
  barnWatchDevices.resetBarnWatchDevices();
  barnWatchIngest.resetBarnWatchIngest();
  barnWatchEscalation.forgetBarnWatchEscalationRuntime();
  barnWatchWatchdog.resetBarnWatchWatchdog();
}

async function resetAll() {
  await barnWatch.resetBarnWatchState();
  barnWatchCalls.resetBarnWatchCalls();
  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchDevices.resetBarnWatchDevices();
  barnWatchIngest.resetBarnWatchIngest();
  barnWatchEscalation.resetBarnWatchEscalation();
  barnWatchWatchdog.resetBarnWatchWatchdog();
}

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await resetAll();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForEmptyMonitoring(stableId) {
  for (let i = 0; i < 40; i += 1) {
    const rows = await db.query("select camera_id from barn_watch_monitoring where stable_id=$1", [stableId]);
    if (!rows.rows.length) return;
    await sleep(25);
  }
  const leftover = await db.query("select camera_id, mode from barn_watch_monitoring where stable_id=$1", [stableId]);
  assert.equal(leftover.rows.length, 0, JSON.stringify(leftover.rows));
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner-settings@example.test"],
    [manager, "manager-settings@example.test"],
    [member, "member-settings@example.test"],
    [stranger, "stranger-settings@example.test"],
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
  ownerToken = auth.createSession({ id: owner, username: "owner-settings@example.test", displayName: "Owner", role: "member", email: "owner-settings@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager-settings@example.test", displayName: "Manager", role: "member", email: "manager-settings@example.test" });
  memberToken = auth.createSession({ id: member, username: "member-settings@example.test", displayName: "Member", role: "member", email: "member-settings@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger-settings@example.test", displayName: "Stranger", role: "member", email: "stranger-settings@example.test" });
  tokens.push(ownerToken, managerToken, memberToken, strangerToken);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const token of tokens) auth.destroySession(token);
  delete process.env.FEATURE_BARN_WATCH;
  delete process.env.BARN_CAMERAS_JSON;
  delete process.env.BARN_WATCH_DEVICE_KEYS_JSON;
  delete process.env.ESCALATION_SECONDS;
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

test("camera foaling mode and watch settings survive a simulated restart", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({
    [barnId]: "device-secret-1",
    [otherBarnId]: "device-secret-2",
  });

  const saved = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: {
      mode: "foaling",
      sensitivity: "high",
      timezone: "America/Denver",
      schedule: "always",
      zones: [{ include: true, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }] }],
      recipients: null,
      watchdogEnabled: true,
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.mode, "foaling");
  assert.equal(saved.data.sensitivity, "high");

  const stored = await db.query(
    "select mode, sensitivity, watchdog_enabled from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );
  assert.equal(stored.rows[0].mode, "foaling");
  assert.equal(stored.rows[0].sensitivity, "high");

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({
    [barnId]: "device-secret-1",
    [otherBarnId]: "device-secret-2",
  });

  const after = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(after.status, 200, JSON.stringify(after.data));
  assert.equal(after.data.mode, "foaling");
  assert.equal(after.data.sensitivity, "high");
  assert.equal(after.data.watchdogEnabled, true);
  assert.equal(after.data.zones.length, 1);

  const device = await call(`/api/barn-watch/device/config?barnId=${barnId}`, {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(device.status, 200, JSON.stringify(device.data));
  assert.equal(device.data.cameras[0].mode, "foaling");

  const other = await call(`/api/barns/${otherBarnId}/cameras/other-stall/monitoring`, { token: strangerToken });
  assert.equal(other.status, 200);
  assert.equal(other.data.mode, "watch");
  assert.equal((await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: strangerToken })).status, 403);
});

test("saved watchdogEnabled false and true survive a simulated restart alongside mode", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
    ],
  });

  const stall2 = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch", watchdogEnabled: false },
  });
  assert.equal(stall2.status, 200, JSON.stringify(stall2.data));
  assert.equal(stall2.data.mode, "watch");
  assert.equal(stall2.data.watchdogEnabled, false);

  const stall1 = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", watchdogEnabled: true },
  });
  assert.equal(stall1.status, 200, JSON.stringify(stall1.data));
  assert.equal(stall1.data.mode, "foaling");
  assert.equal(stall1.data.watchdogEnabled, true);

  const stall1Off = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", watchdogEnabled: false },
  });
  assert.equal(stall1Off.status, 200, JSON.stringify(stall1Off.data));
  assert.equal(stall1Off.data.watchdogEnabled, false);

  const stored = await db.query(
    "select camera_id, mode, watchdog_enabled from barn_watch_monitoring where stable_id=$1 order by camera_id",
    [barnId],
  );
  assert.deepEqual(
    stored.rows.map((row) => [row.camera_id, row.mode, row.watchdog_enabled]),
    [["foalingstall1", "foaling", false], ["foalingstall2", "watch", false]],
  );

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
    ],
  });
  process.env.FEATURE_BARN_WATCH = "on";

  const stall1After = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  const stall2After = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, { token: ownerToken });
  assert.equal(stall1After.status, 200, JSON.stringify(stall1After.data));
  assert.equal(stall2After.status, 200, JSON.stringify(stall2After.data));
  assert.equal(stall1After.data.mode, "foaling");
  assert.equal(stall1After.data.watchdogEnabled, false);
  assert.equal(stall2After.data.mode, "watch");
  assert.equal(stall2After.data.watchdogEnabled, false);

  const stall1On = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", watchdogEnabled: true },
  });
  assert.equal(stall1On.data.watchdogEnabled, true);

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
    ],
  });
  process.env.FEATURE_BARN_WATCH = "on";
  const stall1Reloaded = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  const stall2Reloaded = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, { token: ownerToken });
  assert.equal(stall1Reloaded.data.mode, "foaling");
  assert.equal(stall1Reloaded.data.watchdogEnabled, true);
  assert.equal(stall2Reloaded.data.mode, "watch");
  assert.equal(stall2Reloaded.data.watchdogEnabled, false);

  const again = await db.query(
    "select camera_id, mode, watchdog_enabled from barn_watch_monitoring where stable_id=$1 order by camera_id",
    [barnId],
  );
  assert.deepEqual(
    again.rows.map((row) => [row.camera_id, row.mode, row.watchdog_enabled]),
    [["foalingstall1", "foaling", true], ["foalingstall2", "watch", false]],
  );
});

test("heartbeat and a default read do not rewrite a saved foaling mode", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: managerToken,
    body: { mode: "foaling", sensitivity: "med" },
  });

  const beat = await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: {
      type: "heartbeat",
      camera: "foalingstall1",
      ts: "2027-01-01T15:32:00.000Z",
      video_ok: true,
      mode: "watch",
    },
  });
  assert.equal(beat.status, 200, JSON.stringify(beat.data));

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });

  const loaded = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(loaded.data.mode, "foaling");
  const row = await db.query(
    "select mode from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );
  assert.equal(row.rows[0].mode, "foaling");
});

test("settings changes are audited and stay barn scoped", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  const first = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling" },
  });
  assert.equal(first.status, 200);
  const second = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: managerToken,
    body: { mode: "watch" },
  });
  assert.equal(second.status, 200);

  assert.equal((await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring/audit`, { token: memberToken })).status, 403);
  const audit = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring/audit`, { token: ownerToken });
  assert.equal(audit.status, 200, JSON.stringify(audit.data));
  assert.equal(audit.data.changes.length >= 2, true);
  const latest = audit.data.changes[0];
  assert.equal(latest.actorUserId, manager);
  assert.equal(latest.source, "put");
  assert.equal(latest.oldValue.mode, "foaling");
  assert.equal(latest.newValue.mode, "watch");
  assert.equal((await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring/audit`, { token: strangerToken })).status, 403);
});

test("pending escalation timers and attempts resume after a simulated restart", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling" },
  });

  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: {
      id: "evt-restart-1",
      ts: "2027-01-01T15:40:00.000Z",
      camera: "foalingstall1",
      type: "no_video",
      severity: "critical",
    },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  const eventId = posted.data.results?.[0]?.eventId ?? posted.data.eventId;
  assert.equal(typeof eventId, "string");

  let open = null;
  for (let i = 0; i < 20; i += 1) {
    const rows = await db.query("select event_id, acknowledged, step from barn_watch_escalations where event_id=$1", [eventId]);
    if (rows.rows[0] && rows.rows[0].acknowledged === false) {
      open = rows.rows[0];
      break;
    }
    await sleep(25);
  }
  assert.ok(open, "escalation row was not saved");

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  process.env.FEATURE_BARN_WATCH = "on";

  await barnWatchEscalation.hydrateBarnWatchEscalations();
  const resumed = barnWatchEscalation.stagedEscalation(eventId);
  assert.ok(resumed, "pending escalation was not restored");
  assert.equal(resumed.acknowledged, false);
  assert.equal(resumed.cameraId, "foalingstall1");

  const attempts = await call(`/api/barns/${barnId}/watch-events/${eventId}/attempts`, { token: ownerToken });
  assert.equal(attempts.status, 200, JSON.stringify(attempts.data));
  assert.equal(Array.isArray(attempts.data.attempts), true);
  assert.equal(attempts.data.attempts.length > 0, true);

  const acked = await call(`/api/barns/${barnId}/watch-events/${eventId}/ack`, {
    method: "POST",
    token: ownerToken,
  });
  assert.equal(acked.status, 200, JSON.stringify(acked.data));
  const closed = await db.query("select acknowledged from barn_watch_escalations where event_id=$1", [eventId]);
  assert.equal(closed.rows[0].acknowledged, true);
});

test("active alarm banner and camera history share the same persisted events", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling" },
  });

  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: {
      id: "evt-up-down-1",
      ts: "2027-01-01T15:44:00.000Z",
      camera: "foalingstall1",
      type: "up_down",
      severity: "warning",
    },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  const eventId = posted.data.eventId;
  assert.equal(typeof eventId, "string");

  let saved = null;
  for (let i = 0; i < 20; i += 1) {
    const rows = await db.query("select id, type, camera_id, acknowledged_at from barn_watch_device_events where id=$1", [eventId]);
    if (rows.rows[0]) {
      saved = rows.rows[0];
      break;
    }
    await sleep(25);
  }
  assert.ok(saved, "alert event was not persisted");
  assert.equal(saved.type, "up_down");

  const banner = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  const history = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  assert.equal(banner.status, 200, JSON.stringify(banner.data));
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(banner.data.some((row) => row.id === eventId && row.cameraId === "foalingstall1" && row.type === "up_down"), true);
  assert.equal(history.data.some((row) => row.id === eventId && row.cameraId === "foalingstall1"), true);

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  process.env.FEATURE_BARN_WATCH = "on";

  const bannerAfter = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  const historyAfter = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  assert.equal(bannerAfter.data.some((row) => row.id === eventId), true, JSON.stringify(bannerAfter.data));
  assert.equal(historyAfter.data.some((row) => row.id === eventId && row.cameraId === "foalingstall1"), true, JSON.stringify(historyAfter.data));

  const acked = await call(`/api/barns/${barnId}/watch-events/${eventId}/ack`, {
    method: "POST",
    token: ownerToken,
  });
  assert.equal(acked.status, 200, JSON.stringify(acked.data));

  const bannerAcked = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: ownerToken });
  const historyAcked = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  assert.equal(bannerAcked.data.some((row) => row.id === eventId), false);
  const historyRow = historyAcked.data.find((row) => row.id === eventId);
  assert.ok(historyRow);
  assert.equal(historyRow.acknowledged, true);
});

test("feedback tuning does not overwrite saved camera settings after a restart", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const saved = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high", timezone: "America/Denver" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.mode, "foaling");

  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: {
      id: "evt-restless-tune-1",
      ts: "2027-01-01T13:10:00.000Z",
      camera: "foalingstall1",
      type: "restless",
      severity: "warning",
    },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  const feedback = await call(`/api/barns/${barnId}/watch-events/${posted.data.eventId}/feedback`, {
    method: "POST",
    token: ownerToken,
    body: { label: "false_alarm", reason: "chores", note: "feeding" },
  });
  assert.equal(feedback.status, 200, JSON.stringify(feedback.data));

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  process.env.FEATURE_BARN_WATCH = "on";

  const loaded = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(loaded.status, 200, JSON.stringify(loaded.data));
  assert.equal(loaded.data.mode, "foaling");
  assert.equal(loaded.data.sensitivity, "high");
  assert.equal(loaded.data.threshold, saved.data.threshold);

  const tuning = await call(`/api/barn-watch/device/tuning?barnId=${barnId}`, {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(tuning.status, 200, JSON.stringify(tuning.data));
  assert.equal(tuning.data.cameras[0].restless.baseThreshold, saved.data.threshold);
  const again = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(again.data.mode, "foaling");
  assert.equal(again.data.threshold, saved.data.threshold);
});

test("foalingstall1 down_long stays uncapped and is not persisted as a warning cap", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });

  const defaults = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(defaults.status, 200, JSON.stringify(defaults.data));
  assert.equal(defaults.data.severityOverrides.up_down, "warning");
  assert.equal(defaults.data.severityOverrides.down_long, undefined);

  const saved = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: {
      mode: "foaling",
      severityOverrides: { up_down: "warning", down_long: "warning" },
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.mode, "foaling");
  assert.equal(saved.data.severityOverrides.up_down, "warning");
  assert.equal(saved.data.severityOverrides.down_long, undefined);

  const stored = await db.query(
    "select mode, severity_overrides from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );
  assert.equal(stored.rows[0].mode, "foaling");
  assert.equal(stored.rows[0].severity_overrides.down_long, undefined);
  assert.equal(stored.rows[0].severity_overrides.up_down, "warning");

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  process.env.FEATURE_BARN_WATCH = "on";

  const loaded = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(loaded.data.mode, "foaling");
  assert.equal(loaded.data.severityOverrides.down_long, undefined);
  assert.equal(loaded.data.severityOverrides.up_down, "warning");

  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: {
      id: "evt-stall1-uncapped-down-long",
      ts: "2027-01-01T16:10:00.000Z",
      camera: "foalingstall1",
      type: "down_long",
      severity: "critical",
    },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  assert.equal(posted.data.severity, "critical");
});

test("empty monitoring table plus restart seeds missing cameras as watch", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
      { id: "paddock-1", name: "Paddock" },
    ],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });

  await waitForEmptyMonitoring(barnId);

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
      { id: "paddock-1", name: "Paddock" },
    ],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  process.env.FEATURE_BARN_WATCH = "on";

  const stall1 = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  const stall2 = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, { token: ownerToken });
  const paddock = await call(`/api/barns/${barnId}/cameras/paddock-1/monitoring`, { token: ownerToken });
  assert.equal(stall1.data.mode, "watch", JSON.stringify(stall1.data));
  assert.equal(stall2.data.mode, "watch", JSON.stringify(stall2.data));
  assert.equal(paddock.data.mode, "watch", JSON.stringify(paddock.data));

  const stored = await db.query(
    "select camera_id, mode from barn_watch_monitoring where stable_id=$1 order by camera_id",
    [barnId],
  );
  assert.deepEqual(
    stored.rows.map((row) => [row.camera_id, row.mode]),
    [["foalingstall1", "watch"], ["foalingstall2", "watch"], ["paddock-1", "watch"]],
  );

  const stall1Foaling = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling" },
  });
  assert.equal(stall1Foaling.status, 200, JSON.stringify(stall1Foaling.data));

  const watched = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });
  assert.equal(watched.status, 200, JSON.stringify(watched.data));

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
      { id: "paddock-1", name: "Paddock" },
    ],
  });
  process.env.FEATURE_BARN_WATCH = "on";
  const stall2Again = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, { token: ownerToken });
  assert.equal(stall2Again.data.mode, "watch");
});

test("a failed monitoring read at boot writes nothing and leaves saved modes unchanged", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  const saved = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const before = await db.query(
    "select mode, updated_at from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );
  assert.equal(before.rows[0].mode, "watch");

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.FEATURE_BARN_WATCH = "on";
  barnWatchSettingsStore.forceBarnWatchSettingsReadError("barn_watch_monitoring");
  const failed = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(failed.status, 503, JSON.stringify(failed.data));
  const during = await db.query(
    "select mode, updated_at from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );
  assert.equal(during.rows.length, 1);
  assert.equal(during.rows[0].mode, "watch");
  assert.equal(String(during.rows[0].updated_at), String(before.rows[0].updated_at));

  barnWatchSettingsStore.forceBarnWatchSettingsReadError(null);
  await sleep(50);
  const recovered = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
  assert.equal(recovered.data.mode, "watch");
});

test("foalingstall2 with a missing row is seeded as watch and Stall 1 foaling is never overwritten", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1", mode: "foaling" },
      { id: "foalingstall2", name: "Foaling Stall 2", mode: "foaling" },
    ],
  });
  await waitForEmptyMonitoring(barnId);
  await db.query(
    `insert into barn_watch_monitoring (stable_id, camera_id, mode, sensitivity, threshold, timezone, schedule, zones)
     values ($1, 'foalingstall1', 'foaling', 'high', 0.5, 'America/Denver', '"always"'::jsonb, '[]'::jsonb)`,
    [barnId],
  );
  const before = await db.query(
    "select mode, sensitivity, threshold, updated_at from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1", mode: "foaling" },
      { id: "foalingstall2", name: "Foaling Stall 2", mode: "foaling" },
    ],
  });
  process.env.FEATURE_BARN_WATCH = "on";

  const stall1 = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  const stall2 = await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, { token: ownerToken });
  assert.equal(stall1.status, 200, JSON.stringify(stall1.data));
  assert.equal(stall2.status, 200, JSON.stringify(stall2.data));
  assert.equal(stall1.data.mode, "foaling");
  assert.equal(stall2.data.mode, "watch");
  assert.equal(stall2.data.watchdogEnabled, false);

  const stored = await db.query(
    "select camera_id, mode, sensitivity, threshold, updated_at from barn_watch_monitoring where stable_id=$1 order by camera_id",
    [barnId],
  );
  assert.deepEqual(stored.rows.map((row) => [row.camera_id, row.mode]), [["foalingstall1", "foaling"], ["foalingstall2", "watch"]]);
  assert.equal(stored.rows[0].sensitivity, "high");
  assert.equal(Number(stored.rows[0].threshold), 0.5);
  assert.equal(String(stored.rows[0].updated_at), String(before.rows[0].updated_at));
});

test("startup seed leaves an existing monitoring row untouched", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  await waitForEmptyMonitoring(barnId);
  await db.query(
    `insert into barn_watch_monitoring (stable_id, camera_id, mode, sensitivity, threshold, timezone, schedule, zones)
     values ($1, 'foalingstall1', 'watch', 'low', 0.8, 'America/Denver', '"always"'::jsonb, '[]'::jsonb)`,
    [barnId],
  );
  const before = await db.query(
    "select mode, sensitivity, threshold, updated_at from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.FEATURE_BARN_WATCH = "on";
  const loaded = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(loaded.status, 200, JSON.stringify(loaded.data));
  assert.equal(loaded.data.mode, "watch");
  assert.equal(loaded.data.sensitivity, "low");

  const after = await db.query(
    "select mode, sensitivity, threshold, updated_at from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );
  assert.equal(after.rows.length, 1);
  assert.equal(after.rows[0].mode, "watch");
  assert.equal(after.rows[0].sensitivity, "low");
  assert.equal(Number(after.rows[0].threshold), 0.8);
  assert.equal(String(after.rows[0].updated_at), String(before.rows[0].updated_at));
});

test("feedback and settings writes after a failed read do not persist defaults", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const saved = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "low" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const posted = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: {
      id: "evt-feedback-after-failed-read",
      ts: "2027-01-01T17:00:00.000Z",
      camera: "foalingstall1",
      type: "up_down",
      severity: "warning",
    },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  const before = await db.query(
    "select mode, sensitivity, threshold, updated_at from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );
  assert.equal(before.rows[0].mode, "foaling");

  resetRuntime();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  process.env.FEATURE_BARN_WATCH = "on";
  barnWatchSettingsStore.forceBarnWatchSettingsReadError("barn_watch_monitoring");

  const put = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });
  assert.equal(put.status, 503, JSON.stringify(put.data));
  const feedback = await call(`/api/barns/${barnId}/watch-events/${posted.data.eventId}/feedback`, {
    method: "POST",
    token: ownerToken,
    body: { label: "false_alarm", reason: "other" },
  });
  assert.equal(feedback.status, 503, JSON.stringify(feedback.data));
  const during = await db.query(
    "select mode, sensitivity, threshold, updated_at from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );
  assert.equal(during.rows[0].mode, "foaling");
  assert.equal(during.rows[0].sensitivity, "low");
  assert.equal(String(during.rows[0].updated_at), String(before.rows[0].updated_at));

  barnWatchSettingsStore.forceBarnWatchSettingsReadError(null);
  await sleep(50);
  const recovered = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, { token: ownerToken });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
  assert.equal(recovered.data.mode, "foaling");
});

test("a missing-table probe retries and a barn_watch_ error is not treated as missing", async () => {
  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchSettingsStore.forceBarnWatchSettingsProbeError({
    table: "barn_watch_monitoring",
    code: "57014",
    message: "barn_watch_monitoring statement timeout",
  });
  await assert.rejects(() => barnWatchSettingsStore.loadMonitoringRows(), /read failed/);

  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchSettingsStore.forceBarnWatchSettingsProbeError({
    table: "barn_watch_monitoring",
    code: "42P01",
    message: "relation does not exist",
  });
  assert.deepEqual(await barnWatchSettingsStore.loadMonitoringRows(), []);
  barnWatchSettingsStore.forceBarnWatchSettingsProbeError(null);
  await sleep(50);
  const rows = await barnWatchSettingsStore.loadMonitoringRows();
  assert.equal(Array.isArray(rows), true);
});

test("applying 015 keeps each camera's current mode", async () => {
  const fs = require("node:fs");
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  await waitForEmptyMonitoring(barnId);
  await sleep(60);
  await db.query(
    `insert into barn_watch_monitoring (stable_id, camera_id, mode, sensitivity, threshold, timezone, schedule, zones)
     values ($1, 'foalingstall1', 'foaling', 'high', 0.5, 'America/Denver', '"always"'::jsonb, '[]'::jsonb)
     on conflict (stable_id, camera_id) do update set mode = excluded.mode, sensitivity = excluded.sensitivity`,
    [barnId],
  );
  await db.exec(fs.readFileSync("migrations/202701090015_barn_watch_settings.sql", "utf8"));
  const row = await db.query(
    "select mode, sensitivity from barn_watch_monitoring where stable_id=$1 and camera_id=$2",
    [barnId, "foalingstall1"],
  );
  assert.equal(row.rows[0].mode, "foaling");
  assert.equal(row.rows[0].sensitivity, "high");
  assert.equal(fs.existsSync("migrations/202701090015_barn_watch_settings.down.sql"), true);
  assert.equal(fs.existsSync("db/apply-requests/202701090015_barn_watch_settings.apply"), true);
});
