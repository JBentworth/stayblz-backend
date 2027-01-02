const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";
delete process.env.FEATURE_BARN_WATCH;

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

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";
const stranger = "d4444444-4444-4444-8444-444444444444";

const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

let database, db, server, origin, barnId;
let ownerToken, managerToken, memberToken, strangerToken;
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
    [owner, "owner-feedback@example.test"],
    [manager, "manager-feedback@example.test"],
    [member, "member-feedback@example.test"],
    [stranger, "stranger-feedback@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch' where id=$1", [id, email, email.split("@")[0]]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($1,$4,'Member','member')",
    [barnId, owner, manager, member],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner-feedback@example.test", displayName: "Owner", role: "member", email: "owner-feedback@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager-feedback@example.test", displayName: "Manager", role: "member", email: "manager-feedback@example.test" });
  memberToken = auth.createSession({ id: member, username: "member-feedback@example.test", displayName: "Member", role: "member", email: "member-feedback@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger-feedback@example.test", displayName: "Stranger", role: "member", email: "stranger-feedback@example.test" });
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
  const buf = Buffer.from(await response.arrayBuffer());
  const text = buf.toString("utf8");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return {
    status: response.status,
    data,
    text,
    buf,
    type: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
    nosniff: response.headers.get("x-content-type-options"),
  };
}

async function postEvent({ id, ts, type, severity = "warning", snapshot = true }) {
  return call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1", "Idempotency-Key": id },
    body: {
      id,
      ts,
      camera: "foalingstall1",
      type,
      severity,
      details: {},
      ...(snapshot ? { snapshot: TINY_JPEG.toString("base64") } : {}),
    },
  });
}

test("window helpers bucket America/Denver morning chores", () => {
  assert.equal(barnWatchFeedback.windowStartFor("2027-01-01T13:10:00.000Z", "America/Denver"), "06:00");
  assert.equal(barnWatchFeedback.windowStartFor("2027-01-01T13:40:00.000Z", "America/Denver"), "06:30");
  assert.equal(barnWatchFeedback.windowEndFor("06:00"), "06:30");
  assert.equal(barnWatchFeedback.isSafetyEventType("down_long"), true);
  assert.equal(barnWatchFeedback.isSafetyEventType("restless"), false);
});

test("alert history includes local time fields, severity, and an authorized snapshot", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const armed = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  assert.equal(armed.status, 200, JSON.stringify(armed.data));
  const created = await postEvent({ id: "evt-restless-1", ts: "2027-01-01T13:12:00.000Z", type: "restless", severity: "warning" });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const listed = await call(`/api/barns/${barnId}/watch-events`, { token: memberToken });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const row = listed.data.find((event) => event.id === created.data.eventId);
  assert.equal(row.type, "restless");
  assert.equal(row.severity, "warning");
  assert.equal(row.at, "2027-01-01T13:12:00.000Z");
  assert.equal(row.timezone, "America/Denver");
  assert.equal(row.hasSnapshot, true);
  assert.equal(row.snapshotStatus, "available");
  assert.equal(row.snapshotPath, `/api/barns/${barnId}/watch-events/${created.data.eventId}/snapshot.jpg`);
  const shot = await call(row.snapshotPath, { token: memberToken });
  assert.equal(shot.status, 200);
  assert.match(String(shot.type), /image\/jpeg/);
  assert.equal(shot.cacheControl, "private, no-store");
  assert.equal(shot.nosniff, "nosniff");
  assert.equal(shot.buf[0], 0xff);
  assert.equal(shot.buf[1], 0xd8);
  assert.equal((await call(row.snapshotPath, { token: strangerToken })).status, 403);
  assert.equal((await call(row.snapshotPath)).status, 401);
  assert.equal((await call(`/api/barns/${barnId}/watch-events`, { token: memberToken })).status, 200);
  const stored = await db.query("select jpeg_base64 from barn_watch_event_snapshots where event_id=$1", [created.data.eventId]);
  assert.equal(stored.rows.length, 1);
});

test("false alarm reasons persist and only chores restless marks desensitize a window", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const armed = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  assert.equal(armed.status, 200, JSON.stringify(armed.data));

  const ids = [];
  for (const [index, ts] of ["2027-01-01T13:05:00.000Z", "2027-01-01T13:12:00.000Z", "2027-01-01T13:20:00.000Z"].entries()) {
    const created = await postEvent({ id: `evt-chores-${index}`, ts, type: "restless" });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    ids.push(created.data.eventId);
  }
  const two = await call(`/api/barns/${barnId}/watch-events/${ids[0]}/feedback`, {
    method: "POST",
    token: ownerToken,
    body: { label: "false_alarm", reason: "chores" },
  });
  assert.equal(two.status, 200, JSON.stringify(two.data));
  await call(`/api/barns/${barnId}/watch-events/${ids[1]}/feedback`, {
    method: "POST",
    token: managerToken,
    body: { label: "false_alarm", reason: "chores" },
  });
  let tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(tuning.status, 200, JSON.stringify(tuning.data));
  assert.equal(tuning.data.cameras[0].restless.windows.length, 0);

  const third = await call(`/api/barns/${barnId}/watch-events/${ids[2]}/feedback`, {
    method: "POST",
    token: managerToken,
    body: { label: "false_alarm", reason: "chores" },
  });
  assert.equal(third.status, 200, JSON.stringify(third.data));
  const saved = await db.query(
    "select event_id, camera_id, label, reason, user_id from barn_watch_event_feedback where event_id=$1",
    [ids[2]],
  );
  assert.equal(saved.rows.length, 1);
  assert.equal(saved.rows[0].reason, "chores");
  assert.equal(saved.rows[0].camera_id, "foalingstall1");
  assert.equal(saved.rows[0].user_id, manager);

  tuning = await call("/api/barn-watch/device/tuning", {
    headers: { Authorization: "Bearer device-secret-1" },
  });
  const camera = tuning.data.cameras[0];
  assert.equal(camera.restless.windows.length, 1);
  assert.equal(camera.restless.windows[0].start, "06:00");
  assert.equal(camera.restless.windows[0].end, "06:30");
  assert.equal(camera.restless.windows[0].thresholdMultiplier > 1, true);
  assert.equal(camera.restless.windows[0].thresholdMultiplier <= 1.5, true);
  assert.match(camera.learned, /Less sensitive to restlessness 6:00 AM-6:30 AM on Foaling Stall 1 \(chores\)/);
  assert.equal(camera.types.down_long.thresholdMultiplier, 1);
  assert.equal(camera.types.up_down.thresholdMultiplier, 1);
  assert.equal(camera.types.no_video.thresholdMultiplier, 1);
  assert.equal(camera.types.down_long.tunable, false);

  const person = await postEvent({ id: "evt-person-1", ts: "2027-01-01T14:05:00.000Z", type: "restless" });
  await call(`/api/barns/${barnId}/watch-events/${person.data.eventId}/feedback`, {
    method: "POST",
    token: ownerToken,
    body: { label: "false_alarm", reason: "person" },
  });
  const personTwo = await postEvent({ id: "evt-person-2", ts: "2027-01-01T14:10:00.000Z", type: "restless" });
  await call(`/api/barns/${barnId}/watch-events/${personTwo.data.eventId}/feedback`, {
    method: "POST",
    token: ownerToken,
    body: { label: "false_alarm", reason: "person" },
  });
  const personThree = await postEvent({ id: "evt-person-3", ts: "2027-01-01T14:15:00.000Z", type: "restless" });
  await call(`/api/barns/${barnId}/watch-events/${personThree.data.eventId}/feedback`, {
    method: "POST",
    token: ownerToken,
    body: { label: "false_alarm", reason: "person" },
  });
  tuning = await call("/api/barn-watch/device/tuning?barnId=" + barnId, {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(tuning.data.cameras[0].restless.windows.length, 1);
});

test("critical and safety types are never suppressed by false-alarm feedback", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const armed = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  assert.equal(armed.status, 200, JSON.stringify(armed.data));
  for (const type of ["down_long", "up_down", "no_video"]) {
    for (let i = 0; i < 5; i += 1) {
      const created = await postEvent({
        id: `evt-${type}-${i}`,
        ts: `2027-01-01T13:${String(10 + i).padStart(2, "0")}:00.000Z`,
        type,
        severity: type === "no_video" ? "critical" : "warning",
      });
      assert.equal(created.status, 200, JSON.stringify(created.data));
      const marked = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/feedback`, {
        method: "POST",
        token: ownerToken,
        body: { label: "false_alarm", reason: "chores" },
      });
      assert.equal(marked.status, 200, JSON.stringify(marked.data));
    }
  }
  const tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(tuning.status, 200, JSON.stringify(tuning.data));
  const camera = tuning.data.cameras[0];
  assert.equal(camera.restless.windows.length, 0);
  assert.equal(camera.types.restless.thresholdMultiplier, 1);
  for (const type of ["no_video", "foal_watch_offline"]) {
    assert.equal(camera.types[type].tunable, false);
    assert.equal(camera.types[type].thresholdMultiplier, 1);
  }
  assert.equal(camera.types.down_long.thresholdMultiplier, 1);
  assert.equal(camera.types.up_down.thresholdMultiplier, 1);
  assert.equal(tuning.data.rules.neverMute, true);
  assert.deepEqual(tuning.data.rules.tunableTypes, ["restless", "up_down"]);
});

test("missed marks raise restless sensitivity within bounds and never change safety types", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const armed = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  assert.equal(armed.status, 200, JSON.stringify(armed.data));
  for (let i = 0; i < 8; i += 1) {
    const created = await postEvent({
      id: `evt-missed-${i}`,
      ts: `2027-01-01T16:${String(10 + i).padStart(2, "0")}:00.000Z`,
      type: "restless",
    });
    const marked = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/feedback`, {
      method: "POST",
      token: ownerToken,
      body: { label: "missed" },
    });
    assert.equal(marked.status, 200, JSON.stringify(marked.data));
  }
  const tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  const camera = tuning.data.cameras[0];
  assert.equal(camera.restless.cameraMissedCount, 8);
  assert.equal(camera.restless.cameraSensitivityMultiplier < 1, true);
  assert.equal(camera.restless.cameraSensitivityMultiplier >= 0.85, true);
  assert.equal(camera.types.restless.thresholdMultiplier, camera.restless.cameraSensitivityMultiplier);
  assert.equal(camera.types.down_long.thresholdMultiplier, 1);
  assert.equal(camera.types.no_video.thresholdMultiplier, 1);
  assert.match(camera.learned, /More sensitive to restlessness on Foaling Stall 1/);
});

test("normal alert-action feedback can desense up_down by day only, and never down_long", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  for (const type of ["up_down", "down_long"]) {
    for (let i = 0; i < 6; i += 1) {
      const created = await postEvent({
        id: `evt-normal-${type}-${i}`,
        ts: `2027-01-01T18:${String(10 + i).padStart(2, "0")}:00.000Z`,
        type,
        severity: "warning",
      });
      assert.equal(created.status, 200, JSON.stringify(created.data));
      const marked = await call(`/api/barn-watch/${barnId}/alerts/${created.data.eventId}/action`, {
        method: "POST",
        token: ownerToken,
        body: { action: "normal" },
      });
      assert.equal(marked.status, 200, JSON.stringify(marked.data));
    }
  }
  const day = barnWatchFeedback.deriveCameraTuning(barnId, "foalingstall1", "Foaling Stall 1", Date.parse("2027-01-01T18:00:00.000Z"));
  assert.equal(day.types.up_down.thresholdMultiplier > 1, true);
  assert.equal(day.types.up_down.thresholdMultiplier <= 1.5, true);
  assert.equal(day.types.down_long.thresholdMultiplier, 1);
  assert.equal(day.types.down_long.tunable, false);
  const night = barnWatchFeedback.deriveCameraTuning(barnId, "foalingstall1", "Foaling Stall 1", Date.parse("2027-01-02T04:00:00.000Z"));
  assert.equal(night.types.up_down.thresholdMultiplier, 1);
  assert.equal(night.types.down_long.thresholdMultiplier, 1);
});

test("owner can read learned lines and reset training; manager cannot", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const armed = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  assert.equal(armed.status, 200, JSON.stringify(armed.data));
  for (const [index, ts] of ["2027-01-01T13:05:00.000Z", "2027-01-01T13:12:00.000Z", "2027-01-01T13:20:00.000Z"].entries()) {
    const created = await postEvent({ id: `evt-reset-${index}`, ts, type: "restless" });
    await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/feedback`, {
      method: "POST",
      token: ownerToken,
      body: { label: "false_alarm", reason: "chores" },
    });
  }
  assert.equal((await call(`/api/barns/${barnId}/watch-training`, { token: managerToken })).status, 403);
  const learned = await call(`/api/barns/${barnId}/watch-training`, { token: ownerToken });
  assert.equal(learned.status, 200, JSON.stringify(learned.data));
  assert.match(learned.data.cameras[0].learned, /Less sensitive to restlessness/);
  assert.equal((await call(`/api/barns/${barnId}/cameras/foalingstall1/training/reset`, { method: "POST", token: managerToken })).status, 403);
  const reset = await call(`/api/barns/${barnId}/cameras/foalingstall1/training/reset`, { method: "POST", token: ownerToken });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  assert.match(reset.data.learned, /No training changes/);
  const tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(tuning.data.cameras[0].restless.windows.length, 0);
  assert.equal((await call("/api/barn-watch/device/tuning")).status, 401);
});

async function simulateSnapshotMemoryLoss() {
  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchIngest.resetBarnWatchIngest();
  barnWatchIngest.forgetBarnWatchIngestSnapshots();
  barnWatchFeedback.forgetBarnWatchFeedbackMemory();
}

test("alert history lists stored snapshots after restart and after the 6h memory TTL", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const armed = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  assert.equal(armed.status, 200, JSON.stringify(armed.data));
  const created = await postEvent({ id: "evt-restart-snap", ts: "2027-01-01T13:12:00.000Z", type: "restless" });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const stored = await db.query("select event_id from barn_watch_event_snapshots where event_id=$1", [created.data.eventId]);
  assert.equal(stored.rows.length, 1);

  await simulateSnapshotMemoryLoss();
  const afterRestart = await call(`/api/barns/${barnId}/watch-events`, { token: memberToken });
  assert.equal(afterRestart.status, 200, JSON.stringify(afterRestart.data));
  const restarted = afterRestart.data.find((event) => event.id === created.data.eventId);
  assert.equal(restarted.hasSnapshot, true);
  assert.equal(restarted.snapshotStatus, "available");
  assert.equal(restarted.snapshotPath, `/api/barns/${barnId}/watch-events/${created.data.eventId}/snapshot.jpg`);
  const shot = await call(restarted.snapshotPath, { token: memberToken });
  assert.equal(shot.status, 200);
  assert.equal(shot.buf[0], 0xff);

  barnWatchFeedback.pruneBarnWatchFeedbackSnapshots(Date.now() + 7 * 60 * 60 * 1000);
  barnWatchIngest.forgetBarnWatchIngestSnapshots();
  const afterTtl = await call(`/api/barns/${barnId}/watch-events`, { token: memberToken });
  const expired = afterTtl.data.find((event) => event.id === created.data.eventId);
  assert.equal(expired.hasSnapshot, true);
  assert.equal(expired.snapshotStatus, "available");
  assert.equal(expired.snapshotUrl, restarted.snapshotPath);
});

test("event snapshots stay barn scoped and honor invite access", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const otherBarnId = (await db.query("insert into member_stables(name, owner_id) values ('Other Watch Barn', $1) returning id", [stranger])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Stranger','owner')",
    [otherBarnId, stranger],
  );
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
    [otherBarnId]: [{ id: "otherstall", name: "Other stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({
    [barnId]: "device-secret-1",
    [otherBarnId]: "device-secret-2",
  });
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  await call(`/api/barns/${otherBarnId}/cameras/otherstall/monitoring`, {
    method: "PUT",
    token: strangerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  const created = await postEvent({ id: "evt-scope-snap", ts: "2027-01-01T14:00:00.000Z", type: "restless" });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const other = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-2", "Idempotency-Key": "evt-other-snap" },
    body: {
      id: "evt-other-snap",
      ts: "2027-01-01T14:01:00.000Z",
      camera: "otherstall",
      type: "restless",
      severity: "warning",
      details: {},
      snapshot: TINY_JPEG.toString("base64"),
    },
  });
  assert.equal(other.status, 200, JSON.stringify(other.data));

  const ownPath = `/api/barns/${barnId}/watch-events/${created.data.eventId}/snapshot.jpg`;
  assert.equal((await call(ownPath, { token: memberToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${other.data.eventId}/snapshot.jpg`, { token: memberToken })).status, 404);
  assert.equal((await call(`/api/barns/${otherBarnId}/watch-events/${created.data.eventId}/snapshot.jpg`, { token: strangerToken })).status, 404);
  assert.equal((await call(ownPath, { token: strangerToken })).status, 403);
  assert.equal((await call(ownPath)).status, 401);

  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { email: "stranger-feedback@example.test", name: "Vet" },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const token = invited.data.copyableLink.split("/").pop();
  assert.equal((await call(`/api/barns/watch-invites/${token}/accept`, { method: "POST", token: strangerToken })).status, 200);
  assert.equal((await call(ownPath, { token: strangerToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/watch-invites/${invited.data.id}`, { method: "DELETE", token: ownerToken })).status, 200);
  assert.equal((await call(ownPath, { token: strangerToken })).status, 403);

  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchFeedback.forgetBarnWatchFeedbackMemory();
  barnWatchIngest.forgetBarnWatchIngestSnapshots();
  const orphanId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  await db.query(
    "insert into barn_watch_event_snapshots(event_id, stable_id, camera_id, jpeg_base64) values ($1,$2,$3,$4)",
    [orphanId, barnId, "foalingstall1", TINY_JPEG.toString("base64")],
  );
  const orphan = await call(`/api/barns/${barnId}/watch-events/${orphanId}/snapshot.jpg`, { token: memberToken });
  assert.equal(orphan.status, 200);
  assert.equal(orphan.cacheControl, "private, no-store");
});

test("offline events without a JPEG report snapshotStatus offline", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  const created = await postEvent({
    id: "evt-offline-snap",
    ts: new Date().toISOString(),
    type: "no_video",
    severity: "critical",
    snapshot: false,
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const listed = await call(`/api/barns/${barnId}/watch-events`, { token: memberToken });
  const row = listed.data.find((event) => event.id === created.data.eventId);
  assert.equal(row.hasSnapshot, false);
  assert.equal(row.snapshotStatus, "offline");
  assert.equal(row.snapshotPath, null);
});

test("a failed watcher JPEG write is retried once", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  barnWatchFeedback.forceBarnWatchSnapshotWriteError({ code: "57014", message: "forced snapshot write error" }, 1);
  const created = await postEvent({ id: "evt-retry-snap", ts: "2027-01-01T15:00:00.000Z", type: "restless" });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(barnWatchFeedback.barnWatchSnapshotWriteAttempts() >= 2, true);
  const stored = await db.query("select event_id from barn_watch_event_snapshots where event_id=$1", [created.data.eventId]);
  assert.equal(stored.rows.length, 1);
  barnWatchFeedback.forceBarnWatchSnapshotWriteError(null);
});
