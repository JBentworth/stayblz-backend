const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";
process.env.FEATURE_BARN_WATCH = "on";
delete process.env.BARN_WATCH_SELF_SERVE;
delete process.env.BARN_WATCH_TEST_STREAM;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const barnWatch = require("../dist/lib/barnWatch");
const barnWatchDevices = require("../dist/lib/barnWatchDevices");
const barnWatchMonitor = require("../dist/lib/barnWatchMonitor");
const barnWatchWatchdog = require("../dist/lib/barnWatchWatchdog");
const barnWatchCalls = require("../dist/lib/barnWatchCalls");
const barnWatchCache = require("../dist/lib/barnWatchCache");
const barnWatchFeedback = require("../dist/lib/barnWatchFeedback");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const stranger = "d4444444-4444-4444-8444-444444444444";

let database, db, server, origin, barnId, otherBarnId, wyomingBarnId;
let ownerToken, managerToken, strangerToken;
const tokens = [];

async function resetWatch(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map ?? {});
  await barnWatch.resetBarnWatchState();
  barnWatchCalls.resetBarnWatchCalls();
  barnWatchCache.resetBarnWatchCache();
  barnWatchMonitor.resetBarnWatchMonitor();
  await barnWatchDevices.resetBarnWatchDevices();
  barnWatchFeedback.resetBarnWatchFeedback();
}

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
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
}

async function pairBarn(barn, name = "Barn Bridge") {
  const pairing = await call(`/api/barns/${barn}/watch-devices/pairing-code`, { method: "POST", token: ownerToken });
  assert.equal(pairing.status, 200, JSON.stringify(pairing.data));
  const paired = await call("/api/barn-watch/device/pair", {
    method: "POST",
    body: { code: pairing.data.code, deviceName: name, hwInfo: { model: "bridge" } },
  });
  assert.equal(paired.status, 201, JSON.stringify(paired.data));
  return { pairing, paired };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner@example.test"],
    [manager, "manager@example.test"],
    [stranger, "stranger@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch' where id=$1", [id, email, email.split("@")[0]]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Cedar Fort', $1) returning id", [owner])).rows[0].id;
  wyomingBarnId = (await db.query("insert into member_stables(name, owner_id) values ('Wyoming', $1) returning id", [owner])).rows[0].id;
  otherBarnId = (await db.query("insert into member_stables(name, owner_id) values ('Other Barn', $1) returning id", [stranger])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($4,$2,'Owner','owner'), ($5,$6,'Stranger','owner')",
    [barnId, owner, manager, wyomingBarnId, otherBarnId, stranger],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager@example.test", displayName: "Manager", role: "member", email: "manager@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger@example.test", displayName: "Stranger", role: "member", email: "stranger@example.test" });
  tokens.push(ownerToken, managerToken, strangerToken);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const token of tokens) auth.destroySession(token);
  delete process.env.FEATURE_BARN_WATCH;
  delete process.env.BARN_WATCH_SELF_SERVE;
  delete process.env.BARN_CAMERAS_JSON;
  delete process.env.BARN_WATCH_MAX_STREAMS;
  delete process.env.BARN_WATCH_BRIDGE_ORIGIN;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("self-serve stays hidden while BARN_WATCH_SELF_SERVE is off", async () => {
  delete process.env.BARN_WATCH_SELF_SERVE;
  await resetWatch({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  assert.equal((await call("/api/features")).data.barnWatchSelfServe, false);
  assert.equal((await call(`/api/barns/${barnId}/camera-capacity`, { token: ownerToken })).status, 404);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1`, { method: "PATCH", token: ownerToken, body: { name: "Nope" } })).status, 404);
});

test("pairing codes persist hashed, expire, and cannot be reused", async () => {
  process.env.BARN_WATCH_SELF_SERVE = "on";
  await resetWatch({});
  const managerDenied = await call(`/api/barns/${barnId}/watch-devices/pairing-code`, { method: "POST", token: managerToken });
  assert.equal(managerDenied.status, 403);
  assert.equal(managerDenied.data.error, "Only this barn's owner can add cameras.");

  const { pairing, paired } = await pairBarn(barnId);
  const stored = await db.query("select code_hash, used_at from barn_watch_pairing_codes");
  assert.equal(stored.rows.length, 1);
  assert.equal(stored.rows[0].code_hash.includes(pairing.data.code), false);
  assert.equal(Boolean(stored.rows[0].used_at), true);
  const reuse = await call("/api/barn-watch/device/pair", {
    method: "POST",
    body: { code: pairing.data.code, deviceName: "Again", hwInfo: {} },
  });
  assert.equal(reuse.status, 401);

  const second = await call(`/api/barns/${barnId}/watch-devices/pairing-code`, { method: "POST", token: ownerToken });
  barnWatchDevices.expirePairingCodeForTest(second.data.code);
  const expired = await call("/api/barn-watch/device/pair", {
    method: "POST",
    body: { code: second.data.code, deviceName: "Late", hwInfo: {} },
  });
  assert.equal(expired.status, 401);
  assert.equal(paired.data.barnId, barnId);
});

test("discovered cameras, default watch mode, battery flag, and no cloud passwords", async () => {
  process.env.BARN_WATCH_SELF_SERVE = "on";
  await resetWatch({});
  const { paired } = await pairBarn(barnId);
  const discovered = await call("/api/barn-watch/device/cameras/discovered", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
    body: [
      { ip: "192.168.1.20", mac: "aa:bb:cc:dd:ee:01", model: "RLC-810A", manufacturer: "Reolink", recorderId: "nvr-1", channelNumber: 1, rtspOk: true, onvifOk: true, needsCredentials: true },
      { ip: "192.168.1.21", mac: "aa:bb:cc:dd:ee:02", model: "Argus 3", manufacturer: "Reolink", battery: true, rtspOk: true },
    ],
  });
  assert.equal(discovered.status, 200, JSON.stringify(discovered.data));
  const listed = await call(`/api/barns/${barnId}/discovered-cameras`, { token: ownerToken });
  const wired = listed.data.find((camera) => camera.mac === "aa:bb:cc:dd:ee:01");
  const battery = listed.data.find((camera) => camera.mac === "aa:bb:cc:dd:ee:02");
  assert.equal(wired.recorderId, "nvr-1");
  assert.equal(wired.channelNumber, 1);
  assert.equal(wired.foalWatchSuitable, true);
  assert.equal(battery.battery, true);
  assert.equal(battery.foalWatchSuitable, false);

  const added = await call(`/api/barns/${barnId}/discovered-cameras/${wired.id}/add`, {
    method: "POST",
    token: ownerToken,
    body: { name: "Foaling stall", username: "cam-user", password: "cam-secret" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.equal(added.data.mode, "watch");
  const monitoring = await call(`/api/barns/${barnId}/cameras/${added.data.id}/monitoring`, { token: ownerToken });
  assert.equal(monitoring.data.mode, "watch");

  const foalingBattery = await call(`/api/barns/${barnId}/discovered-cameras/${battery.id}/add`, {
    method: "POST",
    token: ownerToken,
    body: { name: "Paddock", mode: "foaling" },
  });
  assert.equal(foalingBattery.status, 400);

  const cameras = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(cameras.data.some((camera) => camera.id === added.data.id), true);
  assert.equal(JSON.stringify(cameras.data).includes("cam-secret"), false);
  const otherBarn = await call(`/api/barns/${otherBarnId}/cameras`, { token: strangerToken });
  assert.equal(otherBarn.data.some((camera) => camera.id === added.data.id), false);
  assert.equal((await call(`/api/barns/${otherBarnId}/discovered-cameras`, { token: ownerToken })).status, 403);

  const config = await call("/api/barn-watch/device/config", {
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
  });
  assert.equal(config.status, 200, JSON.stringify(config.data));
  const deviceCamera = config.data.cameras.find((camera) => camera.id === added.data.id);
  assert.equal(deviceCamera.username, undefined);
  assert.equal(deviceCamera.password, undefined);
  assert.equal(JSON.stringify(config.data).includes("cam-secret"), false);
  const saved = await db.query("select username_enc, password_enc, stream_source, recorder_id, channel_number from barn_watch_added_cameras where camera_id=$1", [added.data.id]);
  assert.equal(saved.rows[0].username_enc, null);
  assert.equal(saved.rows[0].password_enc, null);
  assert.equal(saved.rows[0].stream_source, "bridge");
  assert.equal(saved.rows[0].recorder_id, "nvr-1");
});

test("restart reloads paired devices and added cameras from Postgres", async () => {
  process.env.BARN_WATCH_SELF_SERVE = "on";
  await resetWatch({});
  const { paired } = await pairBarn(barnId);
  await call("/api/barn-watch/device/cameras/discovered", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
    body: [{ mac: "aa:bb:cc:dd:ee:03", model: "RLC", manufacturer: "Reolink", rtspOk: true }],
  });
  const listed = await call(`/api/barns/${barnId}/discovered-cameras`, { token: ownerToken });
  const added = await call(`/api/barns/${barnId}/discovered-cameras/${listed.data[0].id}/add`, {
    method: "POST",
    token: ownerToken,
    body: { name: "Aisle" },
  });
  barnWatchDevices.forgetBarnWatchDevicesMemory();
  const cameras = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(cameras.data.some((camera) => camera.id === added.data.id && camera.name === "Aisle"), true);
  const devices = await call(`/api/barns/${barnId}/watch-devices`, { token: ownerToken });
  assert.equal(devices.data[0].id, paired.data.deviceId);
  const config = await call("/api/barn-watch/device/config", {
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
  });
  assert.equal(config.status, 200);
});

test("owner can rename and remove a camera, and a revoked bridge is rejected", async () => {
  process.env.BARN_WATCH_SELF_SERVE = "on";
  await resetWatch({});
  const { paired } = await pairBarn(barnId);
  await call("/api/barn-watch/device/cameras/discovered", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
    body: [{ mac: "aa:bb:cc:dd:ee:04", model: "RLC", manufacturer: "Reolink" }],
  });
  const listed = await call(`/api/barns/${barnId}/discovered-cameras`, { token: ownerToken });
  const added = await call(`/api/barns/${barnId}/discovered-cameras/${listed.data[0].id}/add`, {
    method: "POST",
    token: ownerToken,
    body: { name: "Aisle", mode: "foaling" },
  });
  assert.equal(added.data.mode, "foaling");
  assert.equal((await call(`/api/barns/${barnId}/cameras/${added.data.id}`, { method: "PATCH", token: managerToken, body: { name: "Nope" } })).status, 403);
  const renamed = await call(`/api/barns/${barnId}/cameras/${added.data.id}`, { method: "PATCH", token: ownerToken, body: { name: "North aisle" } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.name, "North aisle");

  await call(`/api/barns/${barnId}/cameras/${added.data.id}/monitoring`, { method: "PUT", token: ownerToken, body: { mode: "foaling" } });
  const armedAt = Date.now();
  await barnWatchWatchdog.tickBarnWatchWatchdog(armedAt);
  const silent = await barnWatchWatchdog.tickBarnWatchWatchdog(armedAt + 6 * 60 * 1000);
  assert.equal(silent.offline >= 1, true);

  const removed = await call(`/api/barns/${barnId}/cameras/${added.data.id}`, { method: "DELETE", token: ownerToken });
  assert.equal(removed.status, 200);
  const cameras = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(cameras.data.some((camera) => camera.id === added.data.id), false);
  const afterRemove = await barnWatchWatchdog.tickBarnWatchWatchdog(armedAt + 7 * 60 * 1000);
  assert.equal(barnWatch.camerasForBarn(barnId).some((camera) => camera.id === added.data.id), false);
  assert.equal(afterRemove.offline, 0);

  const revoked = await call(`/api/barns/${barnId}/watch-devices/${paired.data.deviceId}/revoke`, { method: "POST", token: ownerToken });
  assert.equal(revoked.status, 200);
  const denied = await call("/api/barn-watch/device/config", {
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
  });
  assert.equal(denied.status, 401);
});

test("adding past BARN_WATCH_MAX_STREAMS marks the camera pending_capacity", async () => {
  process.env.BARN_WATCH_SELF_SERVE = "on";
  process.env.BARN_WATCH_MAX_STREAMS = "1";
  await resetWatch({ [barnId]: [{ id: "stall-1", name: "Existing stall" }] });
  const { paired } = await pairBarn(barnId);
  await call("/api/barn-watch/device/cameras/discovered", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
    body: [{ mac: "aa:bb:cc:dd:ee:05", model: "RLC", manufacturer: "Reolink" }],
  });
  const listed = await call(`/api/barns/${barnId}/discovered-cameras`, { token: ownerToken });
  const added = await call(`/api/barns/${barnId}/discovered-cameras/${listed.data[0].id}/add`, {
    method: "POST",
    token: ownerToken,
    body: { name: "Overflow" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.equal(added.data.status, "pending_capacity");
  const cameras = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(cameras.data.find((camera) => camera.id === added.data.id).status, "pending_capacity");
  const capacity = await call(`/api/barns/${barnId}/camera-capacity`, { token: ownerToken });
  assert.equal(capacity.status, 200);
  assert.equal(capacity.data.maxStreams, 1);
  assert.equal(capacity.data.notices.length >= 1, true);
  assert.match(capacity.data.notices[0].message, /did not add capacity or change billing/);
  delete process.env.BARN_WATCH_MAX_STREAMS;
});

test("BARN_CAMERAS_JSON wins on id conflicts and stays barn-scoped", async () => {
  process.env.BARN_WATCH_SELF_SERVE = "on";
  await resetWatch({
    [barnId]: [{ id: "cam-aabbccddee06", name: "Env stall" }],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall" }],
  });
  const { paired } = await pairBarn(barnId);
  await call("/api/barn-watch/device/cameras/discovered", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
    body: [{ mac: "aa:bb:cc:dd:ee:06", model: "RLC", manufacturer: "Reolink" }],
  });
  const listed = await call(`/api/barns/${barnId}/discovered-cameras`, { token: ownerToken });
  await call(`/api/barns/${barnId}/discovered-cameras/${listed.data[0].id}/add`, {
    method: "POST",
    token: ownerToken,
    body: { name: "DB stall" },
  });
  const cameras = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  const match = cameras.data.find((camera) => camera.id === "cam-aabbccddee06");
  assert.equal(match.name, "Env stall");
  assert.equal(cameras.data.some((camera) => camera.id === "other-stall"), false);
});

test("a user with two barns sees both, an invitee sees one, and revoke drops it", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await resetWatch({
    [barnId]: [{ id: "cedar-1", name: "Cedar stall", snapshotUrl: "https://example.test/snap.jpg" }],
    [wyomingBarnId]: [{ id: "wy-1", name: "Wyoming stall" }],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall" }],
  });
  const both = await call("/api/me/barn-watch/barns", { token: ownerToken });
  assert.equal(both.status, 200, JSON.stringify(both.data));
  assert.deepEqual(both.data.barns.map((barn) => barn.name).sort(), ["Cedar Fort", "Wyoming"]);
  assert.equal(both.data.barns.every((barn) => barn.cameras[0].id && barn.cameras[0].mode && barn.cameras[0].status), true);
  assert.equal(both.data.barns.some((barn) => barn.id === otherBarnId), false);

  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { email: "stranger@example.test", name: "Vet" },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const accepted = await call(`/api/barns/watch-invites/id/${invited.data.id}/accept`, { method: "POST", token: strangerToken });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const invitedView = await call("/api/me/barn-watch/barns", { token: strangerToken });
  assert.deepEqual(invitedView.data.barns.map((barn) => barn.id).sort(), [barnId, otherBarnId].sort());
  assert.equal(invitedView.data.barns.some((barn) => barn.id === wyomingBarnId), false);

  assert.equal((await call(`/api/barns/${barnId}/watch-invites/${invited.data.id}`, { method: "DELETE", token: ownerToken })).status, 200);
  const afterRevoke = await call("/api/me/barn-watch/barns", { token: strangerToken });
  assert.deepEqual(afterRevoke.data.barns.map((barn) => barn.id), [otherBarnId]);
});
