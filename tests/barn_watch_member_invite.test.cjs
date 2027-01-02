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
const barnWatchCache = require("../dist/lib/barnWatchCache");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";
const stranger = "d4444444-4444-4444-8444-444444444444";
const groom = "f6666666-6666-4666-8666-666666666666";
const hidden = "a7777777-7777-4777-8777-777777777777";
const blocked = "b8888888-8888-4888-8888-888888888888";

let database, db, server, origin, barnId, otherBarnId;
let ownerToken, managerToken, memberToken, strangerToken, groomToken;
let upstream, upstreamOrigin;
const tokens = [];

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await barnWatch.resetBarnWatchState();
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
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

function assertNoPrivateFields(payload) {
  const text = JSON.stringify(payload);
  for (const secret of [
    "groom@example.test",
    "hidden@example.test",
    "blocked@example.test",
    "stranger@example.test",
    "owner@example.test",
    "+1555",
    "phone",
  ]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(payload, "email"), false);
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email, first, last] of [
    [owner, "owner@example.test", "Owner", "Watch"],
    [manager, "manager@example.test", "Manager", "Watch"],
    [member, "member@example.test", "Member", "Watch"],
    [stranger, "stranger@example.test", "Riley", "Stone"],
    [groom, "groom@example.test", "Eduardo", "Araujo"],
    [hidden, "hidden@example.test", "Hidden", "Person"],
    [blocked, "blocked@example.test", "Blocked", "Person"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
  }
  await db.query("insert into community_profiles(user_id, listed) values ($1, false)", [hidden]);
  await db.query("insert into chat_blocks(user_id, blocked_id) values ($1, $2)", [owner, blocked]);
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  otherBarnId = (await db.query("insert into member_stables(name, owner_id) values ('Other Barn', $1) returning id", [stranger])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($1,$4,'Member','member'), ($5,$6,'Stranger','owner')",
    [barnId, owner, manager, member, otherBarnId, stranger],
  );

  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner Watch", role: "member", email: "owner@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager@example.test", displayName: "Manager Watch", role: "member", email: "manager@example.test" });
  memberToken = auth.createSession({ id: member, username: "member@example.test", displayName: "Member Watch", role: "member", email: "member@example.test" });
  strangerToken = auth.createSession({ id: stranger, username: "stranger@example.test", displayName: "Riley Stone", role: "member", email: "stranger@example.test" });
  groomToken = auth.createSession({ id: groom, username: "groom@example.test", displayName: "Eduardo Araujo", role: "member", email: "groom@example.test" });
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
    [barnId]: [{ id: "stall-1", name: "Foaling stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
    [otherBarnId]: [{ id: "stall-2", name: "Other stall", upstreamHlsUrl: upstreamOrigin + "/live.m3u8" }],
  });
}

test("owner search finds Stayblz members without private fields", async () => {
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
    [otherBarnId]: [{ id: "stall-2", name: "Other stall" }],
  });
  assert.equal((await call(`/api/barns/${barnId}/watch-people?q=Eduardo`)).status, 401);
  assert.equal((await call(`/api/barns/${barnId}/watch-people?q=Eduardo`, { token: memberToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/watch-people?q=Eduardo`, { token: managerToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/watch-people?q=Eduardo`, { token: strangerToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/watch-people?q=E`, { token: ownerToken })).status, 400);

  const ownerSearch = await call(`/api/barns/${barnId}/watch-people?q=Eduardo`, { token: ownerToken });
  assert.equal(ownerSearch.status, 200, JSON.stringify(ownerSearch.data));
  const found = ownerSearch.data.people.find((row) => row.id === groom);
  assert.ok(found, JSON.stringify(ownerSearch.data));
  assert.equal(found.displayName, "Eduardo Araujo");
  assert.equal(found.username, null);
  assert.equal(found.handle, null);
  assert.equal(found.status, "none");
  assert.equal(found.canInvite, true);
  assert.deepEqual(Object.keys(found).sort(), ["avatar", "avatarUrl", "canInvite", "displayName", "handle", "id", "inOwnBarn", "inOwnerBarn", "rank", "status", "username"]);
  assert.equal(found.inOwnBarn, false);
  assert.equal(found.inOwnerBarn, false);
  assert.equal(found.rank, 1);
  assertNoPrivateFields(ownerSearch.data);
  assert.equal(ownerSearch.data.people.some((row) => row.id === owner), false);
  assert.equal(ownerSearch.data.people.length <= 10, true);

  const managerSearch = await call(`/api/barns/${barnId}/watch-people?q=Araujo`, { token: managerToken });
  assert.equal(managerSearch.status, 403, JSON.stringify(managerSearch.data));

  const emailSearch = await call(`/api/barns/${barnId}/watch-people?q=${encodeURIComponent("groom@example.test")}`, { token: ownerToken });
  assert.equal(emailSearch.status, 200, JSON.stringify(emailSearch.data));
  assert.equal(emailSearch.data.people.some((row) => row.id === groom), true);
  assertNoPrivateFields(emailSearch.data);

  const partialEmail = await call(`/api/barns/${barnId}/watch-people?q=${encodeURIComponent("groom@")}`, { token: ownerToken });
  assert.equal(partialEmail.status, 200, JSON.stringify(partialEmail.data));
  assert.equal(partialEmail.data.people.some((row) => row.id === groom), false);

  const hiddenSearch = await call(`/api/barns/${barnId}/watch-people?q=Hidden`, { token: ownerToken });
  assert.equal(hiddenSearch.data.people.some((row) => row.id === hidden), false);
  const blockedSearch = await call(`/api/barns/${barnId}/watch-people?q=Blocked`, { token: ownerToken });
  assert.equal(blockedSearch.data.people.some((row) => row.id === blocked), false);

  const memberStatus = await call(`/api/barns/${barnId}/watch-people?q=Member`, { token: ownerToken });
  const memberRow = memberStatus.data.people.find((row) => row.id === member);
  assert.equal(memberRow.status, "member");
  assert.equal(memberRow.canInvite, false);
});

test("name search stays platform-wide, ranks barn people first, and exact contact lookup stays private", async () => {
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
    [otherBarnId]: [{ id: "stall-2", name: "Other stall" }],
  });
  const alexBarn = "c1111111-1111-4111-8111-111111111191";
  const alexAway = "c2222222-2222-4222-8222-222222222292";
  const alexClient = "c3333333-3333-4333-8333-333333333393";
  const optedOut = "c4444444-4444-4444-8444-444444444494";
  for (const [id, email, first, last] of [
    [alexBarn, "alex.barn@example.test", "Alex", "Barn"],
    [alexAway, "alex.away@example.test", "Alex", "Away"],
    [alexClient, "alex.client@example.test", "Alex", "Client"],
    [optedOut, "opted.out@example.test", "Alex", "Quiet"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
  }
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Alex Barn','member')",
    [barnId, alexBarn],
  );
  await db.query(
    "insert into billing_clients(stable_id, name, email, linked_user_id) values ($1, 'Alex Client', 'alex.client@example.test', $2)",
    [barnId, alexClient],
  );
  await db.query("insert into chat_profiles(user_id, discoverable, show_active) values ($1, false, true)", [optedOut]);
  await db.query("update accounts set phone_e164=$2 where id=$1", [groom, "+15555550166"]);

  const ranked = await call(`/api/barns/${barnId}/watch-people?q=Alex`, { token: ownerToken });
  assert.equal(ranked.status, 200, JSON.stringify(ranked.data));
  const rankedIds = ranked.data.people.map((row) => row.id);
  assert.equal(rankedIds.includes(alexBarn), true, JSON.stringify(ranked.data));
  assert.equal(rankedIds.includes(alexClient), true, JSON.stringify(ranked.data));
  assert.equal(rankedIds.includes(alexAway), true, JSON.stringify(ranked.data));
  assert.equal(rankedIds.includes(optedOut), false, JSON.stringify(ranked.data));
  assert.ok(rankedIds.indexOf(alexBarn) < rankedIds.indexOf(alexAway), JSON.stringify(rankedIds));
  assert.ok(rankedIds.indexOf(alexClient) < rankedIds.indexOf(alexAway), JSON.stringify(rankedIds));
  assert.equal(ranked.data.people.find((row) => row.id === alexBarn).inOwnBarn, true);
  assert.equal(ranked.data.people.find((row) => row.id === alexBarn).inOwnerBarn, true);
  assert.equal(ranked.data.people.find((row) => row.id === alexBarn).rank, 0);
  assert.equal(ranked.data.people.find((row) => row.id === alexClient).inOwnBarn, true);
  assert.equal(ranked.data.people.find((row) => row.id === alexAway).inOwnBarn, false);
  assert.equal(ranked.data.people.find((row) => row.id === alexAway).rank, 1);
  assertNoPrivateFields(ranked.data);

  const awayOnly = await call(`/api/barns/${barnId}/watch-people?q=Away`, { token: ownerToken });
  assert.equal(awayOnly.data.people.some((row) => row.id === alexAway), true);

  const mixedEmail = await call(`/api/barns/${barnId}/watch-people?q=${encodeURIComponent("  Groom@Example.TEST  ")}`, { token: ownerToken });
  assert.equal(mixedEmail.status, 200, JSON.stringify(mixedEmail.data));
  assert.equal(mixedEmail.data.people.length, 1);
  assert.equal(mixedEmail.data.people[0].id, groom);
  assertNoPrivateFields(mixedEmail.data);

  const unknownEmail = await call(`/api/barns/${barnId}/watch-people?q=${encodeURIComponent("nobody@example.test")}`, { token: ownerToken });
  assert.equal(unknownEmail.status, 200, JSON.stringify(unknownEmail.data));
  assert.deepEqual(unknownEmail.data.people, []);

  const phoneSearch = await call(`/api/barns/${barnId}/watch-people?q=${encodeURIComponent("+1 (555) 555-0166")}`, { token: ownerToken });
  assert.equal(phoneSearch.status, 200, JSON.stringify(phoneSearch.data));
  assert.equal(phoneSearch.data.people.length, 1);
  assert.equal(phoneSearch.data.people[0].id, groom);
  assert.equal(JSON.stringify(phoneSearch.data).includes("555"), false);
  assert.equal(JSON.stringify(phoneSearch.data).includes("+1555"), false);
  assertNoPrivateFields(phoneSearch.data);

  const nationalPhone = await call(`/api/barns/${barnId}/watch-people?q=${encodeURIComponent("5555550166")}`, { token: ownerToken });
  assert.equal(nationalPhone.status, 200, JSON.stringify(nationalPhone.data));
  assert.equal(nationalPhone.data.people.length, 1);
  assert.equal(nationalPhone.data.people[0].id, groom);
  assertNoPrivateFields(nationalPhone.data);

  const partialPhone = await call(`/api/barns/${barnId}/watch-people?q=${encodeURIComponent("555-016")}`, { token: ownerToken });
  assert.equal(partialPhone.status, 200, JSON.stringify(partialPhone.data));
  assert.equal(partialPhone.data.people.some((row) => row.id === groom), false);

  const unknownPhone = await call(`/api/barns/${barnId}/watch-people?q=${encodeURIComponent("+15555550999")}`, { token: ownerToken });
  assert.equal(unknownPhone.status, 200, JSON.stringify(unknownPhone.data));
  assert.deepEqual(unknownPhone.data.people, []);

  const quietSearch = await call(`/api/barns/${barnId}/watch-people?q=Quiet`, { token: ownerToken });
  assert.equal(quietSearch.data.people.some((row) => row.id === optedOut), false);
  const blockedSearch = await call(`/api/barns/${barnId}/watch-people?q=Blocked`, { token: ownerToken });
  assert.equal(blockedSearch.data.people.some((row) => row.id === blocked), false);
  assert.equal((await call(`/api/barns/${barnId}/watch-people?q=Alex`, { token: managerToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/watch-people?q=Alex`, { token: memberToken })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/watch-people?q=Alex`, { token: strangerToken })).status, 403);
});

test("invite by userId notifies in-app, grants that barn only, and revoke removes access", async () => {
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
    [otherBarnId]: [{ id: "stall-2", name: "Other stall" }],
  });
  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { userId: groom },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal(invited.data.invitedUserId, groom);
  assert.equal(invited.data.userId, groom);
  assert.equal(invited.data.email, null);
  assert.equal(invited.data.phone, null);
  assert.equal(invited.data.emailSent, false);
  assert.equal(invited.data.smsSent, false);
  assert.equal(invited.data.notified, true);
  assert.equal(invited.data.copyableLink, undefined);
  assert.equal(invited.data.invitePath, `/barn-watch/invite/member/${invited.data.id}`);
  assert.equal(JSON.stringify(invited.data).includes("groom@example.test"), false);

  const alerts = (await db.query("select kind, link from chat_alerts where user_id=$1 and kind='barn_watch_invite'", [groom])).rows;
  assert.equal(alerts.length >= 1, true);
  assert.equal(alerts.at(-1).link, `/barn-watch/invite/member/${invited.data.id}`);

  const pending = await call("/api/me/barn-watch/invites", { token: groomToken });
  assert.equal(pending.data.invites.some((row) => row.id === invited.data.id), true);
  const overview = await call(`/api/barns/${barnId}/watch-access`, { token: ownerToken });
  assert.equal(overview.data.pending.some((row) => row.id === invited.data.id && row.invitedUserId === groom), true);

  const invitedSearch = await call(`/api/barns/${barnId}/watch-people?q=Eduardo`, { token: ownerToken });
  assert.equal(invitedSearch.data.people.find((row) => row.id === groom).status, "invited");

  const targets = await call(`/api/barn-watch/invite-targets?userId=${groom}`, { token: ownerToken });
  assert.equal(targets.status, 200, JSON.stringify(targets.data));
  assert.equal(targets.data.user.id, groom);
  assert.equal(targets.data.barns.find((row) => row.barnId === barnId).status, "invited");
  assertNoPrivateFields(targets.data);

  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: groomToken })).status, 403);
  const accepted = await call(`/api/barns/watch-invites/id/${invited.data.id}/accept`, { method: "POST", token: groomToken });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.barnId, barnId);
  assert.equal(accepted.data.access, "viewer");
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: groomToken })).status, 200);
  assert.equal((await call(`/api/barns/${otherBarnId}/cameras`, { token: groomToken })).status, 403);

  const viewerSearch = await call(`/api/barns/${barnId}/watch-people?q=Eduardo`, { token: ownerToken });
  assert.equal(viewerSearch.data.people.find((row) => row.id === groom).status, "viewer");

  assert.equal((await call(`/api/barns/${barnId}/watch-invites/${invited.data.id}`, { method: "DELETE", token: ownerToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: groomToken })).status, 403);
});

test("manager cannot invite by userId, decline works, and blocked people cannot be invited", async () => {
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  assert.equal((await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: managerToken,
    body: { userId: groom },
  })).status, 403);
  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { userId: groom },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const declined = await call(`/api/barns/watch-invites/id/${invited.data.id}/decline`, { method: "POST", token: groomToken });
  assert.equal(declined.status, 200, JSON.stringify(declined.data));
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: groomToken })).status, 403);

  const blockedInvite = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { userId: blocked },
  });
  assert.equal(blockedInvite.status, 403);
  assert.equal(blockedInvite.data.code, "barn_watch_invite_blocked");

  const memberTargets = await call(`/api/barn-watch/invite-targets?userId=${groom}`, { token: memberToken });
  assert.equal(memberTargets.status, 403);
  const strangerTargets = await call(`/api/barn-watch/invite-targets?userId=${groom}`, { token: strangerToken });
  assert.equal(strangerTargets.status, 200, JSON.stringify(strangerTargets.data));
  assert.equal(strangerTargets.data.barns.some((row) => row.barnId === barnId), false);
  const blockedTargets = await call(`/api/barn-watch/invite-targets?userId=${blocked}`, { token: ownerToken });
  assert.deepEqual(blockedTargets.data, { user: null, barns: [] });
  assert.equal((await call(`/api/barn-watch/invite-targets?userId=${groom}`)).status, 401);

  const managerTargets = await call(`/api/barn-watch/invite-targets?userId=${groom}`, { token: managerToken });
  assert.equal(managerTargets.status, 403, JSON.stringify(managerTargets.data));
});

test("accepted userId invite survives a process memory reset", async () => {
  await liveCameras();
  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { userId: groom },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal((await call(`/api/barns/watch-invites/id/${invited.data.id}/accept`, { method: "POST", token: groomToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: groomToken })).status, 200);

  const access = require("../dist/lib/barnWatchAccess");
  access.resetBarnWatchAccessMemory();
  barnWatchCache.resetBarnWatchCache();

  const viewers = (await db.query("select user_id from barn_watch_viewers where barn_id=$1 and user_id=$2", [barnId, groom])).rows;
  assert.equal(viewers.length, 1);
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: groomToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { token: groomToken })).status, 200);
  const minted = await call(`/api/barns/${barnId}/cameras/stall-1/token`, { method: "POST", token: groomToken });
  assert.equal(minted.status, 200, JSON.stringify(minted.data));
  const playlist = await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(minted.data.token)}`);
  assert.equal(playlist.status, 200, String(playlist.data));
});

test("revoke cuts camera, monitoring, token mint, and existing playback tokens immediately", async () => {
  await liveCameras();
  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { userId: groom },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal((await call(`/api/barns/watch-invites/id/${invited.data.id}/accept`, { method: "POST", token: groomToken })).status, 200);

  const minted = await call(`/api/barns/${barnId}/cameras/stall-1/token`, { method: "POST", token: groomToken });
  assert.equal(minted.status, 200, JSON.stringify(minted.data));
  const playbackToken = minted.data.token;
  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: groomToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { token: groomToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: groomToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(playbackToken)}`)).status, 200);

  assert.equal((await call(`/api/barns/${barnId}/watch-invites/${invited.data.id}`, { method: "DELETE", token: ownerToken })).status, 200);

  const cameras = await call(`/api/barns/${barnId}/cameras`, { token: groomToken });
  assert.equal(cameras.status, 403, JSON.stringify(cameras.data));
  const monitoring = await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, { token: groomToken });
  assert.equal(monitoring.status, 403, JSON.stringify(monitoring.data));
  const remint = await call(`/api/barns/${barnId}/cameras/stall-1/token`, { method: "POST", token: groomToken });
  assert.equal(remint.status, 403, JSON.stringify(remint.data));
  const sessionPlaylist = await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8`, { token: groomToken });
  assert.equal(sessionPlaylist.status, 403, String(sessionPlaylist.data));
  const tokenPlaylist = await call(`/api/barns/${barnId}/cameras/stall-1/hls/index.m3u8?t=${encodeURIComponent(playbackToken)}`);
  assert.equal(tokenPlaylist.status, 403, String(tokenPlaylist.data));
  const viewers = (await db.query("select user_id from barn_watch_viewers where barn_id=$1 and user_id=$2", [barnId, groom])).rows;
  assert.equal(viewers.length, 0);
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function grantViewer(userId, token) {
  const invited = await call(`/api/barns/${barnId}/watch-invites`, {
    method: "POST",
    token: ownerToken,
    body: { userId },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal((await call(`/api/barns/watch-invites/id/${invited.data.id}/accept`, { method: "POST", token })).status, 200);
  return invited.data.id;
}

test("viewers are read-only except an on-call viewer ack", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.ESCALATION_SECONDS = "1";
  await liveCameras();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const armed = await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  assert.equal(armed.status, 200, JSON.stringify(armed.data));
  await grantViewer(groom, groomToken);
  await grantViewer(stranger, strangerToken);

  const created = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "restless", confidence: 0.9, at: "2027-01-02T08:00:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(created.status, 202, JSON.stringify(created.data));
  const eventId = created.data.eventId;

  assert.equal((await call(`/api/barns/${barnId}/cameras`, { token: groomToken })).status, 200);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${eventId}/ack`, { method: "POST", token: groomToken })).status, 403);
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/clear-all`, { method: "POST", token: groomToken, body: {} })).status, 403);
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${eventId}/action`, { method: "POST", token: groomToken, body: { action: "normal" } })).status, 403);
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${eventId}/action`, { method: "POST", token: groomToken, body: { action: "real", note: "viewer note" } })).status, 403);
  const viewerNoteRows = (await db.query("select id from barn_watch_alert_labels where event_id=$1", [eventId])).rows;
  assert.equal(viewerNoteRows.length, 0);
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${eventId}/action`, { method: "POST", token: groomToken, body: { action: "cleaning", pauseMinutes: 15 } })).status, 403);
  assert.equal((await call(`/api/barn-watch/${barnId}/alerts/${eventId}/action`, { method: "POST", token: groomToken, body: { action: "false_alarm", reason: "other" } })).status, 403);
  assert.equal((await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, { method: "POST", token: groomToken, body: { minutes: 15 } })).status, 403);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${eventId}/feedback`, { method: "POST", token: groomToken, body: { label: "false_alarm", reason: "other" } })).status, 403);

  assert.equal((await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, { method: "POST", token: ownerToken, body: { minutes: 15 } })).status, 200);
  assert.equal((await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, { method: "DELETE", token: groomToken })).status, 403);
  assert.equal((await call(`/api/barn-watch/${barnId}/cameras/stall-1/pause`, { method: "DELETE", token: ownerToken })).status, 200);

  await db.query("update accounts set phone_e164=$2 where id=$1", [groom, "+15555550166"]);
  assert.equal((await call(`/api/barns/${barnId}/watch-oncall`, { method: "PUT", token: ownerToken, body: { userIds: [groom] } })).status, 200);

  const barnWatchCalls = require("../dist/lib/barnWatchCalls");
  const placed = [];
  barnWatchCalls.useBarnWatchCallFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-" + placed.length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const foaling = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
    method: "POST",
    body: { type: "foaling", confidence: 0.99, at: "2027-01-02T08:05:00.000Z" },
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
  });
  assert.equal(foaling.status, 202, JSON.stringify(foaling.data));
  assert.equal(foaling.data.accepted, true, JSON.stringify(foaling.data));
  let notified = false;
  let seen = [];
  let attempts = [];
  for (let i = 0; i < 30 && !notified; i += 1) {
    seen = (await db.query("select kind, ref from chat_alerts where user_id=$1", [groom])).rows;
    attempts = (await db.query("select channel, status, recipient_user_id from barn_watch_alert_attempts where event_id=$1", [foaling.data.eventId])).rows;
    notified = seen.some((row) => String(row.ref || "").includes("foaling") && String(row.ref || "").includes(groom))
      || attempts.some((row) => row.recipient_user_id === groom && ["sent", "delivered"].includes(String(row.status)));
    if (!notified) await sleep(100);
  }
  assert.equal(notified, true, JSON.stringify({ event: foaling.data, seen, attempts }));
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${foaling.data.eventId}/ack`, { method: "POST", token: strangerToken })).status, 403);
  const ack = await call(`/api/barns/${barnId}/watch-events/${foaling.data.eventId}/ack`, { method: "POST", token: groomToken, body: { note: "should not store" } });
  assert.equal(ack.status, 200, JSON.stringify(ack.data));
  const ackNoteRows = (await db.query("select id, note from barn_watch_alert_labels where event_id=$1", [foaling.data.eventId])).rows;
  assert.equal(ackNoteRows.length, 0);
  const callsAfterAck = placed.filter((row) => row.url.endsWith("/v2/calls")).length;
  await sleep(1500);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, callsAfterAck);
  barnWatchCalls.useBarnWatchCallFetch(null);
  barnWatchCalls.resetBarnWatchCalls();
  delete process.env.FEATURE_BARN_WATCH_CALLS;
  delete process.env.ESCALATION_SECONDS;
  delete process.env.BARN_WATCH_DEVICE_KEYS_JSON;
});
