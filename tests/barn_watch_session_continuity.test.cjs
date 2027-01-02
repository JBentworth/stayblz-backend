const { test, before, after } = require("node:test");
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

let database, db, server, origin, barnId;
let ownerToken, managerToken;
let go2rtc, goOrigin;
let session = "sess-a";
let mediaSequence = 7;
let playlistReadyAt = 0;
let masterHits = 0;
let playlistHits = 0;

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
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager')",
    [barnId, owner, manager],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager@example.test", displayName: "Manager", role: "member", email: "manager@example.test" });

  go2rtc = http.createServer((req, res) => {
    const url = req.url || "";
    if (url === "/api/stream.m3u8?src=foalingstall1") {
      masterHits += 1;
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\nhls/playlist.m3u8?id=" + session + "\n");
      return;
    }
    if (url.startsWith("/api/hls/playlist.m3u8?id=")) {
      playlistHits += 1;
      const requested = new URL(url, "http://go2rtc.local").searchParams.get("id");
      if (Date.now() < playlistReadyAt || requested !== session) {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(
        "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:" + mediaSequence +
        "\n#EXTINF:0.5,\nsegment.ts?id=" + session + "\n",
      );
      return;
    }
    if (url.startsWith("/api/hls/segment.ts?id=")) {
      const requested = new URL(url, "http://go2rtc.local").searchParams.get("id");
      if (requested !== session) {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(Buffer.from("segment-" + session));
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
