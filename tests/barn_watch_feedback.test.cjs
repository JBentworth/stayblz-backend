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
const barnWatchMonitor = require("../dist/lib/barnWatchMonitor");
const barnWatchDevices = require("../dist/lib/barnWatchDevices");
const barnWatchIngest = require("../dist/lib/barnWatchIngest");
const barnWatchFeedback = require("../dist/lib/barnWatchFeedback");
const barnWatchTime = require("../dist/lib/barnWatchTime");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";
const stranger = "d4444444-4444-4444-8444-444444444444";

let database, db, server, origin, barnId;
let ownerToken, managerToken, memberToken, strangerToken;
const tokens = [];
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b]);

function resetAll() {
  barnWatch.resetBarnWatchState();
  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchDevices.resetBarnWatchDevices();
  barnWatchIngest.resetBarnWatchIngest();
  barnWatchFeedback.resetBarnWatchFeedback();
}

function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  resetAll();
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
  delete process.env.BARN_WATCH_VIEWERS_JSON;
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
  const buf = Buffer.from(await response.arrayBuffer());
  const text = buf.toString("utf8");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, text, buf, headers: response.headers };
}

async function arm() {
  process.env.FEATURE_BARN_WATCH = "on";
  camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: "https://example.test/live.m3u8" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  process.env.BARN_WATCH_VIEWERS_JSON = JSON.stringify({ [barnId]: [member] });
}

async function postEvent(body) {
  return call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body,
  });
}

test("barn timezone and 30-minute buckets follow DST in the barn zone", () => {
  const zone = "America/Los_Angeles";
  const before = barnWatchTime.bucketFor("2027-03-14T09:30:00.000Z", zone);
  const after = barnWatchTime.bucketFor("2027-03-14T10:30:00.000Z", zone);
  assert.equal(before.start, "01:30");
  assert.equal(after.start, "03:30");
  assert.equal(barnWatchTime.zoneParts("2027-03-14T09:30:00.000Z", zone).hour, 1);
  assert.equal(barnWatchTime.zoneParts("2027-03-14T10:30:00.000Z", zone).hour, 3);
  const denver = barnWatchTime.bucketFor("2027-03-14T08:30:00.000Z", "America/Denver");
  assert.equal(denver.start, "01:30");
  const denverAfter = barnWatchTime.bucketFor("2027-03-14T09:30:00.000Z", "America/Denver");
  assert.equal(denverAfter.start, "03:30");
});

test("alert history includes event time, severity, snapshot path, and stays viewer-scoped", async () => {
  await arm();
  const saved = await call(`/api/barns/${barnId}/watch-settings`, {
    method: "PUT",
    token: ownerToken,
    body: { timezone: "America/Los_Angeles", schedule: { windows: [] } },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.timezone, "America/Los_Angeles");

  const created = await postEvent({
    id: "evt-snap-1",
    ts: "2027-01-01T14:35:00.000Z",
    camera: "foalingstall1",
    type: "restless",
    severity: "warning",
    snapshot: jpeg.toString("base64"),
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const listed = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  assert.equal(listed.status, 200);
  assert.equal(listed.data[0].createdAt, "2027-01-01T14:35:00.000Z");
  assert.equal(listed.data[0].severity, "warning");
  assert.equal(listed.data[0].barnTimezone, "America/Los_Angeles");
  assert.equal(listed.data[0].hasSnapshot, true);
  assert.match(listed.data[0].snapshotPath, /snapshot\.jpg$/);

  const snap = await call(listed.data[0].snapshotPath, { token: memberToken });
  assert.equal(snap.status, 200);
  assert.equal(snap.headers.get("content-type"), "image/jpeg");
  assert.equal(snap.buf[0], 0xff);
  assert.equal((await call(listed.data[0].snapshotPath, { token: strangerToken })).status, 403);
  assert.equal((await call(listed.data[0].snapshotPath)).status, 401);
});

test("false alarm reasons persist and viewer feedback is recorded but not applied", async () => {
  await arm();
  await call(`/api/barns/${barnId}/watch-settings`, {
    method: "PUT",
    token: ownerToken,
    body: { timezone: "Pacific/Honolulu", schedule: { windows: [] } },
  });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const created = await postEvent({
      id: `evt-fa-${i}`,
      ts: `2027-01-02T16:${10 + i}:00.000Z`,
      camera: "foalingstall1",
      type: "restless",
      severity: "critical",
    });
    ids.push(created.data.eventId);
    const viewer = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/feedback`, {
      method: "POST",
      token: memberToken,
      body: { label: "false_alarm", reason: "barn_chores" },
    });
    assert.equal(viewer.status, 200, JSON.stringify(viewer.data));
    assert.equal(viewer.data.applied, false);
    assert.equal(viewer.data.role, "member");
  }
  let tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(tuning.status, 200, JSON.stringify(tuning.data));
  assert.equal(tuning.data.cameras[0].buckets.length, 0);

  for (const eventId of ids) {
    const ownerMark = await call(`/api/barns/${barnId}/watch-events/${eventId}/feedback`, {
      method: "POST",
      token: ownerToken,
      body: { label: "false_alarm", reason: "lighting_camera", note: "IR glare" },
    });
    assert.equal(ownerMark.status, 200, JSON.stringify(ownerMark.data));
    assert.equal(ownerMark.data.applied, true);
    assert.equal(ownerMark.data.reason, "lighting_camera");
  }
  tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(tuning.data.timezone, "Pacific/Honolulu");
  assert.equal(tuning.data.cameras[0].buckets.length >= 1, true);
  assert.equal(tuning.data.cameras[0].buckets[0].multiplier <= 1.5, true);
  assert.equal(tuning.data.rules.neverMute, true);
  assert.equal(tuning.data.rules.neverDrop, true);
});

test("critical types are never suppressed and the 1.5x restless cap holds", async () => {
  await arm();
  await call(`/api/barns/${barnId}/watch-settings`, {
    method: "PUT",
    token: ownerToken,
    body: {
      timezone: "America/Chicago",
      schedule: { windows: [{ weekday: 5, start: "06:00", end: "09:00", label: "Morning feed" }] },
    },
  });
  const restlessIds = [];
  for (let i = 0; i < 6; i++) {
    const created = await postEvent({
      id: `evt-cap-${i}`,
      ts: `2027-01-01T12:${10 + i}:00.000Z`,
      camera: "foalingstall1",
      type: "restless",
      severity: "critical",
    });
    restlessIds.push(created.data.eventId);
    await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/feedback`, {
      method: "POST",
      token: managerToken,
      body: { label: "false_alarm", reason: "barn_chores" },
    });
  }
  const tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  for (const bucket of tuning.data.cameras[0].buckets) {
    assert.equal(bucket.multiplier <= 1.5, true);
    assert.equal(bucket.multiplier >= 0.75, true);
  }
  assert.deepEqual(tuning.data.rules.neverAffect, ["down_long", "up_down", "no_video", "foal_watch_offline", "video_restored"]);

  const down = await postEvent({
    id: "evt-down-1",
    ts: "2027-01-01T12:20:00.000Z",
    camera: "foalingstall1",
    type: "down_long",
    severity: "critical",
  });
  assert.equal(down.status, 200, JSON.stringify(down.data));
  assert.equal(down.data.severity, "warning");
  const listed = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  const downRow = listed.data.find((row) => row.id === down.data.eventId);
  assert.equal(downRow.type, "down_long");
  assert.notEqual(downRow.severity, "info");

  const up = await postEvent({
    id: "evt-up-1",
    ts: "2027-01-01T18:00:00.000Z",
    camera: "foalingstall1",
    type: "up_down",
    severity: "critical",
  });
  const noVideo = await postEvent({
    id: "evt-novid-1",
    ts: "2027-01-01T18:01:00.000Z",
    camera: "foalingstall1",
    type: "no_video",
    severity: "critical",
  });
  assert.equal(up.data.severity, "warning");
  assert.equal(noVideo.data.severity, "critical");

  const escalating = await postEvent({
    id: "evt-rest-esc",
    ts: "2027-01-01T12:21:00.000Z",
    camera: "foalingstall1",
    type: "restless",
    severity: "critical",
  });
  const after = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  const rest = after.data.find((row) => row.id === escalating.data.eventId);
  assert.equal(rest.severity, "critical");
});

test("barn work hours label standalone restless and seed tuning without three false alarms", async () => {
  await arm();
  await call(`/api/barns/${barnId}/watch-settings`, {
    method: "PUT",
    token: ownerToken,
    body: {
      timezone: "America/New_York",
      schedule: { windows: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start: "06:00", end: "09:00", label: "Morning feed" })) },
    },
  });
  const created = await postEvent({
    id: "evt-work-1",
    ts: "2027-01-01T12:35:00.000Z",
    camera: "foalingstall1",
    type: "restless",
    severity: "critical",
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.severity, "warning");
  const listed = await call(`/api/barns/${barnId}/watch-events`, { token: ownerToken });
  const row = listed.data.find((item) => item.id === created.data.eventId);
  assert.equal(row.title, "During barn work hours - likely chores");
  assert.equal(row.barnWorkHours, true);
  const tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  const seeded = tuning.data.cameras[0].buckets.filter((bucket) => bucket.source === "barn_schedule");
  assert.equal(seeded.length > 0, true);
  assert.equal(seeded.every((bucket) => bucket.multiplier <= 1.5), true);
});

test("missed wins over false alarms in the same bucket and tuning expires after 14 days", async () => {
  await arm();
  await call(`/api/barns/${barnId}/watch-settings`, {
    method: "PUT",
    token: ownerToken,
    body: { timezone: "Europe/London", schedule: { windows: [] } },
  });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const created = await postEvent({
      id: `evt-miss-${i}`,
      ts: `2027-01-03T08:${10 + i}:00.000Z`,
      camera: "foalingstall1",
      type: "restless",
      severity: "warning",
    });
    ids.push(created.data.eventId);
    await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/feedback`, {
      method: "POST",
      token: ownerToken,
      body: { label: "false_alarm", reason: "other" },
    });
  }
  let tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  const londonBucket = () => tuning.data.cameras[0].buckets.find((bucket) => bucket.weekday === 0 && bucket.start === "08:00");
  assert.equal(londonBucket().source, "feedback");

  const missed = await call(`/api/barns/${barnId}/watch-events/${ids[0]}/feedback`, {
    method: "POST",
    token: ownerToken,
    body: { label: "missed" },
  });
  assert.equal(missed.status, 200, JSON.stringify(missed.data));
  tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(londonBucket().source, "missed", JSON.stringify(tuning.data.cameras[0].buckets));
  assert.equal(londonBucket().multiplier, 0.75);

  barnWatchFeedback.ageBarnWatchFeedback(barnId, 15 * 24 * 60 * 60 * 1000);
  tuning = await call("/api/barn-watch/device/tuning", {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(londonBucket(), undefined);

  const learned = await call(`/api/barns/${barnId}/cameras/foalingstall1/learned`, { token: ownerToken });
  assert.equal(learned.status, 200);
  const reset = await call(`/api/barns/${barnId}/cameras/foalingstall1/learned/reset`, { method: "POST", token: ownerToken });
  assert.equal(reset.status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras/foalingstall1/learned`, { token: memberToken })).status, 403);
});

test("device tuning rejects a missing key and settings reject a bad zone", async () => {
  await arm();
  assert.equal((await call("/api/barn-watch/device/tuning")).status, 401);
  const bad = await call(`/api/barns/${barnId}/watch-settings`, {
    method: "PUT",
    token: ownerToken,
    body: { timezone: "Not/AZone" },
  });
  assert.equal(bad.status, 400);
  assert.equal((await call(`/api/barns/${barnId}/watch-settings`, { method: "PUT", token: memberToken, body: { timezone: "UTC" } })).status, 403);
});
