// Chunk 4 read speed: Updates feed shape, preference caches, and admin queues.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";
process.env.USER_CACHE = "on";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.DEMO_ADMIN_PASSWORD = "unit-test-only-password";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { clearFreshCache } = require("../dist/lib/freshCache");
const { clearUserCache } = require("../dist/lib/userCache");
const { dropAdminReadCache } = require("../dist/lib/adminReadCache");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const staff = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, tokens;
const originals = {};

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  originals.listUsers = supabase.auth.admin.listUsers;
  supabase.auth.admin.listUsers = async () => ({
    data: {
      users: [
        { id: ann, factors: [] },
        { id: ben, factors: [{ factor_type: "totp", status: "verified" }] },
        { id: staff, factors: [] },
      ],
    },
    error: null,
  });
  for (const [id, name, role] of [
    [ann, "Ann Archer", "member"],
    [ben, "Ben Bishop", "member"],
    [staff, "Sam Staff", "admin"],
  ]) {
    const email = name.split(" ")[0].toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [
      id,
      email,
      name.split(" ")[0],
      name.split(" ")[1],
    ]);
    tokens = tokens ?? {};
    tokens[id] = auth.createSession({ id, username: email, displayName: name, role, email });
  }
  await db.query("update accounts set platform_role='admin' where id=$1", [staff]);
  await db.query(
    `insert into site_updates(slug, kind, title, summary, body, status, published_at, audience)
     values ('chunk4-feed', 'update', 'Chunk 4 feed', 'Speed notes.', 'Body stays off the list.', 'published', now(), 'public')`,
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  supabase.auth.admin.listUsers = originals.listUsers;
  for (const token of Object.values(tokens ?? {})) auth.destroySession(token);
  clearFreshCache();
  clearUserCache();
  dropAdminReadCache();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(id, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      "Content-Type": "application/json",
      ...(id ? { Authorization: "Bearer " + tokens[id] } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json(), headers: response.headers };
}

test("the combined Updates helper returns the same feed and reaction counts", async () => {
  const feed = await db.query("select public.list_site_updates_with_reactions(false, null, null, null, 12, null) as feed");
  const body = feed.rows[0].feed;
  assert.ok(Array.isArray(body.updates));
  assert.ok(Array.isArray(body.pinned));
  assert.equal(typeof body.hasMore, "boolean");
  assert.equal(typeof body.reactions, "object");
  const listed = await call(null, "/api/updates?limit=12");
  assert.equal(listed.status, 200);
  assert.equal(listed.data.signedIn, false);
  assert.equal("reactions" in listed.data, false);
  const post = listed.data.updates.find((item) => item.slug === "chunk4-feed");
  assert.ok(post);
  assert.deepEqual(post.reactions, { counts: {}, mine: [] });
  assert.equal(post.body, undefined);
});

test("signed-in Updates reactions stay on that reader's feed", async () => {
  const slug = "chunk4-feed";
  const liked = await call(ann, `/api/updates/${slug}/reactions`, { body: { reaction: "like", on: true } });
  assert.equal(liked.status, 200);
  const mine = await call(ann, "/api/updates?limit=12");
  const other = await call(ben, "/api/updates?limit=12");
  assert.deepEqual(mine.data.updates.find((item) => item.slug === slug).reactions.mine, ["like"]);
  assert.deepEqual(other.data.updates.find((item) => item.slug === slug).reactions.mine, []);
});

test("alert and racing preferences stay per person and refresh after a save", async () => {
  clearUserCache();
  const first = await call(ann, "/api/alerts/prefs");
  assert.equal(first.status, 200);
  assert.equal(first.data.prefs.liveRacing, true);
  await db.query(
    `insert into alert_prefs(user_id, timezone, quiet_start, quiet_end, daily_push_cap, live_racing)
     values ($1, 'America/Denver', 21, 7, 5, false)
     on conflict (user_id) do update set live_racing = false`,
    [ann],
  );
  const cached = await call(ann, "/api/alerts/prefs");
  assert.equal(cached.data.prefs.liveRacing, true, "a short cache hides a direct table edit");
  const saved = await call(ann, "/api/alerts/prefs", { body: { liveRacing: false } });
  assert.equal(saved.data.prefs.liveRacing, false);
  const afterSave = await call(ann, "/api/alerts/prefs");
  assert.equal(afterSave.data.prefs.liveRacing, false);
  const other = await call(ben, "/api/alerts/prefs");
  assert.equal(other.data.prefs.liveRacing, true);

  const racing = await call(ann, "/api/my-racing/preferences");
  assert.equal(racing.status, 200);
  assert.equal(racing.data.preferences.entry_alerts, true);
  const patched = await call(ann, "/api/my-racing/preferences", {
    method: "PATCH",
    body: { entry_alerts: false, workout_alerts: true, result_alerts: true, email_enabled: true },
  });
  assert.equal(patched.status, 200);
  const racingAfter = await call(ann, "/api/my-racing/preferences");
  assert.equal(racingAfter.data.preferences.entry_alerts, false);
  const racingOther = await call(ben, "/api/my-racing/preferences");
  assert.equal(racingOther.data.preferences.entry_alerts, true);
});

test("admin racing, accounts, and care queues keep their shapes and staff checks", async () => {
  dropAdminReadCache();
  assert.equal((await call(null, "/api/admin/racing/tracks")).status, 401);
  assert.equal((await call(ann, "/api/admin/racing/tracks")).status, 403);
  assert.equal((await call(ann, "/api/admin/accounts")).status, 403);
  assert.equal((await call(ann, "/api/admin/care/evidence")).status, 403);
  assert.equal((await call(ann, "/api/admin/breeding-report-agents?status=pending")).status, 403);

  const track = await call(staff, "/api/admin/racing/tracks", {
    body: { code: "C4", name: "Chunk Four Downs", country: "US" },
  });
  assert.equal(track.status, 201);
  const tracks = await call(staff, "/api/admin/racing/tracks");
  assert.equal(tracks.status, 200);
  assert.ok(tracks.data.tracks.some((row) => row.code === "C4"));

  const day = await call(staff, "/api/admin/racing/days", {
    body: { trackId: track.data.track.id, date: "2099-06-01" },
  });
  assert.equal(day.status, 201);
  const days = await call(staff, "/api/admin/racing/days?from=2099-05-01&to=2099-07-01");
  assert.equal(days.status, 200);
  const listed = days.data.days.find((row) => row.id === day.data.day.id);
  assert.ok(listed);
  assert.equal(listed.races, 0);
  assert.equal(listed.official, 0);
  assert.equal(listed.runners, 0);
  assert.equal(listed.track.code, "C4");

  const accounts = await call(staff, "/api/admin/accounts");
  assert.equal(accounts.status, 200);
  const benRow = accounts.data.accounts.find((row) => row.id === ben);
  assert.equal(benRow.mfaEnabled, true);
  assert.equal(accounts.data.accounts.find((row) => row.id === ann).mfaEnabled, false);

  const evidence = await call(staff, "/api/admin/care/evidence");
  assert.equal(evidence.status, 200);
  assert.ok(Array.isArray(evidence.data.evidence));
  const agents = await call(staff, "/api/admin/breeding-report-agents?status=pending");
  assert.equal(agents.status, 200);
  assert.ok(Array.isArray(agents.data.agents));
  const stables = await call(staff, "/api/admin/stables");
  assert.equal(stables.status, 200);
  assert.ok(Array.isArray(stables.data.stables));
});
