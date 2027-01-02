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
delete process.env.BARN_WATCH_TEST_STREAM;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const barnWatch = require("../dist/lib/barnWatch");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";
const stranger = "d4444444-4444-4444-8444-444444444444";
const groom = "f6666666-6666-4666-8666-666666666666";

let database, db, server, origin, barnId, otherBarnId;
let ownerToken, managerToken, memberToken, strangerToken, groomToken;
let upstream, upstreamOrigin;
const tokens = [];

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await barnWatch.resetBarnWatchState();
}

async function call(path, { method = "GET", token, body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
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
  return { status: response.status, data, text };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner@example.test"],
    [manager, "manager@example.test"],
    [member, "member@example.test"],
    [stranger, "stranger@example.test"],
    [groom, "groom@example.test"],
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

  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager@example.test", displayName: "Manager", role: "member", email: "manager@example.test" });
  memberToken = auth.createSession({ id: member, username: "member@example.test", displayName: "Member", role: "member", email: "member@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger@example.test", displayName: "Stranger", role: "member", email: "stranger@example.test" });
  groomToken = auth.createSession({ id: groom, username: "groom@example.test", displayName: "Groom", role: "member", email: "groom@example.test" });
  tokens.push(ownerToken, managerToken, memberToken, strangerToken, groomToken);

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

after(async () => {
  for (const token of tokens) auth.destroySession(token);
  delete process.env.FEATURE_BARN_WATCH;
  delete process.env.BARN_CAMERAS_JSON;
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
  await database.close();
});

async function liveCameras() {
  await camerasJson({
    [barnId]: [
      { id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" },
      { id: "stall-2", name: "Stall 2", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" },
    ],
    [otherBarnId]: [{ id: "other-stall", name: "Other stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
}

test("cast tokens last two hours and stay bound to barn, camera, and watch access", async () => {
  await liveCameras();
  assert.equal(barnWatch.BARN_WATCH_CAST_TOKEN_TTL_MS, 2 * 60 * 60 * 1000);
  assert.equal(barnWatch.BARN_WATCH_TOKEN_TTL_MS, 10 * 60 * 1000);

  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/cast-token`, { method: "POST" })).status, 401);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/cast-token`, { method: "POST", token: strangerToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/cast-token`, { method: "POST", token: memberToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/cameras/missing-cam/cast-token`, { method: "POST", token: ownerToken })).status, 404);

  const minted = await call(`/api/barns/${barnId}/cameras/stall-1/cast-token`, { method: "POST", token: ownerToken });
  assert.equal(minted.status, 200, JSON.stringify(minted.data));
  assert.equal(typeof minted.data.token, "string");
  const expires = Date.parse(minted.data.expiresAt);
  const ttl = expires - Date.now();
  assert.ok(ttl > 110 * 60 * 1000 && ttl <= barnWatch.BARN_WATCH_CAST_TOKEN_TTL_MS + 5_000, String(ttl));
  assert.match(minted.data.playbackPath, new RegExp(`/api/barns/${barnId}/cameras/stall-1/hls/index\\.m3u8\\?t=`));

  const playlist = await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(minted.data.token)}`);
  assert.equal(playlist.status, 200, playlist.text);
  assert.match(playlist.text, /[?&]t=/);
  const segment = await fetch(origin + `/api/barns/${barnId}/cameras/stall-1/hls/seg0.ts?t=${encodeURIComponent(minted.data.token)}`);
  assert.equal(segment.status, 200);

  const short = await call(`/api/barns/${barnId}/cameras/stall-1/token`, { method: "POST", token: ownerToken });
  assert.equal(short.status, 200, JSON.stringify(short.data));
  const shortTtl = Date.parse(short.data.expiresAt) - Date.now();
  assert.ok(shortTtl > 8 * 60 * 1000 && shortTtl <= barnWatch.BARN_WATCH_TOKEN_TTL_MS + 5_000, String(shortTtl));

  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-2/hls/index.m3u8?t=${encodeURIComponent(minted.data.token)}`)).status, 401);
  assert.equal((await call(`/api/barns/${otherBarnId}/cameras/other-stall/hls/index.m3u8?t=${encodeURIComponent(minted.data.token)}`)).status, 401);

  const expired = barnWatch.mintBarnWatchToken({
    userId: owner,
    barnId,
    cameraId: "stall-1",
    now: Date.now() - barnWatch.BARN_WATCH_CAST_TOKEN_TTL_MS - 1_000,
    ttlMs: barnWatch.BARN_WATCH_CAST_TOKEN_TTL_MS,
  });
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(expired.token)}`)).status, 401);

  const managerMint = await call(`/api/barns/${barnId}/cameras/stall-1/cast-token`, { method: "POST", token: managerToken });
  assert.equal(managerMint.status, 200, JSON.stringify(managerMint.data));
});

test("invited viewers can mint a cast token until access is revoked", async () => {
  await liveCameras();
  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { userId: groom },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal((await call(`/api/barns/watch-invites/id/${invited.data.id}/accept`, { method: "POST", token: groomToken })).status, 200);

  const minted = await call(`/api/barns/${barnId}/cameras/stall-1/cast-token`, { method: "POST", token: groomToken });
  assert.equal(minted.status, 200, JSON.stringify(minted.data));
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(minted.data.token)}`)).status, 200);

  assert.equal((await call(`/api/barns/${barnId}/watch-invites/${invited.data.id}`, { method: "DELETE", token: ownerToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/cast-token`, { method: "POST", token: groomToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(minted.data.token)}`)).status, 403);
});
