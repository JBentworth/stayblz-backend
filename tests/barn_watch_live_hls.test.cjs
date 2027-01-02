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
const barnWatchRoutes = require("../dist/routes/barnWatch");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const stranger = "d4444444-4444-4444-8444-444444444444";

let database, db, server, origin, barnId;
let ownerToken, managerToken, strangerToken;
let go2rtc, goOrigin;
const hits = { master: 0, media: 0, segment: 0 };
let session = "sess-a";
let segmentBody = "segment-a1";
let mediaSequence = 1;
let expireSession = false;

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await barnWatch.resetBarnWatchState();
  barnWatchCache.resetBarnWatchCache();
}

async function call(path, { method = "GET", token, headers } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...headers,
    },
    redirect: "manual",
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
    [stranger, "stranger@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch' where id=$1", [id, email, email.split("@")[0]]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager')",
    [barnId, owner, manager],
  );
  await db.query(
    "insert into member_stables(name, owner_id) values ('Other Barn', $1)",
    [stranger],
  );

  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager@example.test", displayName: "Manager", role: "member", email: "manager@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger@example.test", displayName: "Stranger", role: "member", email: "stranger@example.test" });

  go2rtc = http.createServer((req, res) => {
    const url = req.url || "";
    if (url === "/api/stream.m3u8?src=foalingstall1") {
      hits.master += 1;
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\nhls/playlist.m3u8?id=" + session + "\n");
      return;
    }
    if (url.startsWith("/api/hls/playlist.m3u8?id=")) {
      hits.media += 1;
      const requested = new URL(url, "http://go2rtc.local").searchParams.get("id");
      if (expireSession || requested !== session) {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(
        "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:" + mediaSequence +
        "\n#EXTINF:0.5,\nsegment.ts?id=" + session + "&n=" + mediaSequence +
        "\n#EXTINF:0.5,\nsegment.ts?id=" + session + "&n=" + (mediaSequence + 1) + "\n",
      );
      return;
    }
    if (url.startsWith("/api/hls/segment.ts?id=")) {
      hits.segment += 1;
      const requested = new URL(url, "http://go2rtc.local").searchParams.get("id");
      if (expireSession || requested !== session) {
        res.writeHead(410);
        res.end("gone");
        return;
      }
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(Buffer.from(segmentBody));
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
  auth.destroySession(strangerToken);
  delete process.env.FEATURE_BARN_WATCH;
  delete process.env.BARN_CAMERAS_JSON;
  delete process.env.BARN_WATCH_HLS_RATE_MAX;
  delete process.env.BARN_WATCH_HLS_STORE_MAX;
  barnWatchRoutes.resetBarnWatchHlsRateStore();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (go2rtc) await new Promise((resolve) => go2rtc.close(resolve));
  if (database) await database.close();
});

test("two signed-in viewers behind the same proxy IP do not share an HLS rate-limit bucket", async () => {
  process.env.BARN_WATCH_HLS_RATE_MAX = "3";
  barnWatchRoutes.resetBarnWatchHlsRateStore();
  session = "sess-rate";
  expireSession = false;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const proxy = {
    "X-Stayblz-Proxy": "p".repeat(40),
    "X-Forwarded-For": "76.76.21.10, 10.0.0.1",
    "X-Real-IP": "76.76.21.10",
  };
  for (let i = 0; i < 3; i += 1) {
    const ownerHit = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken, headers: proxy });
    assert.equal(ownerHit.status, 200, ownerHit.text);
  }
  const ownerBlocked = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken, headers: proxy });
  assert.equal(ownerBlocked.status, 429, ownerBlocked.text);
  for (let i = 0; i < 3; i += 1) {
    const managerHit = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: managerToken, headers: proxy });
    assert.equal(managerHit.status, 200, managerHit.text);
  }
  delete process.env.BARN_WATCH_HLS_RATE_MAX;
  barnWatchRoutes.resetBarnWatchHlsRateStore();
});

test("random bearer and cookie floods from one IP hit the visitor-address limit", async () => {
  process.env.BARN_WATCH_HLS_RATE_MAX = "3";
  barnWatchRoutes.resetBarnWatchHlsRateStore();
  session = "sess-flood";
  expireSession = false;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const path = `/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`;
  for (let i = 0; i < 3; i += 1) {
    const hit = await call(path, { headers: { Authorization: "Bearer junk-bearer-" + i } });
    assert.equal(hit.status, 401, hit.text);
  }
  const bearerBlocked = await call(path, { headers: { Authorization: "Bearer junk-bearer-final" } });
  assert.equal(bearerBlocked.status, 429, bearerBlocked.text);

  barnWatchRoutes.resetBarnWatchHlsRateStore();
  for (let i = 0; i < 3; i += 1) {
    const hit = await call(path, { headers: { Cookie: "stayblz_access=junk-cookie-" + i } });
    assert.equal(hit.status, 401, hit.text);
  }
  const cookieBlocked = await call(path, { headers: { Cookie: "stayblz_access=junk-cookie-final" } });
  assert.equal(cookieBlocked.status, 429, cookieBlocked.text);
  delete process.env.BARN_WATCH_HLS_RATE_MAX;
  barnWatchRoutes.resetBarnWatchHlsRateStore();
});

test("the HLS rate-limit store stays under its cap during a junk-key flood", async () => {
  process.env.BARN_WATCH_HLS_RATE_MAX = "1000";
  process.env.BARN_WATCH_HLS_STORE_MAX = "8";
  barnWatchRoutes.resetBarnWatchHlsRateStore();
  session = "sess-cap";
  expireSession = false;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const path = `/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`;
  for (let i = 0; i < 40; i += 1) {
    await call(path, { headers: { Authorization: "Bearer junk-cap-" + i, Cookie: "stayblz_access=junk-cap-" + i } });
    barnWatchRoutes.noteBarnWatchHlsRateHit("junk-key-" + i);
    assert.ok(
      barnWatchRoutes.barnWatchHlsRateStoreSize() <= barnWatchRoutes.barnWatchHlsRateStoreMax(),
      `store grew to ${barnWatchRoutes.barnWatchHlsRateStoreSize()}`,
    );
  }
  assert.equal(barnWatchRoutes.barnWatchHlsRateStoreMax(), 8);
  assert.ok(barnWatchRoutes.barnWatchHlsRateStoreSize() <= 8);
  delete process.env.BARN_WATCH_HLS_RATE_MAX;
  delete process.env.BARN_WATCH_HLS_STORE_MAX;
  barnWatchRoutes.resetBarnWatchHlsRateStore();
});

test("live media playlists are not cached and keep no-store mpegurl headers", async () => {
  session = "sess-live";
  expireSession = false;
  mediaSequence = 4;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  assert.equal(master.status, 200, master.text);
  assert.match(String(master.headers.get("content-type")), /mpegurl/);
  assert.equal(master.headers.get("cache-control"), "no-store");
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  hits.media = 0;
  const first = await call(variantPath, { token: ownerToken });
  assert.equal(first.status, 200, first.text);
  assert.match(String(first.headers.get("content-type")), /mpegurl/);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.match(first.text, /MEDIA-SEQUENCE:4/);
  mediaSequence = 5;
  const second = await call(variantPath, { token: ownerToken });
  assert.equal(second.status, 200, second.text);
  assert.match(second.text, /MEDIA-SEQUENCE:5/);
  assert.equal(hits.media, 2);
});

test("live segments pass through per go2rtc session and ignore a stale cached body", async () => {
  session = "sess-one";
  expireSession = false;
  segmentBody = "first-bytes";
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  const variantPath = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  const variant = await call(variantPath, { token: ownerToken });
  assert.equal(variant.status, 200, variant.text);
  const first = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/segment.ts?id=sess-one&n=1`, {
    headers: { Authorization: "Bearer " + ownerToken },
  });
  assert.equal(first.status, 200);
  assert.equal(await first.text(), "first-bytes");
  segmentBody = "later-bytes";
  const later = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/segment.ts?id=sess-one&n=1`, {
    headers: { Authorization: "Bearer " + ownerToken },
  });
  assert.equal(later.status, 200);
  assert.equal(await later.text(), "later-bytes");

  session = "sess-two";
  segmentBody = "session-two";
  barnWatchCache.resetBarnWatchCache();
  const nextMaster = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8`, { token: ownerToken });
  assert.match(nextMaster.text, /id=sess-two/);
  const nextVariantPath = nextMaster.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  assert.equal((await call(nextVariantPath, { token: ownerToken })).status, 200);
  const crossed = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/segment.ts?id=sess-one&n=1`, {
    headers: { Authorization: "Bearer " + ownerToken },
  });
  assert.notEqual(await crossed.clone().text(), "later-bytes");
  const fresh = await fetch(origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/segment.ts?id=sess-two&n=1`, {
    headers: { Authorization: "Bearer " + ownerToken },
  });
  assert.equal(fresh.status, 200);
  assert.equal(await fresh.text(), "session-two");
});

test("an expired go2rtc session returns a fresh master playlist for the same camera and token", async () => {
  session = "sess-old";
  expireSession = false;
  await camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1", subUrl: goOrigin + "/api/stream.m3u8?src=foalingstall1" }],
  });
  const minted = await call(`/api/barns/${barnId}/cameras/foalingstall1/token`, { method: "POST", token: ownerToken });
  assert.equal(minted.status, 200, minted.text);
  const token = minted.data.token;
  const master = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/index.m3u8?t=${encodeURIComponent(token)}`);
  assert.equal(master.status, 200, master.text);
  session = "sess-new";
  expireSession = false;
  const recovered = await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/hls/playlist.m3u8?id=sess-old&t=${encodeURIComponent(token)}`);
  assert.equal(recovered.status, 200, recovered.text);
  assert.match(String(recovered.headers.get("content-type")), /mpegurl/);
  assert.equal(recovered.headers.get("cache-control"), "no-store");
  assert.match(recovered.text, /hls\/playlist\.m3u8\?id=sess-new/);
  assert.match(recovered.text, /[?&]t=/);
  assert.equal(recovered.text.includes(goOrigin), false);

  const segment = await fetch(
    origin + `/api/barns/${barnId}/cameras/foalingstall1/hls/hls/segment.ts?id=sess-old&t=${encodeURIComponent(token)}`,
    { redirect: "manual" },
  );
  assert.equal(segment.status, 302);
  assert.match(String(segment.headers.get("location")), new RegExp(`/api/barns/${barnId}/cameras/foalingstall1/hls/index\\.m3u8\\?t=`));
  assert.equal(segment.headers.get("cache-control"), "no-store");

  assert.equal((await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/hls/playlist.m3u8?id=sess-old`)).status, 401);
  assert.equal((await call(`/api/barns/${barnId}/cameras/foalingstall1/hls/hls/playlist.m3u8?id=sess-old`, { token: strangerToken })).status, 403);
});
