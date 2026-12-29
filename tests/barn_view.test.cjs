// Barn View V1: feature flag, roles, signed MediaMTX tokens, multi-mode AI Watch, catalog.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.ENABLE_BARN_VIEW = "on";
process.env.MEDIAMTX_PUBLIC_HLS_BASE = "https://hls.example.test";
process.env.BARN_VIEW_PLAYBACK_SECRET = "barn-view-test-secret";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const flags = require("../dist/lib/barnViewFlag");
const cryptoLib = require("../dist/lib/barnViewCrypto");
const catalog = require("../dist/lib/barnViewCatalog");
const ai = require("../dist/lib/barnViewAi");
const monitor = require("../dist/lib/barnViewMonitor");
const alerts = require("../dist/lib/barnViewAlerts");

const owner = "81111111-1111-4111-8111-111111111111";
const manager = "82222222-2222-4222-8222-222222222222";
const trainer = "83333333-3333-4333-8333-333333333333";
const visitor = "84444444-4444-4444-8444-444444444444";
const tokens = {};
const stored = new Map();
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("barn-frame")]);
let database, db, server, origin, stable, horseId, cameraId, spareCameraId, bridgeId, pairingCode, bridgeToken;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [manager, "Morgan"], [trainer, "Terry"], [visitor, "Vic"]]) {
    const email = name.toLowerCase() + "@barnview.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  supabase.storage.from = () => ({
    upload: async (path, body) => (stored.set(path, Buffer.from(body)), { error: null }),
    download: async (path) =>
      stored.has(path) ? { data: new Blob([stored.get(path)]), error: null } : { data: null, error: new Error("missing") },
    remove: async (paths) => (paths.forEach((p) => stored.delete(p)), { error: null }),
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  ai.useBarnViewAiAnalyzer(null);
  alerts.useBarnViewAlertSenders(null);
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, body, type, headers: extra } = {}) {
  const headers = { ...(extra ?? {}) };
  if (as) headers.Authorization = "Bearer " + tokens[as];
  if (json !== undefined) headers["Content-Type"] = "application/json";
  if (type) headers["Content-Type"] = type;
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined || body !== undefined ? "POST" : "GET"),
    headers,
    body: json !== undefined ? JSON.stringify(json) : body,
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let data = null;
  try {
    data = JSON.parse(buffer.toString());
  } catch {}
  return { status: res.status, data, buffer };
}

test("ENABLE_BARN_VIEW is on only for the exact string on", () => {
  const previous = process.env.ENABLE_BARN_VIEW;
  process.env.ENABLE_BARN_VIEW = "on";
  assert.equal(flags.barnViewOn(), true);
  process.env.ENABLE_BARN_VIEW = "ON";
  assert.equal(flags.barnViewOn(), false);
  process.env.ENABLE_BARN_VIEW = "true";
  assert.equal(flags.barnViewOn(), false);
  delete process.env.ENABLE_BARN_VIEW;
  assert.equal(flags.barnViewOn(), false);
  process.env.ENABLE_BARN_VIEW = previous;
});

test("compatible catalog lists verified cameras and never lists Go PT Ultra as compatible", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "View Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Morgan Test','manager')", [stable, manager]);
  const horse = await call("/api/community/horses", {
    as: owner,
    json: { name: "Daisy", breed: "Quarter Horse", sex: "mare", status: "breeding", visibility: "members" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.horse?.id ?? horse.data.item?.id ?? horse.data.id;
  assert.ok(horseId, JSON.stringify(horse.data));

  const listed = await call("/api/barn-view/compatible-cameras", { as: owner });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const names = listed.data.compatible.map((row) => row.name);
  assert.deepEqual(
    listed.data.compatible.map((row) => row.asin),
    ["B09Y8TLP25", "B08LKC9BJ8", "B07THQDSBD", "B07K74GWX5", "B07Z841XYD", "B0CYGC7SCM", "B0BJQ9FT24", "B0DMNB4VZ3", "B0DH3PLZ6N"],
  );
  assert.equal(listed.data.compatible.find((row) => row.asin === "B08LKC9BJ8").amazonUrl, "https://www.amazon.com/dp/B08LKC9BJ8");
  assert.equal(listed.data.compatible.find((row) => row.asin === "B09Y8TLP25").priceUsd, 28.99);
  assert.equal(names.includes("Reolink Go PT Ultra"), false);
  assert.ok(listed.data.incompatible.some((row) => row.name === "Reolink Go PT Ultra"));
  assert.ok(listed.data.incompatible.some((row) => row.id === "ring"));
  assert.equal(JSON.stringify(listed.data.compatible).includes("Go PT Ultra"), false);
  assert.equal(catalog.COMPATIBLE_CAMERAS.some((row) => /Go PT Ultra/i.test(row.name)), false);
});

test("signed-out visitors cannot list cameras and members cannot manage the barn", async () => {
  assert.equal((await call("/api/barn-view/cameras")).status, 401);
  const denied = await call("/api/barn-view/cameras", { as: visitor });
  assert.equal(denied.status, 200);
  assert.deepEqual(denied.data.cameras, []);
  const create = await call("/api/barn-view/cameras", {
    as: visitor,
    json: { stableId: stable, name: "Visitor cam", connectionType: "spare_phone" },
  });
  assert.equal(create.status, 403);
});

test("owners can add a camera, link a My Horses horse, and hide RTSP secrets", async () => {
  const created = await call("/api/barn-view/cameras", {
    as: owner,
    json: {
      stableId: stable,
      name: "Foaling stall 1",
      locationType: "stall",
      stallLabel: "Stall 1",
      connectionType: "barn_bridge_rtsp",
      watchMode: "foaling",
      rtspUrl: "rtsp://barn-user:secret-pass@192.168.1.20/stream",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  cameraId = created.data.camera.id;
  assert.equal(created.data.camera.hasRtspPath, true);
  assert.ok(created.data.uploadToken);
  assert.equal(JSON.stringify(created.data).includes("secret-pass"), false);
  assert.equal(JSON.stringify(created.data).includes("rtsp://"), false);
  const linked = await call(`/api/barn-view/cameras/${cameraId}/horses`, {
    as: owner,
    json: { horseId, isPrimary: true },
  });
  assert.equal(linked.status, 201, JSON.stringify(linked.data));
  assert.equal(linked.data.horses[0].horseId, horseId);
  const withHorses = await call("/api/barn-view/cameras", {
    as: owner,
    json: { stableId: stable, name: "Linked stall", connectionType: "barn_bridge", horseIds: [horseId], watchMode: "stall_safety", sampleIntervalSec: 45 },
  });
  assert.equal(withHorses.status, 201, JSON.stringify(withHorses.data));
  assert.equal(withHorses.data.camera.horses[0].horseId, horseId);
  const listed = await call(`/api/barn-view/cameras?horseId=${horseId}`, { as: owner });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.cameras[0].horses[0].name, "Daisy");
});

test("trainers see a camera only after an access grant", async () => {
  const before = await call("/api/barn-view/cameras", { as: trainer });
  assert.equal(before.status, 200);
  assert.equal(before.data.cameras.length, 0);
  const grant = await call(`/api/barn-view/cameras/${cameraId}/access`, {
    as: owner,
    json: { granteeUserId: trainer, granteeRole: "trainer", canViewLive: true, canReceiveAlerts: true },
  });
  assert.equal(grant.status, 201, JSON.stringify(grant.data));
  const after = await call("/api/barn-view/cameras", { as: trainer });
  assert.equal(after.data.cameras.length, 1);
  const manage = await call(`/api/barn-view/cameras/${cameraId}`, {
    as: trainer,
    method: "PATCH",
    json: { name: "Hacked" },
  });
  assert.equal(manage.status, 403);
});

test("playback tokens last 15 minutes and MediaMTX read/publish auth is enforced", async () => {
  const playback = await call(`/api/barn-view/cameras/${cameraId}/playback-token`, { as: trainer, json: {} });
  assert.equal(playback.status, 200, JSON.stringify(playback.data));
  assert.equal(playback.data.expiresInSec, 900);
  assert.match(playback.data.hlsUrl, /^https:\/\/hls\.example\.test\//);
  const verified = cryptoLib.verifyPlaybackToken(playback.data.token);
  assert.equal(verified.userId, trainer);
  assert.equal(verified.cameraId, cameraId);
  const expired = cryptoLib.signPlaybackToken(trainer, cameraId, Date.now() - 1_000_000);
  assert.equal(cryptoLib.verifyPlaybackToken(expired.token), null);

  const camera = (await db.query("select stream_key, bridge_id from barn_cameras where id=$1", [cameraId])).rows[0];
  const read = await call("/api/barn-view/mediamtx/auth", {
    json: { action: "read", path: camera.stream_key, query: `token=${playback.data.token}` },
  });
  assert.equal(read.status, 200, JSON.stringify(read.data));
  const badRead = await call("/api/barn-view/mediamtx/auth", {
    json: { action: "read", path: camera.stream_key, query: "token=nope" },
  });
  assert.equal(badRead.status, 401);

  const bridge = await call("/api/barn-view/bridges", { as: owner, json: { stableId: stable, name: "Aisle Pi" } });
  assert.equal(bridge.status, 201, JSON.stringify(bridge.data));
  bridgeId = bridge.data.bridge.id;
  pairingCode = bridge.data.bridge.pairingCode;
  await call(`/api/barn-view/cameras/${cameraId}`, { as: owner, method: "PATCH", json: { bridgeId } });
  const paired = await call("/api/barn-view/bridges/heartbeat", { json: { pairingCode, version: "1.0.0" } });
  assert.equal(paired.status, 200, JSON.stringify(paired.data));
  bridgeToken = paired.data.bridgeToken;
  assert.ok(bridgeToken);
  assert.equal(paired.data.cameras[0].localRtsp.includes("secret-pass"), true);
  const listed = await call("/api/barn-view/bridges?stableId=" + stable, { as: owner });
  assert.equal(JSON.stringify(listed.data).includes(bridgeToken), false);
  const publish = await call("/api/barn-view/mediamtx/auth", {
    json: { action: "publish", path: camera.stream_key, password: bridgeToken },
  });
  assert.equal(publish.status, 200, JSON.stringify(publish.data));
  const badPublish = await call("/api/barn-view/mediamtx/auth", {
    json: { action: "publish", path: camera.stream_key, password: "wrong" },
  });
  assert.equal(badPublish.status, 401);
});

test("frame upload runs the matching watch-mode prompt and skips training", async () => {
  const prompts = [];
  ai.useBarnViewAiAnalyzer(async (input) => {
    prompts.push(ai.promptForMode(input.watchMode, input.customPrompt, input.horseName));
    return {
      watch_mode: input.watchMode,
      state: "active_foaling",
      confidence: 0.91,
      summary: "The mare looks like she is foaling.",
      signs: ["foal_visible"],
      severity: "critical",
      alert: true,
    };
  });
  alerts.useBarnViewAlertSenders({
    push: async () => ({ sent: 1 }),
    dm: async () => ({ sent: 1 }),
    email: async () => ({ sent: true }),
    sms: async () => ({ sent: true }),
  });

  const foaling = await call(`/api/barn-view/cameras/${cameraId}/frame`, {
    as: owner,
    type: "image/jpeg",
    body: JPEG,
  });
  assert.equal(foaling.status, 200, JSON.stringify(foaling.data));
  assert.equal(foaling.data.aiRan, true);
  assert.match(prompts[0], /foaling stall camera/i);
  assert.equal(foaling.data.event.summary.includes("does not replace physical checks"), false);
  assert.match(foaling.data.disclaimer, /does not replace physical checks/);
  assert.match(foaling.data.event.disclaimer, /does not replace physical checks/);

  const spare = await call("/api/barn-view/cameras", {
    as: owner,
    json: { stableId: stable, name: "Spare phone", connectionType: "spare_phone", watchMode: "training", aiEnabled: true },
  });
  spareCameraId = spare.data.camera.id;
  const training = await call(`/api/barn-view/cameras/${spareCameraId}/frame`, {
    as: owner,
    type: "image/jpeg",
    body: JPEG,
  });
  assert.equal(training.status, 200, JSON.stringify(training.data));
  assert.equal(training.data.aiRan, false);

  await call(`/api/barn-view/cameras/${spareCameraId}`, {
    as: owner,
    method: "PATCH",
    json: { watchMode: "sick_colic" },
  });
  const colic = await call(`/api/barn-view/cameras/${spareCameraId}/frame`, {
    as: owner,
    type: "image/jpeg",
    body: JPEG,
  });
  assert.equal(colic.status, 200, JSON.stringify(colic.data));
  assert.match(prompts.at(-1), /sick or colicky/i);

  await call(`/api/barn-view/cameras/${spareCameraId}`, { as: owner, method: "PATCH", json: { watchMode: "stall_safety" } });
  await call(`/api/barn-view/cameras/${spareCameraId}/frame`, { as: owner, type: "image/jpeg", body: JPEG });
  assert.match(prompts.at(-1), /stall safety/i);

  await call(`/api/barn-view/cameras/${spareCameraId}`, {
    as: owner,
    method: "PATCH",
    json: { watchMode: "custom", customWatchPrompt: "Alert if the stall door is open." },
  });
  await call(`/api/barn-view/cameras/${spareCameraId}/frame`, { as: owner, type: "image/jpeg", body: JPEG });
  assert.match(prompts.at(-1), /stall door is open/);

  const events = await call(`/api/barn-view/cameras/${cameraId}/events`, { as: trainer });
  assert.equal(events.status, 200);
  assert.ok(events.data.events.length >= 1);
  const ack = await call(`/api/barn-view/events/${events.data.events[0].id}/acknowledge`, { as: trainer, json: {} });
  assert.equal(ack.status, 200, JSON.stringify(ack.data));
});

test("feature flag off hides Barn View from signed-in users", async () => {
  process.env.ENABLE_BARN_VIEW = "off";
  const hidden = await call("/api/barn-view/cameras", { as: owner });
  assert.equal(hidden.status, 404);
  assert.equal(hidden.data.code, "feature_disabled");
  process.env.ENABLE_BARN_VIEW = "on";
});

test("email grants, upload tokens, and heartbeat rate limits work", async () => {
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [trainer, "terry@barnview.test", "Terry", "Trainer"]);
  const grant = await call(`/api/barn-view/cameras/${cameraId}/grants`, {
    as: owner,
    json: { email: "terry@barnview.test", granteeRole: "trainer", level: "view" },
  });
  assert.equal(grant.status, 201, JSON.stringify(grant.data));
  assert.equal(grant.data.grant.granteeRole, "trainer");
  const listed = await call(`/api/barn-view/cameras/${cameraId}/grants`, { as: owner });
  assert.equal(listed.status, 200);
  const trainerGrant = listed.data.grants.find((row) => row.granteeRole === "trainer");
  assert.ok(trainerGrant);
  assert.equal(trainerGrant.name, "Terry Trainer");
  assert.equal(trainerGrant.email, "terry@barnview.test");
  assert.equal(listed.data.access.find((row) => row.id === trainerGrant.id).name, "Terry Trainer");

  const detail = await call(`/api/barn-view/cameras/${cameraId}`, { as: owner });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  const viewerUpload = await call(`/api/barn-view/cameras/${cameraId}/frame`, {
    as: trainer,
    type: "image/jpeg",
    body: JPEG,
  });
  assert.equal(viewerUpload.status, 403);
  const removed = await call(`/api/barn-view/cameras/${cameraId}/grants/${trainerGrant.id}`, { as: owner, method: "DELETE" });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  const afterRemove = await call(`/api/barn-view/cameras/${cameraId}/grants`, { as: owner });
  assert.equal(afterRemove.data.grants.some((row) => row.id === trainerGrant.id), false);
  const restored = await call(`/api/barn-view/cameras/${cameraId}/access`, {
    as: owner,
    json: { granteeUserId: trainer, granteeRole: "trainer", canViewLive: true, canReceiveAlerts: true },
  });
  assert.equal(restored.status, 201, JSON.stringify(restored.data));

  const created = await call("/api/barn-view/cameras", {
    as: owner,
    json: { stableId: stable, name: "Spare token cam", connectionType: "spare_phone", horseIds: [horseId] },
  });
  const tokenUpload = await call(`/api/barn-view/cameras/${created.data.camera.id}/frame?t=${created.data.uploadToken}`, {
    type: "image/jpeg",
    body: JPEG,
  });
  assert.equal(tokenUpload.status, 200, JSON.stringify(tokenUpload.data));

  process.env.BARN_VIEW_RATE_MAX = "1";
  const first = await call("/api/barn-view/bridges/heartbeat", { json: { pairingCode: "ZZZZZZZZ" } });
  const second = await call("/api/barn-view/bridges/heartbeat", { json: { pairingCode: "ZZZZZZZZ" } });
  delete process.env.BARN_VIEW_RATE_MAX;
  assert.ok(first.status === 401 || first.status === 429);
  assert.equal(second.status, 429);
});

test("Barn View cameras stay on /api/barn-view and do not take over reproduction camera paths", async () => {
  const listed = await call("/api/barn-view/cameras?stableId=" + stable, { as: owner });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.ok(listed.data.cameras.some((row) => row.id === cameraId));
  const reproduction = await call("/api/workspace/reproduction/cameras?stableId=" + stable, { as: owner });
  assert.notEqual(reproduction.status, 200);
});
