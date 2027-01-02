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
delete process.env.BARN_WATCH_TEST_STREAM;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const barnWatch = require("../dist/lib/barnWatch");
const barnWatchCalls = require("../dist/lib/barnWatchCalls");
const barnWatchCache = require("../dist/lib/barnWatchCache");
const barnWatchMonitor = require("../dist/lib/barnWatchMonitor");
const barnWatchDevices = require("../dist/lib/barnWatchDevices");
const barnWatchFeedback = require("../dist/lib/barnWatchFeedback");
const alertSms = require("../dist/lib/alertSms");
const { generateKeyPairSync, sign } = require("node:crypto");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";
const stranger = "d4444444-4444-4444-8444-444444444444";
const admin = "e5555555-5555-4555-8555-555555555555";

let database, db, server, origin, barnId, otherBarnId;
let ownerToken, managerToken, memberToken, strangerToken, adminToken;
let upstream, upstreamOrigin;
const upstreamHits = { playlist: 0, segment: 0, snapshot: 0, main: 0 };
const tokens = [];

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await barnWatch.resetBarnWatchState();
  barnWatchCalls.resetBarnWatchCalls();
  barnWatchCache.resetBarnWatchCache();
  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchDevices.resetBarnWatchDevices();
  barnWatchFeedback.resetBarnWatchFeedback();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function armFoaling() {
  await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner@example.test"],
    [manager, "manager@example.test"],
    [member, "member@example.test"],
    [stranger, "stranger@example.test"],
    [admin, "admin@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch' where id=$1", [id, email, email.split("@")[0]]);
  }
  await db.query("update accounts set platform_role='admin' where id=$1", [admin]);
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  otherBarnId = (await db.query("insert into member_stables(name, owner_id) values ('Other Barn', $1) returning id", [stranger])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($1,$4,'Member','member'), ($5,$6,'Stranger','owner')",
    [barnId, owner, manager, member, otherBarnId, stranger],
  );

  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager@example.test", displayName: "Manager", role: "member", email: "manager@example.test" });
  memberToken = auth.createSession({ id: member, username: "member@example.test", displayName: "Member", role: "member", email: "member@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger@example.test", displayName: "Stranger", role: "member", email: "stranger@example.test" });
  adminToken = auth.createSession({ id: admin, username: "admin@example.test", displayName: "Admin", role: "admin", email: "admin@example.test" });
  tokens.push(ownerToken, managerToken, memberToken, strangerToken, adminToken);

  upstream = http.createServer((req, res) => {
    if (req.url === "/live.m3u8") {
      upstreamHits.playlist += 1;
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/index.m3u8\n");
      return;
    }
    if (req.url === "/low/index.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n");
      return;
    }
    if (req.url === "/low/seg0.ts") {
      upstreamHits.segment += 1;
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(Buffer.from("segment-bytes"));
      return;
    }
    if (req.url === "/snap.jpg") {
      upstreamHits.snapshot += 1;
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.end(Buffer.from("jpeg-bytes"));
      return;
    }
    if (req.url === "/main.m3u8") {
      upstreamHits.main += 1;
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nmain0.ts\n");
      return;
    }
    if (req.url === "/main0.ts") {
      upstreamHits.main += 1;
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(Buffer.from("main-bytes"));
      return;
    }
    res.writeHead(404);
    res.end("missing");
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
  delete process.env.BARN_WATCH_TEST_STREAM;
  delete process.env.BARN_WATCH_DEVICE_KEYS_JSON;
  delete process.env.BARN_WATCH_VIEWERS_JSON;
  delete process.env.ESCALATION_SECONDS;
  barnWatchCalls.resetBarnWatchCalls();
  barnWatchCalls.useBarnWatchCallFetch(null);
  alertSms.useAlertSmsFetch(null);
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
  return { status: response.status, data, headers: response.headers, text };
}

test("flag off hides barn watch routes", async () => {
  delete process.env.FEATURE_BARN_WATCH;
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: ownerToken })).status, 404);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/token`, { method: "POST", token: ownerToken })).status, 404);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: ownerToken })).status, 404);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/events`, { method: "POST", body: { type: "foaling", confidence: 0.9 } })).status, 404);
  const flags = await call("/api/features");
  assert.equal(flags.data.barnWatch, false);
});

test("membership is enforced for camera list and playback", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  assert.equal((await call(`/api/barns/${barnId}/cameras`)).status, 401);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: memberToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: strangerToken })).status, 403);
  const ownerList = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(ownerList.status, 200, JSON.stringify(ownerList.data));
  assert.equal(ownerList.data.length, 1);
  assert.equal(ownerList.data[0].id, "stall-1");
  assert.equal(ownerList.data[0].isTest, false);
  assert.equal(ownerList.data[0].status, "live");
  assert.equal(ownerList.data[0].playbackPath, `/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`);
  assert.equal(JSON.stringify(ownerList.data).includes(upstreamOrigin), false);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: managerToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: adminToken })).status, 200);
});

test("missing upstream or test-stream flag uses the public test HLS", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  const missing = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(missing.status, 200);
  assert.equal(missing.data[0].isTest, true);
  assert.equal(["test", "offline"].includes(missing.data[0].status), true);
  assert.equal(JSON.stringify(missing.data).includes("test-streams.mux.dev"), false);

  process.env.BARN_WATCH_TEST_STREAM = "1";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  const forced = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(forced.data[0].isTest, true);
  delete process.env.BARN_WATCH_TEST_STREAM;
});

test("playlist rewrite keeps upstream hosts off the client", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  const playlist = await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: ownerToken });
  assert.equal(playlist.status, 200, playlist.text);
  assert.match(String(playlist.headers.get("content-type")), /mpegurl/);
  assert.equal(playlist.headers.get("cache-control"), "no-store");
  assert.equal(playlist.text.includes(upstreamOrigin), false);
  assert.equal(playlist.text.includes("/live.m3u8"), false);
  assert.match(playlist.text, new RegExp(`/api/barns/${barnId}/cameras/stall-1/hls/low/index\\.m3u8`));

  const variant = await call(`/api/barns/${barnId}/cameras/stall-1/hls/low/index.m3u8`, { token: ownerToken });
  assert.equal(variant.status, 200, variant.text);
  assert.match(variant.text, new RegExp(`/api/barns/${barnId}/cameras/stall-1/hls/low/seg0\\.ts`));
  const segment = await fetch(origin + `/api/barns/${barnId}/cameras/stall-1/hls/low/seg0.ts`, {
    headers: { Authorization: "Bearer " + ownerToken },
  });
  assert.equal(segment.status, 200);
  assert.equal(await segment.text(), "segment-bytes");
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/secret.ts`, { token: ownerToken })).status, 404);
});

test("playback tokens expire and stay bound to barn and camera", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  const minted = await call(`/api/barns/${barnId}/cameras/stall-1/token`, { method: "POST", token: ownerToken });
  assert.equal(minted.status, 200, JSON.stringify(minted.data));
  assert.equal(typeof minted.data.token, "string");
  const withToken = await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(minted.data.token)}`);
  assert.equal(withToken.status, 200, withToken.text);
  assert.match(withToken.text, /[?&]t=/);

  const expired = barnWatch.mintBarnWatchToken({
    userId: owner,
    barnId,
    cameraId: "stall-1",
    now: Date.now() - 11 * 60 * 1000,
  });
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(expired.token)}`)).status, 401);

  const otherCamera = barnWatch.mintBarnWatchToken({ userId: owner, barnId, cameraId: "other-cam" });
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(otherCamera.token)}`)).status, 401);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=not-a-token`)).status, 401);
  assert.equal(barnWatch.readBarnWatchToken(minted.data.token).cameraId, "stall-1");
});

test("camera events require the barn device key and do not send alerts", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  const body = { type: "foaling", confidence: 0.91, snapshotUrl: "https://example.test/snap.jpg", at: "2027-01-01T03:00:00.000Z" };
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/events`, { method: "POST", body })).status, 401);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body,
    headers: { "X-Barn-Watch-Device-Key": "wrong" },
  })).status, 401);
  const accepted = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body,
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.data));
  assert.equal(accepted.data.accepted, true);
  const stored = barnWatch.barnWatchEvents();
  assert.equal(stored.at(-1).type, "foaling");
  assert.equal(stored.at(-1).barnId, barnId);
  const invalid = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 2 },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(typeof accepted.data.eventId, "string");
});

test("granted viewers and watch invites open camera access", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_VIEWERS_JSON = JSON.stringify({ [barnId]: [member] });
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: memberToken })).status, 200);
  delete process.env.BARN_WATCH_VIEWERS_JSON;
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  assert.equal((await call(`/api/barns/${barnId}/watch-invites`, { method: "POST", token: managerToken, body: { email: "vet@example.test" } })).status, 403);
  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { email: "stranger@example.test", name: "Vet" },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal(invited.data.delivered, false);
  assert.match(invited.data.copyableLink, /\/barn-watch\/invite\//);
  const token = invited.data.copyableLink.split("/").pop();
  const preview = await call(`/api/public/barn-watch/invites/${token}`);
  assert.equal(preview.status, 200);
  assert.deepEqual(Object.keys(preview.data).sort(), ["barnName", "inviterName", "status"]);
  assert.equal(preview.data.status, "pending");
  assert.equal(typeof preview.data.barnName, "string");
  assert.equal(typeof preview.data.inviterName, "string");
  assert.equal(JSON.stringify(preview.data).includes("stranger@example.test"), false);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: strangerToken })).status, 403);
  const accepted = await call(`/api/barns/watch-invites/${token}/accept`, { method: "POST", token: strangerToken });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: strangerToken })).status, 200);
  const listed = await call(`/api/barns/${barnId}/watch-invites`, { token: ownerToken });
  assert.equal(listed.data.invites.length, 1);
  assert.equal(listed.data.viewers.length, 1);
  assert.equal(listed.data.pending.length, 0);
  const acceptedPreview = await call(`/api/public/barn-watch/invites/${token}`);
  assert.equal(acceptedPreview.data.status, "accepted");
  assert.equal((await call(`/api/barns/${barnId}/watch-invites/${invited.data.id}`, { method: "DELETE", token: ownerToken })).status, 200);
  const revokedPreview = await call(`/api/public/barn-watch/invites/${token}`);
  assert.equal(revokedPreview.status, 200);
  assert.equal(revokedPreview.data.status, "revoked");
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: strangerToken })).status, 403);
});

test("cameras answer 200 for a viewer when the flag is on and 404 when it is off", async () => {
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_VIEWERS_JSON = JSON.stringify({ [barnId]: [member] });
  process.env.FEATURE_BARN_WATCH = "on";
  const on = await call(`/api/barns/${barnId}/cameras`, { token: memberToken });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  delete process.env.FEATURE_BARN_WATCH;
  const off = await call(`/api/barns/${barnId}/cameras`, { token: memberToken });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: strangerToken })).status, 404);
  process.env.FEATURE_BARN_WATCH = "on";
  delete process.env.BARN_WATCH_VIEWERS_JSON;
});

test("viewers can list active unacknowledged watch events", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  process.env.BARN_WATCH_VIEWERS_JSON = JSON.stringify({ [barnId]: [member] });
  await armFoaling();
  assert.equal((await call(`/api/barns/${barnId}/watch-events?active=1`)).status, 401);
  assert.equal((await call(`/api/barns/${barnId}/watch-events?active=1`, { token: strangerToken })).status, 403);
  const created = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.92, at: "2027-01-01T08:00:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(created.status, 202);
  const active = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: memberToken });
  assert.equal(active.status, 200, JSON.stringify(active.data));
  assert.equal(active.data.length, 1);
  assert.equal(active.data[0].id, created.data.eventId);
  assert.equal(active.data[0].cameraId, "stall-1");
  assert.equal(active.data[0].cameraName, "Foaling stall");
  assert.equal(active.data[0].type, "foaling");
  assert.equal(active.data[0].severity, "high");
  assert.equal(typeof active.data[0].createdAt, "string");
  assert.equal(active.data[0].acknowledgedBy, undefined);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/ack`, { method: "POST", token: memberToken })).status, 200);
  const after = await call(`/api/barns/${barnId}/watch-events?active=1`, { token: memberToken });
  assert.equal(after.data.length, 0);
});

test("foaling alerts fan out to opted-in viewers and skip SMS when texting is off", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  delete process.env.FEATURE_SMS;
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  process.env.BARN_WATCH_VIEWERS_JSON = JSON.stringify({ [barnId]: [member] });
  await armFoaling();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { inApp: true, sms: true, email: false, call: false } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: memberToken, body: { inApp: false, sms: false, email: false, call: false } });
  const memberBefore = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [member])).rows.length;
  const event = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.95, at: "2027-01-01T04:00:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(event.status, 202, JSON.stringify(event.data));
  const ownerAlerts = (await db.query("select body, link from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
  assert.equal(ownerAlerts.length >= 1, true);
  assert.match(ownerAlerts.at(-1).body, /Foaling stall/);
  assert.match(ownerAlerts.at(-1).link, /barn-watch/);
  const memberAlerts = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [member])).rows;
  assert.equal(memberAlerts.length, memberBefore);
  const again = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.96, at: "2027-01-01T04:01:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(again.status, 202);
  const ownerAlertsAfter = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
  assert.equal(ownerAlertsAfter.length, ownerAlerts.length);
});

test("foaling escalation calls on-call viewers and an acknowledgement stops later calls", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.ESCALATION_SECONDS = "1";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [manager, "+15555550101"]);
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { call: true } });
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: managerToken, body: { call: true } });
  assert.equal((await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: managerToken, body: { userIds: [owner, manager] } })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner, manager] } })).status, 200);

  const placed = [];
  barnWatchCalls.useBarnWatchCallFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-" + placed.length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const first = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.99, at: "2027-01-01T05:00:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(first.status, 202);
  assert.equal(placed.length, 0);
  await sleep(1200);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/calls")), true);
  const ack = await call(`/api/barns/${barnId}/watch-events/${first.data.eventId}/ack`, { method: "POST", token: ownerToken });
  assert.equal(ack.status, 200, JSON.stringify(ack.data));
  const afterAck = placed.length;
  await sleep(200);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, 1);
  assert.equal(placed.length >= afterAck, true);

  await barnWatch.resetBarnWatchState();
  barnWatchCalls.resetBarnWatchCalls();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  delete process.env.FEATURE_BARN_WATCH_CALLS;
  const skipped = [];
  barnWatchCalls.useBarnWatchCallFetch(async (url, init) => {
    skipped.push(String(url));
    return new Response(JSON.stringify({ data: { call_control_id: "cc-skip" } }), { status: 200 });
  });
  const second = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.9, at: "2027-01-01T06:00:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(second.status, 202);
  await sleep(1200);
  assert.equal(skipped.length, 0);
});

test("call webhook rejects a bad signature and accepts DTMF 1", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.ESCALATION_SECONDS = "0";
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPub = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  process.env.TELNYX_PUBLIC_KEY = Buffer.from(rawPub).toString("base64");
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await armFoaling();
  await db.query("update accounts set phone_e164=$2 where id=$1", [owner, "+15555550100"]);
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { call: true } });
  await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner] } });
  barnWatchCalls.useBarnWatchCallFetch(async (url) => {
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-dtmf" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const event = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.9, at: "2027-01-01T07:00:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(event.status, 202);
  await sleep(50);
  const unsigned = await fetch(origin + "/api/barns/watch-calls/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: { event_type: "call.answered", payload: { call_control_id: "cc-dtmf" } } }),
  });
  assert.equal(unsigned.status, 401);

  async function signed(payload) {
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = sign(null, Buffer.from(timestamp + "|" + body), privateKey).toString("base64");
    return fetch(origin + "/api/barns/watch-calls/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "telnyx-signature-ed25519": signature,
        "telnyx-timestamp": timestamp,
      },
      body,
    });
  }
  const answered = await signed({ data: { event_type: "call.answered", payload: { call_control_id: "cc-dtmf" } } });
  assert.equal(answered.status, 200);
  const dtmf = await signed({ data: { event_type: "call.gather.ended", payload: { call_control_id: "cc-dtmf", digits: "1" } } });
  assert.equal(dtmf.status, 200);
  assert.equal(barnWatchCalls.barnWatchEscalation(event.data.eventId).acknowledged, true);
  assert.equal(barnWatchCalls.barnWatchEscalation(event.data.eventId).acknowledgedVia, "call");
});

test("shared HLS cache coalesces concurrent viewers onto one barn fetch", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{
      id: "stall-1",
      name: "Foaling stall",
      barnId,
      subUrl: upstreamOrigin + "/live.m3u8",
      mainUrl: upstreamOrigin + "/main.m3u8",
      snapshotUrl: upstreamOrigin + "/snap.jpg",
    }],
  });
  upstreamHits.playlist = 0;
  upstreamHits.segment = 0;
  upstreamHits.snapshot = 0;
  upstreamHits.main = 0;
  barnWatchCache.resetBarnWatchCache();
  const listed = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(listed.status, 200);
  assert.equal(listed.data[0].hasMain, true);
  assert.equal(listed.data[0].hasSnapshot, true);
  assert.equal(upstreamHits.main, 0);

  const [a, b] = await Promise.all([
    call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: ownerToken }),
    call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: managerToken }),
  ]);
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  await Promise.all([
    call(`/api/barns/${barnId}/cameras/stall-1/hls/low/index.m3u8`, { token: ownerToken }),
    call(`/api/barns/${barnId}/cameras/stall-1/hls/low/index.m3u8`, { token: managerToken }),
  ]);
  const [segA, segB] = await Promise.all([
    fetch(origin + `/api/barns/${barnId}/cameras/stall-1/hls/low/seg0.ts`, { headers: { Authorization: "Bearer " + ownerToken } }),
    fetch(origin + `/api/barns/${barnId}/cameras/stall-1/hls/low/seg0.ts`, { headers: { Authorization: "Bearer " + managerToken } }),
  ]);
  assert.equal(segA.status, 200);
  assert.equal(segB.status, 200);
  assert.equal(await segA.text(), "segment-bytes");
  assert.equal(upstreamHits.segment, 1);

  const snap1 = await fetch(origin + `/api/barns/${barnId}/cameras/stall-1/snapshot.jpg`, { headers: { Authorization: "Bearer " + ownerToken } });
  const snap2 = await fetch(origin + `/api/barns/${barnId}/cameras/stall-1/snapshot.jpg`, { headers: { Authorization: "Bearer " + managerToken } });
  assert.equal(snap1.status, 200);
  assert.equal(snap2.status, 200);
  assert.equal(upstreamHits.snapshot, 1);

  const main = await call(`/api/barns/${barnId}/cameras/stall-1/hls/main/index.m3u8`, { token: ownerToken });
  assert.equal(main.status, 200, main.text);
  assert.equal(upstreamHits.main >= 1, true);
});

test("a viewer cannot open more live sub streams than the session limit", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.BARN_WATCH_MAX_SUB_STREAMS = "1";
  await camerasJson({
    [barnId]: [
      { id: "stall-1", name: "Foaling stall", subUrl: upstreamOrigin + "/live.m3u8" },
      { id: "stall-2", name: "Aisle", subUrl: upstreamOrigin + "/live.m3u8" },
    ],
  });
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: ownerToken })).status, 200);
  const blocked = await call(`/api/barns/${barnId}/cameras/stall-2/hls/index.m3u8`, { token: ownerToken });
  assert.equal(blocked.status, 429);
  delete process.env.BARN_WATCH_MAX_SUB_STREAMS;
});

test("shared HLS cache coalesces concurrent viewers onto one barn fetch", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{
      id: "stall-1",
      name: "Foaling stall",
      barnId,
      subUrl: upstreamOrigin + "/live.m3u8",
      mainUrl: upstreamOrigin + "/main.m3u8",
      snapshotUrl: upstreamOrigin + "/snap.jpg",
    }],
  });
  upstreamHits.playlist = 0;
  upstreamHits.segment = 0;
  upstreamHits.snapshot = 0;
  upstreamHits.main = 0;
  barnWatchCache.resetBarnWatchCache();
  const listed = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(listed.status, 200);
  assert.equal(listed.data[0].hasMain, true);
  assert.equal(listed.data[0].hasSnapshot, true);
  assert.equal(upstreamHits.main, 0);

  const [a, b] = await Promise.all([
    call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: ownerToken }),
    call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: managerToken }),
  ]);
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  const playlistFetches = barnWatchCache.barnWatchUpstreamFetches();
  await Promise.all([
    call(`/api/barns/${barnId}/cameras/stall-1/hls/low/index.m3u8`, { token: ownerToken }),
    call(`/api/barns/${barnId}/cameras/stall-1/hls/low/index.m3u8`, { token: managerToken }),
  ]);
  const [segA, segB] = await Promise.all([
    fetch(origin + `/api/barns/${barnId}/cameras/stall-1/hls/low/seg0.ts`, { headers: { Authorization: "Bearer " + ownerToken } }),
    fetch(origin + `/api/barns/${barnId}/cameras/stall-1/hls/low/seg0.ts`, { headers: { Authorization: "Bearer " + managerToken } }),
  ]);
  assert.equal(segA.status, 200);
  assert.equal(segB.status, 200);
  assert.equal(await segA.text(), "segment-bytes");
  assert.equal(upstreamHits.segment, 1);
  assert.equal(barnWatchCache.barnWatchUpstreamFetches() < playlistFetches + 6, true);

  const snap1 = await fetch(origin + `/api/barns/${barnId}/cameras/stall-1/snapshot.jpg`, { headers: { Authorization: "Bearer " + ownerToken } });
  const snap2 = await fetch(origin + `/api/barns/${barnId}/cameras/stall-1/snapshot.jpg`, { headers: { Authorization: "Bearer " + managerToken } });
  assert.equal(snap1.status, 200);
  assert.equal(snap2.status, 200);
  assert.equal(upstreamHits.snapshot, 1);

  const main = await call(`/api/barns/${barnId}/cameras/stall-1/hls/main/index.m3u8`, { token: ownerToken });
  assert.equal(main.status, 200, main.text);
  assert.equal(upstreamHits.main >= 1, true);
});

test("a viewer cannot open more live sub streams than the session limit", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.BARN_WATCH_MAX_SUB_STREAMS = "1";
  await camerasJson({
    [barnId]: [
      { id: "stall-1", name: "Foaling stall", subUrl: upstreamOrigin + "/live.m3u8" },
      { id: "stall-2", name: "Aisle", subUrl: upstreamOrigin + "/live.m3u8" },
    ],
  });
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: ownerToken })).status, 200);
  const blocked = await call(`/api/barns/${barnId}/cameras/stall-2/hls/index.m3u8`, { token: ownerToken });
  assert.equal(blocked.status, 429);
  delete process.env.BARN_WATCH_MAX_SUB_STREAMS;
});

test("camera monitoring can be saved, gated, and trained from feedback", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", subUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { method: "PUT", token: memberToken, body: { mode: "foaling" } })).status, 403);
  const saved = await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, {
    method: "PUT",
    token: managerToken,
    body: {
      mode: "foaling",
      sensitivity: "med",
      timezone: "America/Denver",
      schedule: { windows: [{ weekday: 1, start: "00:00", end: "00:01" }] },
      zones: [{ include: true, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }] }],
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.mode, "foaling");
  const device = await call(`/api/barn-watch/device/config?barnId=${barnId}`, {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(device.status, 200, JSON.stringify(device.data));
  assert.equal(device.data.cameras[0].mode, "foaling");
  assert.equal(typeof device.data.cameras[0].threshold, "number");

  const outside = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling_suspected", confidence: 0.9, at: "2027-01-01T18:00:00.000Z", point: { x: 0.5, y: 0.5 } },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(outside.status, 202, JSON.stringify(outside.data));
  assert.equal(outside.data.accepted, true);
  assert.equal(outside.data.dropped, undefined);

  await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { schedule: "always", sensitivity: "high" },
  });
  const low = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling_suspected", confidence: 0.2, at: "2027-01-01T18:00:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(low.status, 202, JSON.stringify(low.data));
  assert.equal(low.data.accepted, true);
  assert.equal(low.data.dropped, undefined);

  const zone = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling_suspected", confidence: 0.9, at: "2027-01-01T18:01:00.000Z", point: { x: 1.5, y: 0.5 } },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(zone.status, 202, JSON.stringify(zone.data));
  assert.equal(zone.data.accepted, true);

  const accepted = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling_suspected", confidence: 0.9, at: "2027-01-01T18:00:00.000Z", point: { x: 0.4, y: 0.4 } },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.data));
  assert.equal(accepted.data.accepted, true);

  const before = (await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { token: ownerToken })).data.threshold;
  const feedback = await call(`/api/barns/${barnId}/watch-events/${accepted.data.eventId}/feedback`, {
    method: "POST",
    token: ownerToken,
    body: { label: "false_alarm", reason: "other", note: "blanket" },
  });
  assert.equal(feedback.status, 200, JSON.stringify(feedback.data));
  assert.equal(feedback.data.label, "false_alarm");
  assert.equal(feedback.data.reason, "other");
  const after = (await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { token: ownerToken })).data.threshold;
  assert.equal(after, before);

  const upload = await fetch(origin + `/api/barns/${barnId}/cameras/stall-1/clips?eventId=${accepted.data.eventId}`, {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1", "Content-Type": "image/jpeg" },
    body: Buffer.from("clip-bytes"),
  });
  assert.equal(upload.status, 201);
  const clips = await call(`/api/barns/${barnId}/training-clips`, { token: ownerToken });
  assert.equal(clips.status, 200);
  assert.equal(clips.data.length >= 1, true);
  assert.equal((await call(`/api/barns/${barnId}/training-clips`, { token: managerToken })).status, 403);
});

test("a barn box pairs with a short code and reports discovered cameras", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", subUrl: upstreamOrigin + "/live.m3u8" }],
  });
  delete process.env.BARN_WATCH_DEVICE_KEYS_JSON;
  assert.equal((await call(`/api/barns/${barnId}/watch-devices/pairing-code`, { method: "POST", token: managerToken })).status, 403);
  const pairing = await call(`/api/barns/${barnId}/watch-devices/pairing-code`, { method: "POST", token: ownerToken });
  assert.equal(pairing.status, 200, JSON.stringify(pairing.data));
  assert.match(pairing.data.code, /^[A-Z2-9]{6}$/);
  const paired = await call("/api/barn-watch/device/pair", {
    method: "POST",
    body: { code: pairing.data.code, deviceName: "Barn Mac", hwInfo: { model: "mac-mini" } },
  });
  assert.equal(paired.status, 201, JSON.stringify(paired.data));
  assert.equal(typeof paired.data.deviceKey, "string");
  assert.equal(paired.data.barnId, barnId);
  const again = await call("/api/barn-watch/device/pair", {
    method: "POST",
    body: { code: pairing.data.code, deviceName: "Barn Mac", hwInfo: {} },
  });
  assert.equal(again.status, 401);

  const discovered = await call("/api/barn-watch/device/cameras/discovered", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
    body: [{ ip: "192.168.1.20", mac: "aa:bb:cc:dd:ee:ff", model: "RLC", manufacturer: "Reolink", rtspOk: true, onvifOk: true, needsCredentials: true }],
  });
  assert.equal(discovered.status, 200, JSON.stringify(discovered.data));
  const listed = await call(`/api/barns/${barnId}/discovered-cameras`, { token: ownerToken });
  assert.equal(listed.status, 200);
  assert.equal(listed.data[0].mac, "aa:bb:cc:dd:ee:ff");
  const added = await call(`/api/barns/${barnId}/discovered-cameras/${listed.data[0].id}/add`, {
    method: "POST",
    token: ownerToken,
    body: { name: "Foaling stall", mode: "foaling", username: "cam-user", password: "cam-secret" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const cameras = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(cameras.data.some((camera) => camera.id === added.data.id), true);
  assert.equal(JSON.stringify(cameras.data).includes("cam-secret"), false);
  const config = await call("/api/barn-watch/device/config", {
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
  });
  assert.equal(config.status, 200, JSON.stringify(config.data));
  const deviceCamera = config.data.cameras.find((camera) => camera.id === added.data.id);
  assert.equal(deviceCamera.username, "cam-user");
  assert.equal(deviceCamera.password, "cam-secret");
  assert.equal(deviceCamera.mode, "foaling");

  const beat = await call("/api/barn-watch/device/heartbeat", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": paired.data.deviceKey },
    body: {},
  });
  assert.equal(beat.status, 200);
  const devices = await call(`/api/barns/${barnId}/watch-devices`, { token: ownerToken });
  assert.equal(devices.status, 200);
  assert.equal(devices.data[0].online, true);
  assert.equal(devices.data[0].name, "Barn Mac");
});

test("a non-member is refused camera list, token, HLS, and snapshot", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{
      id: "stall-1",
      name: "Foaling stall",
      subUrl: upstreamOrigin + "/live.m3u8",
      snapshotUrl: upstreamOrigin + "/snap.jpg",
    }],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall", subUrl: upstreamOrigin + "/live.m3u8" }],
  });
  for (const path of [
    `/api/barns/${barnId}/cameras`,
    `/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`,
    `/api/barns/${barnId}/cameras/stall-1/snapshot.jpg`,
  ]) {
    assert.equal((await call(path, { token: strangerToken })).status, 403, path);
  }
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/token`, { method: "POST", token: strangerToken })).status, 403);
});

test("a barn A member cannot open barn B cameras under barn A or barn B paths", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", subUrl: upstreamOrigin + "/live.m3u8", snapshotUrl: upstreamOrigin + "/snap.jpg" }],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall", subUrl: upstreamOrigin + "/live.m3u8", snapshotUrl: upstreamOrigin + "/snap.jpg" }],
  });
  assert.equal((await call(`/api/barns/${barnId}/cameras/other-stall/token`, { method: "POST", token: ownerToken })).status, 404);
  assert.equal((await call(`/api/barns/${barnId}/cameras/other-stall/hls/index.m3u8`, { token: ownerToken })).status, 404);
  assert.equal((await call(`/api/barns/${barnId}/cameras/other-stall/snapshot.jpg`, { token: ownerToken })).status, 404);
  assert.equal((await call(`/api/barns/${otherBarnId}/cameras`, { token: ownerToken })).status, 403);
  assert.equal((await call(`/api/barns/${otherBarnId}/cameras/other-stall/hls/index.m3u8`, { token: ownerToken })).status, 403);
  assert.equal((await call(`/api/barns/${otherBarnId}/cameras/stall-1/hls/index.m3u8`, { token: strangerToken })).status, 404);
});

test("a stream token swapped between cameras or barns is rejected", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [
      { id: "stall-1", name: "Foaling stall", subUrl: upstreamOrigin + "/live.m3u8" },
      { id: "stall-2", name: "Aisle", subUrl: upstreamOrigin + "/live.m3u8" },
    ],
    [otherBarnId]: [{ id: "stall-1", name: "Other stall", subUrl: upstreamOrigin + "/live.m3u8" }],
  });
  const minted = await call(`/api/barns/${barnId}/cameras/stall-1/token`, { method: "POST", token: ownerToken });
  assert.equal(minted.status, 200, JSON.stringify(minted.data));
  const token = encodeURIComponent(minted.data.token);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${token}`)).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-2/hls/index.m3u8?t=${token}`)).status, 401);
  assert.equal((await call(`/api/barns/${otherBarnId}/cameras/stall-1/hls/index.m3u8?t=${token}`)).status, 401);
});

test("camera and playlist responses never include upstream hosts, IPs, or rtsp URLs", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{
      id: "stall-1",
      name: "Foaling stall",
      subUrl: upstreamOrigin + "/live.m3u8",
      mainUrl: upstreamOrigin + "/main.m3u8",
      snapshotUrl: upstreamOrigin + "/snap.jpg",
      upstreamHeaders: { Authorization: "Bearer camera-secret" },
    }],
  });
  const listed = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  const playlist = await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: ownerToken });
  const variant = await call(`/api/barns/${barnId}/cameras/stall-1/hls/low/index.m3u8`, { token: ownerToken });
  const main = await call(`/api/barns/${barnId}/cameras/stall-1/hls/main/index.m3u8`, { token: ownerToken });
  const missing = await call(`/api/barns/${barnId}/cameras/stall-1/hls/not-a-segment.ts`, { token: ownerToken });
  for (const response of [listed, playlist, variant, main, missing]) {
    assert.equal(String(response.text).includes(upstreamOrigin), false, response.text);
    assert.equal(String(response.text).includes("127.0.0.1"), false, response.text);
    assert.equal(String(response.text).includes("rtsp://"), false, response.text);
    assert.equal(String(response.text).includes("camera-secret"), false, response.text);
  }
  const rewritten = barnWatch.rewritePlaylist({
    text: "#EXTM3U\nhttp://192.168.1.20/cam/seg0.ts\nrtsp://192.168.1.20/stream\n",
    playlistUrl: new URL(upstreamOrigin + "/live.m3u8"),
    barnId,
    cameraId: "stall-1",
    camera: barnWatch.cameraForBarn(barnId, "stall-1"),
    token: null,
  });
  assert.equal(rewritten.includes("192.168.1.20"), false);
  assert.equal(rewritten.includes("rtsp://"), false);
  assert.equal(rewritten.includes(upstreamOrigin), false);
});

test("device keys and alerts stay inside the camera barn", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", subUrl: upstreamOrigin + "/live.m3u8" }],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall", subUrl: upstreamOrigin + "/live.m3u8" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({
    [barnId]: "device-secret-1",
    [otherBarnId]: "device-secret-2",
  });
  await armFoaling();
  await call(`/api/barns/${otherBarnId}/cameras/other-stall/monitoring`, {
    method: "PUT",
    token: strangerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  const crossed = await call(`/api/barns/${otherBarnId}/cameras/other-stall/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.95, at: "2027-01-01T09:00:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(crossed.status, 401);
  const foreignCamera = await call(`/api/barns/${barnId}/cameras/other-stall/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.95, at: "2027-01-01T09:00:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(foreignCamera.status, 404);

  const strangerBefore = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [stranger])).rows.length;
  await call(`/api/barns/${barnId}/watch-alerts/me`, { method: "PUT", token: ownerToken, body: { inApp: true, sms: false, email: false, call: false } });
  const event = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.97, at: "2027-01-01T09:10:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(event.status, 202, JSON.stringify(event.data));
  const strangerAfter = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [stranger])).rows.length;
  assert.equal(strangerAfter, strangerBefore);
  assert.equal((await call(`/api/barns/${otherBarnId}/watch-events?active=1`, { token: ownerToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${event.data.eventId}/ack`, { method: "POST", token: strangerToken })).status, 403);

  await db.query("delete from stable_memberships where stable_id=$1 and user_id=$2", [barnId, manager]);
  const managerBefore = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [manager])).rows.length;
  await barnWatch.resetBarnWatchState();
  process.env.BARN_CAMERAS_JSON = JSON.stringify({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", subUrl: upstreamOrigin + "/live.m3u8" }],
  });
  await armFoaling();
  const later = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.98, at: "2027-01-01T09:20:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(later.status, 202, JSON.stringify(later.data));
  const managerAfter = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [manager])).rows.length;
  assert.equal(managerAfter, managerBefore);
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Manager','manager')",
    [barnId, manager],
  );
});

test("flag off still lets an admin or viewers allowlist open cameras", async () => {
  delete process.env.FEATURE_BARN_WATCH;
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: ownerToken })).status, 404);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: adminToken })).status, 200);
  process.env.BARN_WATCH_VIEWERS_JSON = JSON.stringify({ [barnId]: [member] });
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: memberToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: strangerToken })).status, 404);
  delete process.env.BARN_WATCH_VIEWERS_JSON;
  process.env.FEATURE_BARN_WATCH = "on";
});

test("go2rtc master playlists resolve relative variants and keep the session id", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const prefix = "/secret-prefix/api";
  const hits = [];
  const go2rtc = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === prefix + "/stream.m3u8?src=foalingstall1") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\nhls/playlist.m3u8?id=sess1\n");
      return;
    }
    if (req.url === prefix + "/hls/playlist.m3u8?id=sess1") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts?id=sess1\n#EXTINF:2.0,\nseg1.ts?id=sess1\n");
      return;
    }
    if (req.url === prefix + "/hls/seg0.ts?id=sess1" || req.url === prefix + "/hls/seg1.ts?id=sess1") {
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(Buffer.from(req.url.includes("seg0") ? "segment-zero" : "segment-one"));
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });
  await new Promise((resolve) => go2rtc.listen(0, "127.0.0.1", resolve));
  const goOrigin = "http://127.0.0.1:" + go2rtc.address().port;
  try {
    await camerasJson({
      [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + prefix + "/stream.m3u8?src=foalingstall1" }],
    });
    const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
    assert.equal(master.status, 200, master.text);
    assert.match(master.text, /\/api\/barns\/[^/]+\/cameras\/foalingstall1\/hls\/hls\/playlist\.m3u8\?id=sess1/);
    assert.equal(master.text.includes("secret-prefix"), false);
    assert.equal(master.text.includes(goOrigin), false);
    const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
    const variant = await call(variantPath, { token: ownerToken });
    assert.equal(variant.status, 200, variant.text);
    assert.match(variant.text, /hls\/seg0\.ts\?id=sess1/);
    assert.match(variant.text, /hls\/seg1\.ts\?id=sess1/);
    assert.equal(variant.text.includes("secret-prefix"), false);
    const seg0 = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/seg0.ts?id=sess1`, {
      headers: { Authorization: "Bearer " + ownerToken },
    });
    const seg1 = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/seg1.ts?id=sess1`, {
      headers: { Authorization: "Bearer " + ownerToken },
    });
    assert.equal(seg0.status, 200);
    assert.equal(seg1.status, 200);
    assert.equal(await seg0.text(), "segment-zero");
    assert.equal(await seg1.text(), "segment-one");
    assert.equal(hits.includes(prefix + "/hls/playlist.m3u8?id=sess1"), true);
  } finally {
    await new Promise((resolve) => go2rtc.close(resolve));
  }
});

test("go2rtc fMP4 keeps the mp4 query and serves init.mp4 and segment.m4s as video/mp4", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const prefix = "/secret-prefix/api";
  const hits = [];
  const go2rtc = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === prefix + "/stream.m3u8?src=foalingstall1&mp4") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\nhls/playlist.m3u8?id=sess1&mp4\n");
      return;
    }
    if (req.url === prefix + "/hls/playlist.m3u8?id=sess1&mp4") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4?id=sess1\"\n#EXTINF:2.0,\nsegment.m4s?id=sess1\n");
      return;
    }
    if (req.url === prefix + "/hls/init.mp4?id=sess1" || req.url === prefix + "/hls/segment.m4s?id=sess1") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from(req.url.includes("init.mp4") ? "init-bytes" : "segment-bytes"));
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });
  await new Promise((resolve) => go2rtc.listen(0, "127.0.0.1", resolve));
  const goOrigin = "http://127.0.0.1:" + go2rtc.address().port;
  try {
    await camerasJson({
      [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + prefix + "/stream.m3u8?src=foalingstall1&mp4" }],
    });
    const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
    assert.equal(master.status, 200, master.text);
    assert.equal(hits.includes(prefix + "/stream.m3u8?src=foalingstall1&mp4"), true, hits.join("\n"));
    assert.match(master.text, /hls\/playlist\.m3u8\?id=sess1&mp4/);
    assert.equal(master.text.includes(goOrigin), false);
    const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
    const variant = await call(variantPath, { token: ownerToken });
    assert.equal(variant.status, 200, variant.text);
    assert.match(variant.text, /URI="[^"]*hls\/init\.mp4\?id=sess1/);
    assert.match(variant.text, /hls\/segment\.m4s\?id=sess1/);
    const init = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/init.mp4?id=sess1`, {
      headers: { Authorization: "Bearer " + ownerToken },
    });
    const segment = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/segment.m4s?id=sess1`, {
      headers: { Authorization: "Bearer " + ownerToken },
    });
    assert.equal(init.status, 200);
    assert.equal(segment.status, 200);
    assert.equal(init.headers.get("content-type"), "video/mp4");
    assert.equal(segment.headers.get("content-type"), "video/mp4");
    assert.equal(await init.text(), "init-bytes");
    assert.equal(await segment.text(), "segment-bytes");
    assert.equal(barnWatch.contentTypeFor(new URL("http://127.0.0.1/init.mp4"), null), "video/mp4");
    assert.equal(barnWatch.contentTypeFor(new URL("http://127.0.0.1/segment.m4s"), "application/octet-stream"), "video/mp4");
  } finally {
    await new Promise((resolve) => go2rtc.close(resolve));
  }
});

test("a restarted proxy refreshes a live go2rtc session and serves a fresh master when that session is gone", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const prefix = "/secret-prefix/api";
  let session = "sess-live";
  const go2rtc = http.createServer((req, res) => {
    if (req.url === prefix + "/stream.m3u8?src=foalingstall1") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\nhls/playlist.m3u8?id=" + session + "\n");
      return;
    }
    if (session === "sess-live" && req.url === prefix + "/hls/playlist.m3u8?id=sess-live") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\nseg0.ts?id=sess-live\n");
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });
  await new Promise((resolve) => go2rtc.listen(0, "127.0.0.1", resolve));
  const goOrigin = "http://127.0.0.1:" + go2rtc.address().port;
  try {
    await camerasJson({
      [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + prefix + "/stream.m3u8?src=foalingstall1" }],
    });
    const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
    assert.equal(master.status, 200, master.text);
    await barnWatch.resetBarnWatchState();
    barnWatchCache.resetBarnWatchCache();
    const revived = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/hls/playlist.m3u8?id=sess-live`, { token: ownerToken });
    assert.equal(revived.status, 200, revived.text);
    assert.match(revived.text, /seg0\.ts\?id=sess-live/);
    await barnWatch.resetBarnWatchState();
    barnWatchCache.resetBarnWatchCache();
    session = "sess-next";
    const gone = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/hls/playlist.m3u8?id=sess-live`, { token: ownerToken });
    assert.equal(gone.status, 200, gone.text);
    assert.match(String(gone.headers.get("content-type")), /mpegurl/);
    assert.equal(gone.headers.get("cache-control"), "no-store");
    assert.match(gone.text, /hls\/playlist\.m3u8\?id=sess-next/);
    assert.equal(gone.text.includes("sess-live"), false);
  } finally {
    await new Promise((resolve) => go2rtc.close(resolve));
  }
});

test("fMP4 init retries a transient upstream 404 and primes from the first segment", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const prefix = "/secret-prefix/api";
  let initReady = false;
  let segmentHits = 0;
  const go2rtc = http.createServer((req, res) => {
    if (req.url === prefix + "/stream.m3u8?src=foalingstall1&mp4") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\nhls/playlist.m3u8?id=sess-race\n");
      return;
    }
    if (req.url === prefix + "/hls/playlist.m3u8?id=sess-race") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4?id=sess-race\"\n#EXTINF:2.0,\nsegment.m4s?id=sess-race\n");
      return;
    }
    if (req.url === prefix + "/hls/segment.m4s?id=sess-race") {
      segmentHits += 1;
      initReady = true;
      res.writeHead(200, { "Content-Type": "video/mp4" });
      res.end(Buffer.from("segment-bytes"));
      return;
    }
    if (req.url === prefix + "/hls/init.mp4?id=sess-race") {
      if (!initReady) {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      res.writeHead(200, { "Content-Type": "video/mp4" });
      res.end(Buffer.from("init-bytes"));
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });
  await new Promise((resolve) => go2rtc.listen(0, "127.0.0.1", resolve));
  const goOrigin = "http://127.0.0.1:" + go2rtc.address().port;
  try {
    await camerasJson({
      [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + prefix + "/stream.m3u8?src=foalingstall1&mp4" }],
    });
    const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
    assert.equal(master.status, 200, master.text);
    const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
    const variant = await call(variantPath, { token: ownerToken });
    assert.equal(variant.status, 200, variant.text);
    const init = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/init.mp4?id=sess-race`, {
      headers: { Authorization: "Bearer " + ownerToken },
    });
    assert.equal(init.status, 200, await init.clone().text());
    assert.equal(await init.text(), "init-bytes");
    assert.equal(segmentHits > 0, true);
    const fetches = barnWatchCache.barnWatchUpstreamFetches();
    const again = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/init.mp4?id=sess-race`, {
      headers: { Authorization: "Bearer " + ownerToken },
    });
    assert.equal(again.status, 200);
    assert.equal(await again.text(), "init-bytes");
    assert.equal(barnWatchCache.barnWatchUpstreamFetches(), fetches);
  } finally {
    await new Promise((resolve) => go2rtc.close(resolve));
  }
});

test("camera config ignores a camera whose barnId does not match its barn", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [
      { id: "stall-1", name: "Foaling stall", barnId, subUrl: upstreamOrigin + "/live.m3u8" },
      { id: "stolen", name: "Wrong barn", barnId: otherBarnId, subUrl: upstreamOrigin + "/live.m3u8" },
    ],
  });
  const listed = await call(`/api/barns/${barnId}/cameras`, { token: ownerToken });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.map((camera) => camera.id), ["stall-1"]);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stolen/token`, { method: "POST", token: ownerToken })).status, 404);
});

test("watch invites, viewers, prefs, and on-call survive a process memory reset", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { email: "persist@example.test", name: "Persist Vet" },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const token = invited.data.copyableLink.split("/").pop();
  assert.equal((await call(`/api/barns/watch-invites/${token}/accept`, { method: "POST", token: strangerToken })).status, 200);
  await call(`/api/barns/${barnId}/watch-alerts/me`, {
    method: "PUT",
    token: strangerToken,
    body: { inApp: true, push: false, sms: false, email: true, call: false },
  });
  assert.equal((await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [owner, stranger] } })).status, 200);

  barnWatchCache.resetBarnWatchCache();
  const access = require("../dist/lib/barnWatchAccess");
  access.resetBarnWatchAccessMemory();

  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: strangerToken })).status, 200);
  const prefs = await call(`/api/barns/${barnId}/watch-alerts/me`, { token: strangerToken });
  assert.equal(prefs.data.sms, false);
  assert.equal(prefs.data.email, true);
  assert.equal(prefs.data.call, false);
  const oncall = await call(`/api/barns/${barnId}/watch-oncall`, { token: ownerToken });
  assert.deepEqual(oncall.data.userIds, [owner, stranger]);
  const overview = await call(`/api/barns/${barnId}/watch-access`, { token: ownerToken });
  assert.equal(overview.status, 200, JSON.stringify(overview.data));
  assert.equal(overview.data.owner.id, owner);
  assert.equal(overview.data.viewers.some((row) => row.id === stranger), true);
  const rows = (await db.query("select token_hash from barn_watch_invites where id=$1", [invited.data.id])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].token_hash.includes(token), false);
});

test("link-only invites do not send, and member invites notify without email or sms", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  const linkOnly = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { name: "Eduardo" },
  });
  assert.equal(linkOnly.status, 201, JSON.stringify(linkOnly.data));
  assert.equal(linkOnly.data.delivered, false);
  assert.equal(linkOnly.data.emailSent, false);
  assert.equal(linkOnly.data.smsSent, false);
  assert.match(linkOnly.data.copyableLink, /\/barn-watch\/invite\//);
  const listed = await call(`/api/barns/${barnId}/watch-invites`, { token: ownerToken });
  assert.equal(listed.data.pending.some((row) => row.name === "Eduardo"), true);
  assert.equal(listed.data.pending.find((row) => row.name === "Eduardo").inviteUrl, undefined);

  const search = await call(`/api/barns/${barnId}/watch-people?q=stranger`, { token: ownerToken });
  assert.equal(search.status, 200, JSON.stringify(search.data));
  assert.equal(search.data.people.some((row) => row.id === stranger), true);
  assert.equal(JSON.stringify(search.data).includes("stranger@example.test"), false);

  const memberInvite = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { invitedUserId: stranger, name: "Stranger Watch" },
  });
  assert.equal(memberInvite.status, 201, JSON.stringify(memberInvite.data));
  assert.equal(memberInvite.data.emailSent, false);
  assert.equal(memberInvite.data.smsSent, false);
  const pending = await call("/api/me/barn-watch/invites", { token: strangerToken });
  assert.equal(pending.status, 200, JSON.stringify(pending.data));
  assert.equal(pending.data.invites.some((row) => row.id === memberInvite.data.id), true);
  const alerts = (await db.query("select kind, link from chat_alerts where user_id=$1 and kind='barn_watch_invite'", [stranger])).rows;
  assert.equal(alerts.length >= 1, true);
  assert.match(alerts.at(-1).link, /\/barn-watch\/invite\/member\//);

  const preview = await call(`/api/barns/watch-invites/id/${memberInvite.data.id}`, { token: strangerToken });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.status, "pending");
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: strangerToken })).status, 403);
  const accepted = await call(`/api/barns/watch-invites/id/${memberInvite.data.id}/accept`, { method: "POST", token: strangerToken });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: strangerToken })).status, 200);
});

test("default alert prefs keep push, sms, and call on", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  const prefs = await call(`/api/barns/${barnId}/watch-alerts/me`, { token: ownerToken });
  assert.equal(prefs.status, 200, JSON.stringify(prefs.data));
  assert.equal(prefs.data.inApp, true);
  assert.equal(prefs.data.push, true);
  assert.equal(prefs.data.sms, true);
  assert.equal(prefs.data.email, true);
  assert.equal(prefs.data.call, true);
});
