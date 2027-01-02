const { test, before, after, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";
process.env.FEATURE_BARN_WATCH = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const barnWatch = require("../dist/lib/barnWatch");
const barnWatchCache = require("../dist/lib/barnWatchCache");
const barnWatchSession = require("../dist/lib/barnWatchSession");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";

let database, db, server, origin, barnId, barnId2;
let ownerToken, managerToken;
let go2rtc, goOrigin;
let session = "sess-a";
let mediaSequence = 7;
let playlistReadyAt = 0;
let masterHits = 0;
let playlistHits = 0;
let hangPlaylist = false;
let playlistSegments = 1;
let mintSessionIds = false;
let masterSerial = 0;
let upstreamDiscontinuity = false;
const openSessions = new Set();

function sequenceOf(text) {
  const match = String(text).match(/MEDIA-SEQUENCE:(\d+)/);
  return match ? Number(match[1]) : null;
}

function discontinuitySequenceOf(text) {
  const match = String(text).match(/EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/);
  return match ? Number(match[1]) : 0;
}

function liveIds() {
  return new Set([session, "sess-stall2", "sess-barn2"]);
}

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await barnWatch.resetBarnWatchState();
  barnWatchCache.resetBarnWatchCache();
}

async function call(path, { token } = {}) {
  const response = await fetch(origin + path, {
    headers: token ? { Authorization: "Bearer " + token } : {},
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

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner@example.test"],
    [manager, "manager@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch' where id=$1", [id, email, email.split("@")[0]]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  barnId2 = (await db.query("insert into member_stables(name, owner_id) values ('Second Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($4,$2,'Owner','owner')",
    [barnId, owner, manager, barnId2],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager@example.test", displayName: "Manager", role: "member", email: "manager@example.test" });

  go2rtc = http.createServer((req, res) => {
    const url = req.url || "";
    const masterMatch = url.match(/^\/api\/stream\.m3u8\?src=(foalingstall1|stall2|barn2cam)$/);
    if (masterMatch) {
      masterHits += 1;
      let id = masterMatch[1] === "stall2" ? "sess-stall2" : masterMatch[1] === "barn2cam" ? "sess-barn2" : session;
      if (mintSessionIds && masterMatch[1] === "foalingstall1") {
        masterSerial += 1;
        id = "mint-" + masterSerial;
        session = id;
      }
      openSessions.add(id);
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\nhls/playlist.m3u8?id=" + id + "\n");
      return;
    }
    if (url.startsWith("/api/hls/playlist.m3u8?id=")) {
      playlistHits += 1;
      if (hangPlaylist) return;
      const requested = new URL(url, "http://go2rtc.local").searchParams.get("id");
      if (Date.now() < playlistReadyAt || !liveIds().has(requested) || !openSessions.has(requested)) {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      const sequence = requested === session ? mediaSequence : 4;
      let body = "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:" + sequence + "\n";
      if (upstreamDiscontinuity) body += "#EXT-X-DISCONTINUITY\n";
      for (let i = 0; i < playlistSegments; i++) body += "#EXTINF:0.5,\nsegment.ts?id=" + requested + "\n";
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(body);
      return;
    }
    if (url.startsWith("/api/hls/segment.ts?id=")) {
      const requested = new URL(url, "http://go2rtc.local").searchParams.get("id");
      if (!liveIds().has(requested)) {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(Buffer.from("segment-" + requested));
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });
  await new Promise((resolve) => go2rtc.listen(0, "127.0.0.1", resolve));
  goOrigin = "http://127.0.0.1:" + go2rtc.address().port;

  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

afterEach(() => {
  hangPlaylist = false;
  playlistSegments = 1;
  mintSessionIds = false;
  upstreamDiscontinuity = false;
  openSessions.clear();
  barnWatchCache.resetBarnWatchCache();
});

after(async () => {
  auth.destroySession(ownerToken);
  auth.destroySession(managerToken);
  delete process.env.FEATURE_BARN_WATCH;
  delete process.env.BARN_CAMERAS_JSON;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (go2rtc) await new Promise((resolve) => go2rtc.close(resolve));
  if (database) await database.close();
});

test("a go2rtc session expiry mid-playback reopens without a client 410", async () => {
  session = "sess-a";
  mediaSequence = 7;
  playlistReadyAt = 0;
  masterHits = 0;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  assert.equal(master.status, 200, master.text);
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  const first = await call(variantPath, { token: ownerToken });
  assert.equal(first.status, 200, first.text);
  assert.match(first.text, /MEDIA-SEQUENCE:7/);

  session = "sess-b";
  mediaSequence = 1;
  openSessions.delete("sess-a");
  const continued = await call(variantPath, { token: ownerToken });
  assert.equal(continued.status, 200, continued.text);
  assert.equal(continued.text.includes("barn_watch_session_gone"), false);
  assert.notEqual(continued.status, 410);
  assert.match(continued.text, /id=sess-a/);
  assert.match(continued.text, /EXT-X-DISCONTINUITY/);
  assert.match(continued.text, /MEDIA-SEQUENCE:8/);
  const segment = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/segment.ts?id=sess-a`, {
    headers: { Authorization: "Bearer " + ownerToken },
  });
  assert.equal(segment.status, 200);
  assert.equal(await segment.text(), "segment-sess-b");
  assert.equal(openSessions.size, 1);
  assert.equal(openSessions.has("sess-b"), true);
});

test("a slow producer start is retried server-side before the client sees a failure", async () => {
  session = "sess-slow";
  mediaSequence = 3;
  playlistReadyAt = Date.now() + 700;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const started = Date.now();
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  assert.equal(master.status, 200, master.text);
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  const variant = await call(variantPath, { token: ownerToken });
  assert.equal(variant.status, 200, variant.text);
  assert.equal(variant.status === 503, false);
  assert.equal(variant.status === 410, false);
  assert.ok(Date.now() - started >= 600);
  playlistReadyAt = 0;
});

test("two viewers share one upstream go2rtc session", async () => {
  session = "sess-shared";
  mediaSequence = 4;
  playlistReadyAt = 0;
  masterHits = 0;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const [a, b] = await Promise.all([
    call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken }),
    call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: managerToken }),
  ]);
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  assert.equal(masterHits, 1);
  assert.equal(barnWatchSession.barnWatchMasterOpens(), 1);
});

test("an unchanged playlist keeps its media sequence", async () => {
  session = "sess-same";
  mediaSequence = 7;
  playlistReadyAt = 0;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  const first = await call(variantPath, { token: ownerToken });
  const second = await call(variantPath, { token: ownerToken });
  assert.equal(first.status, 200, first.text);
  assert.equal(second.status, 200, second.text);
  assert.equal(sequenceOf(first.text), 7);
  assert.equal(sequenceOf(second.text), sequenceOf(first.text));
});

test("a sliding window does not bump the sequence beyond upstream", async () => {
  session = "sess-slide";
  mediaSequence = 7;
  playlistReadyAt = 0;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  const first = await call(variantPath, { token: ownerToken });
  assert.equal(sequenceOf(first.text), 7);
  mediaSequence = 8;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const slid = await call(variantPath, { token: ownerToken });
  assert.equal(slid.status, 200, slid.text);
  assert.equal(sequenceOf(slid.text), 8);
});

test("sessions stay isolated across cameras and barns", async () => {
  session = "sess-cam1";
  mediaSequence = 7;
  playlistReadyAt = 0;
  masterHits = 0;
  await camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" },
      { id: "stall2", name: "Stall 2", subUrl: goOrigin + "/api/stream.m3u8?src=stall2" },
    ],
    [barnId2]: [
      { id: "barn2cam", name: "Barn 2 Cam", subUrl: goOrigin + "/api/stream.m3u8?src=barn2cam" },
    ],
  });
  const cam1 = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  const cam2 = await call(`/api/barns/${barnId}/cameras/stall2/hls/index.m3u8`, { token: ownerToken });
  const barn2 = await call(`/api/barns/${barnId2}/cameras/barn2cam/hls/index.m3u8`, { token: ownerToken });
  assert.equal(cam1.status, 200, cam1.text);
  assert.equal(cam2.status, 200, cam2.text);
  assert.equal(barn2.status, 200, barn2.text);
  assert.match(cam1.text, /id=sess-cam1/);
  assert.match(cam2.text, /id=sess-stall2/);
  assert.match(barn2.text, /id=sess-barn2/);
  assert.equal(barnWatchSession.barnWatchSessionUpstreamId(barnId, "foalingstall1", "sub"), "sess-cam1");
  assert.equal(barnWatchSession.barnWatchSessionUpstreamId(barnId, "stall2", "sub"), "sess-stall2");
  assert.equal(barnWatchSession.barnWatchSessionUpstreamId(barnId2, "barn2cam", "sub"), "sess-barn2");
  assert.equal(barnWatchSession.barnWatchSessionCount(), 3);
  assert.equal(masterHits, 3);
});

test("keepalive stops and an idle session is evicted", async () => {
  session = "sess-keep";
  mediaSequence = 5;
  playlistReadyAt = 0;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const camera = barnWatch.cameraForBarn(barnId, "foalingstall1");
  mock.timers.enable({ apis: ["Date", "setInterval"] });
  try {
    const opened = await barnWatchSession.ensureBarnWatchSession(barnId, camera, "sub");
    assert.equal(opened.upstreamId, "sess-keep");
    assert.equal(barnWatchSession.barnWatchKeepaliveActive(), true);
    const hitsBefore = playlistHits;
    mock.timers.tick(2000);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(playlistHits > hitsBefore);
    mock.timers.tick(16000);
    assert.equal(barnWatchSession.barnWatchSessionCount(), 0);
    assert.equal(barnWatchSession.barnWatchKeepaliveActive(), false);
  } finally {
    mock.timers.reset();
  }
});

test("discontinuity stays on repeated polls until the window slides past it", async () => {
  session = "sess-disc-a";
  mediaSequence = 7;
  playlistReadyAt = 0;
  playlistSegments = 2;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  const first = await call(variantPath, { token: ownerToken });
  assert.equal(sequenceOf(first.text), 7);

  session = "sess-disc-b";
  mediaSequence = 1;
  openSessions.delete("sess-disc-a");
  const reopened = await call(variantPath, { token: ownerToken });
  assert.equal(reopened.status, 200, reopened.text);
  assert.equal(sequenceOf(reopened.text), 9);
  assert.match(reopened.text, /EXT-X-DISCONTINUITY/);
  const held = discontinuitySequenceOf(reopened.text);
  assert.equal(held, 0);

  const again = await call(variantPath, { token: ownerToken });
  assert.equal(again.status, 200, again.text);
  assert.equal(sequenceOf(again.text), 9);
  assert.match(again.text, /EXT-X-DISCONTINUITY/);
  assert.equal(discontinuitySequenceOf(again.text), held);

  playlistSegments = 3;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const stillInWindow = await call(variantPath, { token: ownerToken });
  assert.equal(stillInWindow.status, 200, stillInWindow.text);
  assert.equal(sequenceOf(stillInWindow.text), 9);
  assert.match(stillInWindow.text, /EXT-X-DISCONTINUITY/);
  assert.equal(discontinuitySequenceOf(stillInWindow.text), held);

  mediaSequence = 3;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const slid = await call(variantPath, { token: ownerToken });
  assert.equal(slid.status, 200, slid.text);
  assert.equal(sequenceOf(slid.text), 11);
  assert.equal(/#EXT-X-DISCONTINUITY(?:\n|$)/.test(slid.text), false);
  assert.equal(discontinuitySequenceOf(slid.text), held + 1);
  assert.equal(openSessions.size, 1);
});

test("upstream discontinuity tags pass through", async () => {
  session = "sess-pass";
  mediaSequence = 4;
  playlistReadyAt = 0;
  upstreamDiscontinuity = true;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  const variant = await call(variantPath, { token: ownerToken });
  assert.equal(variant.status, 200, variant.text);
  assert.match(variant.text, /EXT-X-DISCONTINUITY/);
});

test("a reopen does not open an extra upstream session through allowlist refresh", async () => {
  mintSessionIds = true;
  masterSerial = 0;
  mediaSequence = 7;
  playlistReadyAt = 0;
  masterHits = 0;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  assert.equal(master.status, 200, master.text);
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  const firstId = session;
  const first = await call(variantPath, { token: ownerToken });
  assert.equal(first.status, 200, first.text);
  openSessions.delete(firstId);
  mediaSequence = 1;
  const continued = await call(variantPath, { token: ownerToken });
  assert.equal(continued.status, 200, continued.text);
  assert.equal(openSessions.size, 1);
  assert.equal(masterHits, 2);
});

test("a hung upstream playlist is bounded to about 4 seconds", async () => {
  session = "sess-hang";
  mediaSequence = 2;
  playlistReadyAt = 0;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  assert.equal(master.status, 200, master.text);
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  hangPlaylist = true;
  const started = Date.now();
  const hung = await call(variantPath, { token: ownerToken });
  const elapsed = Date.now() - started;
  hangPlaylist = false;
  assert.notEqual(hung.status, 200);
  assert.ok(elapsed < 5500, "elapsed " + elapsed);
});
