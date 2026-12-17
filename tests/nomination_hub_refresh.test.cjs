const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
process.env.FEATURE_NOMINATIONS_HUB = "on";
process.env.NOMINATIONS_HUB_REFRESH = "on";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const hub = require("../dist/lib/nominationHub");
const refresh = require("../dist/lib/nominationHubRefresh");

const owner = "a2222222-2222-4222-8222-222222222222";
const adminId = "a3333333-3333-4333-8333-333333333333";
let server;
let origin;
let memberToken;
let adminToken;

before(async () => {
  const database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [owner, "owner@example.test", adminId, "admin@example.test"]);
  await database.db.query("select public.ensure_account($1)", [owner]);
  await database.db.query("select public.ensure_account($1)", [adminId]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  memberToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  adminToken = auth.createSession({ id: adminId, username: "admin@example.test", displayName: "Admin", role: "admin", email: "admin@example.test" });
  refresh.setHubRefreshPace(0);
  refresh.useHubUrlCheck(async (url) => ({ status: 200, finalUrl: url }));
});

after(() => {
  auth.destroySession(memberToken);
  auth.destroySession(adminToken);
  refresh.useHubUrlCheck(null);
  return new Promise((resolve) => server.close(resolve));
});

async function get(path, token) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token } });
  const body = await response.json();
  return { status: response.status, body };
}

test("the refresh is Monday and Thursday at 3:00 AM America/Denver", () => {
  assert.equal(refresh.REFRESH_ZONE, "America/Denver");
  assert.equal(refresh.REFRESH_HOUR, 3);
  const monday = refresh.atDenver(2026, 12, 14, 3, 0);
  assert.equal(new Date(monday).toISOString(), "2026-12-14T10:00:00.000Z");
  assert.equal(refresh.refreshSlot(monday), "2026-12-14");
  assert.equal(refresh.refreshSlot(refresh.atDenver(2026, 12, 14, 3, 20)), "2026-12-14");
  assert.equal(refresh.refreshSlot(refresh.atDenver(2026, 12, 17, 3, 0)), "2026-12-17");
  assert.equal(refresh.refreshSlot(refresh.atDenver(2026, 12, 16, 3, 0)), null);
  assert.equal(refresh.refreshSlot(refresh.atDenver(2026, 12, 14, 4, 0)), null);
  assert.equal(refresh.refreshSlot(refresh.atDenver(2026, 12, 14, 3, 45)), null);
  assert.equal(refresh.nextRefreshAt(refresh.atDenver(2026, 12, 14, 2, 0)), "2026-12-14T10:00:00.000Z");
  assert.equal(refresh.nextRefreshAt(monday), "2026-12-17T10:00:00.000Z");
  assert.equal(refresh.startHubRefresh(), false);
});

test("both flags must be exactly on, a failed fetch keeps the last value, and a change is logged", async () => {
  const churchill = hub.hubTracks.find((row) => row.id === "churchill-downs");
  const alamitos = hub.hubTracks.find((row) => row.id === "los-alamitos");
  const canterbury = hub.hubTracks.find((row) => row.id === "canterbury-park");

  process.env.NOMINATIONS_HUB_REFRESH = "ON";
  assert.equal((await refresh.runHubRefresh({ slot: "flag-off" })).reason, "off");
  process.env.FEATURE_NOMINATIONS_HUB = "off";
  process.env.NOMINATIONS_HUB_REFRESH = "on";
  assert.equal((await refresh.runHubRefresh({ slot: "hub-off" })).reason, "off");
  process.env.FEATURE_NOMINATIONS_HUB = "on";

  refresh.useHubUrlCheck(async (url) => (url === churchill.website ? { status: 500 } : { status: 200, finalUrl: url }));
  assert.equal((await refresh.runHubRefresh({ slot: "keep-1" })).ran, true);
  assert.equal((await get("/api/nominations/tracks/churchill-downs", memberToken)).body.track.website, churchill.website);
  let status = await get("/api/nominations/tracks/refresh-status", adminToken);
  assert.equal(status.status, 200);
  assert.equal(status.body.changes.some((row) => row.trackId === "churchill-downs" && row.field === "website"), false);
  assert.equal((await get("/api/nominations/tracks/refresh-status", memberToken)).status, 403);

  refresh.useHubUrlCheck(async (url) => (url === alamitos.website ? { status: 404 } : { status: 200, finalUrl: url }));
  await refresh.runHubRefresh({ slot: "miss-1" });
  assert.equal((await get("/api/nominations/tracks/los-alamitos", memberToken)).body.track.website, alamitos.website);
  await refresh.runHubRefresh({ slot: "miss-2" });
  assert.equal((await get("/api/nominations/tracks/los-alamitos", memberToken)).body.track.website, null);
  status = await get("/api/nominations/tracks/refresh-status", adminToken);
  const hidden = status.body.changes.find((row) => row.trackId === "los-alamitos" && row.field === "website");
  assert.equal(hidden.oldValue, alamitos.website);
  assert.equal(hidden.newValue, null);
  assert.ok(hidden.changedAt);

  const moved = "https://www.canterburypark.com/racing";
  refresh.useHubUrlCheck(async (url) => (url === canterbury.website ? { status: 200, finalUrl: moved } : { status: 200, finalUrl: url }));
  await refresh.runHubRefresh({ slot: "move-1" });
  assert.equal((await get("/api/nominations/tracks/canterbury-park", memberToken)).body.track.website, moved);
  status = await get("/api/nominations/tracks/refresh-status", adminToken);
  const change = status.body.changes.find((row) => row.trackId === "canterbury-park" && row.field === "website");
  assert.equal(change.oldValue, canterbury.website);
  assert.equal(change.newValue, moved);
  assert.equal(status.body.enabled, true);
  assert.equal(status.body.schedule, "Monday and Thursday at 3:00 AM America/Denver");
  assert.equal(status.body.lastRun.slot, "move-1");
  assert.equal((await refresh.runHubRefresh({ slot: "move-1" })).reason, "running");
});
