const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";
process.env.FEATURE_BARN_WATCH = "on";
process.env.FEATURE_BARN_WATCH_TV = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { resetAuthLimits } = require("../dist/middleware/authLimits");
const { supabase } = require("../dist/lib/supabase");
const barnWatch = require("../dist/lib/barnWatch");
const barnWatchMonitor = require("../dist/lib/barnWatchMonitor");
const barnWatchCache = require("../dist/lib/barnWatchCache");
const barnWatchTv = require("../dist/lib/barnWatchTv");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const stranger = "d4444444-4444-4444-8444-444444444444";

let database, db, server, origin, barnId, otherBarnId;
let ownerToken, managerToken, strangerToken;
let upstream, upstreamOrigin;

function cookieFrom(headers) {
  const raw = headers.getSetCookie ? headers.getSetCookie() : [headers.get("set-cookie")].filter(Boolean);
  const line = raw.find((item) => String(item).startsWith("stayblz_tv="));
  if (!line) return "";
  return String(line).split(";")[0];
}

async function call(path, { method = "GET", token, cookie, body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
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

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await barnWatch.resetBarnWatchState();
  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchCache.resetBarnWatchCache();
  barnWatchTv.resetBarnWatchTvCache();
}

async function pairAndClaim(name = "House TV") {
  const started = await call("/api/tv/barn-watch/pairing", { method: "POST" });
  assert.equal(started.status, 201, JSON.stringify(started.data));
  const pending = await call("/api/tv/barn-watch/pairing/claim", {
    method: "POST",
    body: { pairingId: started.data.pairingId, claimSecret: started.data.claimSecret },
  });
  assert.equal(pending.status, 202, JSON.stringify(pending.data));
  const approved = await call(`/api/barns/${barnId}/watch-tv/pairings/approve`, {
    method: "POST",
    token: ownerToken,
    body: { code: started.data.displayCode, name },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const claimed = await call("/api/tv/barn-watch/pairing/claim", {
    method: "POST",
    body: { pairingId: started.data.pairingId, claimSecret: started.data.claimSecret },
  });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.data));
  const cookie = cookieFrom(claimed.headers);
  assert.match(cookie, /^stayblz_tv=sbtv_/);
  return { started, claimed, cookie };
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
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  otherBarnId = (await db.query("insert into member_stables(name, owner_id) values ('Other Barn', $1) returning id", [stranger])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($4,$5,'Stranger','owner')",
    [barnId, owner, manager, otherBarnId, stranger],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager@example.test", displayName: "Manager", role: "member", email: "manager@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger@example.test", displayName: "Stranger", role: "member", email: "stranger@example.test" });

  upstream = http.createServer((req, res) => {
    if (req.url === "/live.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n");
      return;
    }
    if (req.url === "/seg0.ts") {
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(Buffer.from("segment-bytes"));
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

beforeEach(async () => {
  resetAuthLimits();
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Stall 1", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" },
      { id: "foalingstall2", name: "Foaling Stall 2", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" },
    ],
    [otherBarnId]: [{ id: "other-cam", name: "Other stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
  await db.query("delete from barn_watch_tv_pairings");
  await db.query("delete from barn_watch_tv_sessions");
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch", sensitivity: "med" },
  });
});

after(async () => {
  auth.destroySession(ownerToken);
  auth.destroySession(managerToken);
  auth.destroySession(strangerToken);
  delete process.env.FEATURE_BARN_WATCH;
  delete process.env.FEATURE_BARN_WATCH_TV;
  delete process.env.BARN_CAMERAS_JSON;
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
  await database.close();
});

test("pairing happy path stores hashes and gives a read-only TV session", async () => {
  const started = await call("/api/tv/barn-watch/pairing", { method: "POST" });
  assert.equal(started.status, 201, JSON.stringify(started.data));
  assert.equal(started.data.code.length, 6);
  assert.match(started.data.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  assert.equal(started.data.interval, 3);
  const stored = await db.query("select code_hash, claim_secret_hash from barn_watch_tv_pairings where id=$1", [started.data.pairingId]);
  assert.equal(stored.rows[0].code_hash === started.data.code, false);
  assert.equal(stored.rows[0].claim_secret_hash === started.data.claimSecret, false);
  assert.equal(JSON.stringify(started.data).includes(stored.rows[0].code_hash), false);

  const managerApprove = await call(`/api/barns/${barnId}/watch-tv/pairings/approve`, {
    method: "POST",
    token: managerToken,
    body: { code: started.data.code, name: "Nope" },
  });
  assert.equal(managerApprove.status, 403);

  const approved = await call(`/api/barns/${barnId}/watch-tv/pairings/approve`, {
    method: "POST",
    token: ownerToken,
    body: { code: started.data.code, name: "House TV" },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));

  const claimed = await call("/api/tv/barn-watch/pairing/claim", {
    method: "POST",
    body: { pairingId: started.data.pairingId, claimSecret: started.data.claimSecret },
  });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.data));
  assert.equal(claimed.data.barnId, barnId);
  const cookie = cookieFrom(claimed.headers);
  const sessions = await db.query("select token_hash from barn_watch_tv_sessions");
  assert.equal(sessions.rows.length, 1);
  assert.equal(cookie.includes(sessions.rows[0].token_hash), false);

  const listed = await call(`/api/barns/${barnId}/watch-tv/sessions`, { token: ownerToken });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.sessions.length, 1);
  assert.equal(listed.data.sessions[0].name, "House TV");
  assert.equal("tokenHash" in listed.data.sessions[0], false);

  const snapshot = await call("/api/tv/barn-watch/snapshot", { cookie });
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  assert.equal(snapshot.data.barn.name, "Watch Barn");
  assert.equal(snapshot.data.display.name, "House TV");
});

test("expired and wrong pairing codes are rejected", async () => {
  const started = await call("/api/tv/barn-watch/pairing", { method: "POST" });
  await db.query("update barn_watch_tv_pairings set expires_at = now() - interval '1 minute' where id=$1", [started.data.pairingId]);
  const expiredApprove = await call(`/api/barns/${barnId}/watch-tv/pairings/approve`, {
    method: "POST",
    token: ownerToken,
    body: { code: started.data.code, name: "House TV" },
  });
  assert.equal(expiredApprove.status, 400);
  const expiredClaim = await call("/api/tv/barn-watch/pairing/claim", {
    method: "POST",
    body: { pairingId: started.data.pairingId, claimSecret: started.data.claimSecret },
  });
  assert.equal(expiredClaim.status, 410);

  const fresh = await call("/api/tv/barn-watch/pairing", { method: "POST" });
  const wrong = await call(`/api/barns/${barnId}/watch-tv/pairings/approve`, {
    method: "POST",
    token: ownerToken,
    body: { code: "ZZZZZZ", name: "House TV" },
  });
  assert.equal(wrong.status, 400);
  const badSecret = await call("/api/tv/barn-watch/pairing/claim", {
    method: "POST",
    body: { pairingId: fresh.data.pairingId, claimSecret: "not-the-secret" },
  });
  assert.equal(badSecret.status, 410);
});

test("pairing create is rate-limited per IP", async () => {
  for (let i = 0; i < 10; i++) {
    const created = await call("/api/tv/barn-watch/pairing", { method: "POST" });
    assert.equal(created.status, 201, JSON.stringify(created.data));
  }
  const blocked = await call("/api/tv/barn-watch/pairing", { method: "POST" });
  assert.equal(blocked.status, 429);
  assert.ok(blocked.headers.get("retry-after"));
});

test("a revoked TV session is rejected", async () => {
  const { cookie } = await pairAndClaim();
  const listed = await call(`/api/barns/${barnId}/watch-tv/sessions`, { token: ownerToken });
  const revoked = await call(`/api/barns/${barnId}/watch-tv/sessions/${listed.data.sessions[0].id}`, {
    method: "DELETE",
    token: ownerToken,
  });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  const snapshot = await call("/api/tv/barn-watch/snapshot", { cookie });
  assert.equal(snapshot.status, 401);
  assert.equal(snapshot.data.code, "tv_session_invalid");
});

test("a TV session cannot acknowledge alerts or change monitoring", async () => {
  const { cookie } = await pairAndClaim();
  barnWatch.storeBarnWatchEvent({
    barnId,
    cameraId: "foalingstall1",
    type: "foaling",
    confidence: 0.9,
    snapshotUrl: null,
    at: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    acknowledgedBy: null,
    acknowledgedAt: null,
    severity: "critical",
  });
  const events = barnWatch.barnWatchEventsForBarn(barnId);
  const eventId = events[events.length - 1].id;
  const ack = await call(`/api/barns/${barnId}/watch-events/${eventId}/ack`, { method: "POST", cookie });
  assert.equal([401, 403].includes(ack.status), true, JSON.stringify(ack.data));
  const mode = await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    cookie,
    body: { mode: "watch" },
  });
  assert.equal([401, 403].includes(mode.status), true, JSON.stringify(mode.data));
  const snapshot = await call("/api/tv/barn-watch/snapshot", { cookie });
  assert.equal(snapshot.data.alerts.some((alert) => alert.id === eventId), true);
});

test("TV sessions stay isolated to one barn", async () => {
  const { cookie } = await pairAndClaim();
  const otherList = await call(`/api/barns/${otherBarnId}/watch-tv/sessions`, { token: ownerToken });
  assert.equal(otherList.status, 403);
  const otherApprove = await call(`/api/barns/${otherBarnId}/watch-tv/pairings/approve`, {
    method: "POST",
    token: strangerToken,
    body: { code: "ABCDEF", name: "Other TV" },
  });
  assert.equal(otherApprove.status, 400);
  const token = await call("/api/tv/barn-watch/cameras/other-cam/token", { method: "POST", cookie });
  assert.equal(token.status, 404);
  const snapshot = await call("/api/tv/barn-watch/snapshot", { cookie });
  assert.equal(snapshot.data.cameras.some((camera) => camera.id === "other-cam"), false);
});

test("the dashboard never includes contact details", async () => {
  const { cookie } = await pairAndClaim();
  const snapshot = await call("/api/tv/barn-watch/snapshot", { cookie });
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  const blob = JSON.stringify(snapshot.data).toLowerCase();
  for (const needle of ["phone", "email", "recipient", "+1555", "owner@example", "sms", "contact"]) {
    assert.equal(blob.includes(needle), false, needle);
  }
});

test("Just-watch cameras are never reported as foaling", async () => {
  const { cookie } = await pairAndClaim();
  barnWatch.storeBarnWatchEvent({
    barnId,
    cameraId: "foalingstall1",
    type: "down_long",
    confidence: 0.95,
    snapshotUrl: null,
    at: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    acknowledgedBy: null,
    acknowledgedAt: null,
    severity: "critical",
  });
  barnWatch.storeBarnWatchEvent({
    barnId,
    cameraId: "foalingstall2",
    type: "foaling",
    confidence: 0.95,
    snapshotUrl: null,
    at: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    acknowledgedBy: null,
    acknowledgedAt: null,
    severity: "critical",
  });
  const snapshot = await call("/api/tv/barn-watch/snapshot", { cookie });
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  const stall1 = snapshot.data.cameras.find((camera) => camera.id === "foalingstall1");
  const stall2 = snapshot.data.cameras.find((camera) => camera.id === "foalingstall2");
  assert.equal(stall1.mode, "foaling");
  assert.equal(stall2.mode, "watch");
  assert.equal(stall2.name, "Foaling Stall 2");
  const foalingAlerts = snapshot.data.alerts.filter((alert) => alert.foalingGrade);
  assert.equal(foalingAlerts.length, 1);
  assert.equal(foalingAlerts[0].cameraId, "foalingstall1");
  assert.equal(snapshot.data.alerts.some((alert) => alert.cameraId === "foalingstall2" && alert.type === "foaling"), false);
});

test("TV playback tokens use the existing HLS path and stop after revoke", async () => {
  const { cookie } = await pairAndClaim();
  const minted = await call("/api/tv/barn-watch/cameras/foalingstall1/token", { method: "POST", cookie });
  assert.equal(minted.status, 200, JSON.stringify(minted.data));
  assert.match(minted.data.playbackPath, new RegExp(`/api/barns/${barnId}/cameras/foalingstall1/hls/index\\.m3u8\\?t=`));
  const playlist = await call(minted.data.playbackPath);
  assert.equal(playlist.status, 200, playlist.text);
  assert.match(String(playlist.data), /EXTM3U/);
  assert.match(String(playlist.data), /t=/);

  const listed = await call(`/api/barns/${barnId}/watch-tv/sessions`, { token: ownerToken });
  await call(`/api/barns/${barnId}/watch-tv/sessions/${listed.data.sessions[0].id}`, { method: "DELETE", token: ownerToken });
  const blocked = await call(minted.data.playbackPath);
  assert.equal(blocked.status, 401);
});
