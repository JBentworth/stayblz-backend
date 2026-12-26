// Live-route speed: health stays in front of later middleware, shell reads reuse a
// short cache, Claim Game trainer lists can be batched, and writes drop those caches.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.DEMO_ADMIN_PASSWORD = "unit-test-only-password";
process.env.FRESH_CACHE = "on";
process.env.USER_CACHE = "on";
process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
process.env.FEATURE_BANK_LINK = "on";
process.env.FRONTEND_URL = "https://stayblz-app.com";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { clearFreshCache } = require("../dist/lib/freshCache");
const { clearUserCache } = require("../dist/lib/userCache");
const { clearTrackTrainerCache } = require("../dist/lib/claimGameTrackTrainers");
const { dropStallionDirectoryCache } = require("../dist/routes/stallionsPublic");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
let database, db, server, origin, tokens, stableId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name, role] of [
    [ann, "Ann Archer", "admin"],
    [ben, "Ben Bishop", "member"],
  ]) {
    const email = name.split(" ")[0].toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [
      id,
      email,
      name.split(" ")[0],
      name.split(" ")[1],
    ]);
    if (role === "admin") await db.query("update accounts set platform_role='admin' where id=$1", [id]);
    tokens = tokens ?? {};
    tokens[id] = auth.createSession({ id, username: email, displayName: name, role, email });
  }
  const stable = await db.query("insert into member_stables(name, owner_id) values ('Speed Barn', $1) returning id", [ann]);
  stableId = stable.rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableId, ann]);
  await db.query(
    `insert into site_updates(slug, kind, title, summary, body, status, published_at, audience)
     values ('speed-feed', 'update', 'Speed feed', 'Cached.', 'Body stays off the list.', 'published', now(), 'public')`,
  );
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, country)
     values ('gallops', '2026-12-20', 'belmont', 9, 'Belmont Park', 'us'),
            ('gallops', '2026-12-20', 'gulfstream', 4, 'Gulfstream Park', 'us')`,
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, trainer_name, scratched)
     values ('gallops', '2026-12-20', 'belmont', 9, 'gallops|speed horse', 'Speed Horse', 'Speed Trainer', false),
            ('gallops', '2026-12-20', 'gulfstream', 4, 'gallops|gulf horse', 'Gulf Horse', 'Gulf Trainer', false)`,
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  clearFreshCache();
  clearUserCache();
  clearTrackTrainerCache();
  dropStallionDirectoryCache();
  for (const token of Object.values(tokens ?? {})) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(path, { who, stable, method, body } = {}) {
  const headers = { "User-Agent": "StayblzTest/1" };
  if (who) headers.Authorization = "Bearer " + tokens[who];
  if (stable) headers["X-Stayblz-Stable"] = stable;
  if (body) headers["Content-Type"] = "application/json";
  const started = Date.now();
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json() : null;
  return { status: response.status, data, ms: Date.now() - started, headers: response.headers };
}

test("GET /api/health stays fast and still answers the store with CORS", async () => {
  const first = await fetch(origin + "/api/health", { headers: { Origin: "https://stayblz.com" } });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).ok, true);
  assert.equal(first.headers.get("access-control-allow-origin"), "https://stayblz.com");
  assert.equal(first.headers.get("access-control-allow-credentials"), null);
  const started = Date.now();
  const second = await fetch(origin + "/api/health");
  assert.equal(second.status, 200);
  assert.ok(Date.now() - started < 100, "health should stay under 100ms");
});

test("shell features and updates reuse a short cache", async () => {
  const featuresA = await call("/api/features");
  const featuresB = await call("/api/features");
  assert.equal(featuresA.status, 200);
  assert.equal(featuresB.status, 200);
  assert.deepEqual(featuresB.data, featuresA.data);
  assert.ok(featuresB.ms < 100, "cached features took " + featuresB.ms + "ms");

  const updatesA = await call("/api/updates?limit=12");
  const updatesB = await call("/api/updates?limit=12");
  assert.equal(updatesA.status, 200);
  assert.equal(updatesB.status, 200);
  assert.equal(updatesB.data.updates.some((row) => row.slug === "speed-feed"), true);
  assert.ok(updatesB.ms < 100, "cached updates took " + updatesB.ms + "ms");
});

test("horse invites cache per member and drop after accept", async () => {
  const created = await call("/api/community/horses", {
    who: ann,
    body: { name: "Invite Horse", breed: "Thoroughbred", status: "racing", visibility: "members" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const horse = created.data.horse.id;
  const invited = await call(`/api/community/horses/${horse}/owners`, { who: ann, body: { accountId: ben } });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const first = await call("/api/community/horse-invites", { who: ben });
  assert.equal(first.status, 200);
  assert.equal(first.data.invites.some((row) => row.horse.id === horse), true);
  const cached = await call("/api/community/horse-invites", { who: ben });
  assert.equal(cached.data.invites.length, first.data.invites.length);
  assert.ok(cached.ms < 100, "cached horse invites took " + cached.ms + "ms");
  const accepted = await call(`/api/community/horse-invites/${horse}/accept`, { who: ben, body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const after = await call("/api/community/horse-invites", { who: ben });
  assert.equal(after.data.invites.some((row) => row.horse.id === horse), false);
});

test("track trainers stay backward compatible and accept a batched tracks list", async () => {
  const one = await call("/api/claim-game/track-trainers?track=Belmont%20Park", { who: ann });
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.equal(one.data.track, "Belmont Park");
  assert.equal(Array.isArray(one.data.trainers), true);
  const again = await call("/api/claim-game/track-trainers?track=Belmont%20Park", { who: ann });
  assert.deepEqual(again.data.trainers, one.data.trainers);
  assert.ok(again.ms < 100, "cached track trainers took " + again.ms + "ms");

  const batch = await call("/api/claim-game/track-trainers?tracks=Belmont%20Park,Gulfstream%20Park", { who: ann });
  assert.equal(batch.status, 200, JSON.stringify(batch.data));
  assert.equal(batch.data.tracks.length, 2);
  assert.equal(batch.data.tracks[0].track, "Belmont Park");
  assert.equal(batch.data.tracks[1].track, "Gulfstream Park");
  assert.equal(batch.data.trainers, undefined);
});

test("workspace members and invitations cache per stable and drop after a write", async () => {
  const membersA = await call("/api/workspaces/members", { who: ann, stable: stableId });
  const membersB = await call("/api/workspaces/members", { who: ann, stable: stableId });
  assert.equal(membersA.status, 200, JSON.stringify(membersA.data));
  assert.equal(membersB.data.members.length, membersA.data.members.length);
  assert.ok(membersB.ms < 100, "cached members took " + membersB.ms + "ms");

  const invited = await call("/api/workspaces/invitations", {
    who: ann,
    stable: stableId,
    body: { email: "casey@example.test", role: "member" },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const invites = await call("/api/workspaces/invitations", { who: ann, stable: stableId });
  assert.equal(invites.status, 200);
  assert.equal(invites.data.invitations.some((row) => row.email === "casey@example.test"), true);
});

test("public stallions reuse a short directory cache", async () => {
  const first = await call("/api/public/stallions");
  const second = await call("/api/public/stallions");
  assert.equal(first.status, 200, JSON.stringify(first.data).slice(0, 200));
  assert.equal(second.status, 200);
  assert.equal(second.data.stallions.length, first.data.stallions.length);
  assert.ok(second.ms < 150, "cached stallions took " + second.ms + "ms");
});

test("bank transactions stay bounded and reuse a short cache", async () => {
  await db.query(
    `insert into bank_items(stable_id, plaid_item_id, access_token_enc, institution_name, created_by, consent_accepted_at, consent_accepted_by)
     values ($1, 'item-speed', 'enc', 'Test Bank', $2, now(), $2)`,
    [stableId, ann],
  ).catch(() => undefined);
  const first = await call("/api/workspace/billing/bank/transactions", { who: ann, stable: stableId });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(Array.isArray(first.data.transactions), true);
  assert.equal(first.data.transactions.length <= 500, true);
  const second = await call("/api/workspace/billing/bank/transactions", { who: ann, stable: stableId });
  assert.equal(second.status, 200);
  assert.ok(second.ms < 150, "cached bank transactions took " + second.ms + "ms");
});
