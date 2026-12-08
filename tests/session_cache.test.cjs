// Checked sign-ins are remembered for a few seconds (lib/sessionCache.ts) so a request doesn't wait for two
// trips to the database before it starts. These tests hold the promises that make that safe: one check per
// burst, and an immediate fresh check after log out, a suspension, or the person's own account changes.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";
process.env.AUTH_CACHE_SECONDS = "30";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { identity } = require("../dist/lib/identity");
const cache = require("../dist/lib/sessionCache");
const { installDatabase } = require("./support/pgrest.cjs");

const member = "11111111-1111-4111-8111-111111111111",
  boss = "33333333-3333-4333-8333-333333333333";
const providerUsers = new Map();
const originals = {};
let database, db, server, origin, checks;

const token = (id, extra = {}) => "h." + Buffer.from(JSON.stringify({ sub: id, aal: "aal1", ...extra })).toString("base64url") + ".s";
const subject = (value) => JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString()).sub;
async function call(id, path, { body, method, extra } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", Cookie: "stayblz_access=" + token(id, extra) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [[member, "member@example.test"], [boss, "boss@example.test"]]) {
    await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)", [id, email, JSON.stringify({ first_name: "Pat", last_name: "Person" })]);
    providerUsers.set(id, { id, email, email_confirmed_at: "2026-11-01T00:00:00Z", app_metadata: {}, user_metadata: {}, factors: [] });
  }
  await db.query("select public.set_platform_role('boss@example.test','superadmin')");
  originals.user = identity.user;
  originals.updateUserById = supabase.auth.admin.updateUserById;
  originals.signOut = supabase.auth.admin.signOut;
  identity.user = async (value) => {
    checks++;
    const user = providerUsers.get(subject(value));
    return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 401 } };
  };
  supabase.auth.admin.updateUserById = async () => ({ data: { user: {} }, error: null });
  supabase.auth.admin.signOut = async () => ({ data: null, error: null });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  identity.user = originals.user;
  supabase.auth.admin.updateUserById = originals.updateUserById;
  supabase.auth.admin.signOut = originals.signOut;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});
beforeEach(() => {
  cache.clearSessionCache();
  checks = 0;
});

test("a burst of requests checks the sign-in once; the next ones use the remembered answer", async () => {
  const burst = await Promise.all(Array.from({ length: 6 }, () => call(member, "/api/auth/me")));
  assert.deepEqual(burst.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
  assert.equal(checks, 1, "six requests at once share one check");
  assert.equal((await call(member, "/api/auth/me")).status, 200);
  assert.equal((await call(member, "/api/notifications/settings")).status, 200);
  assert.equal(checks, 1);
  // Another person's token is its own entry.
  assert.equal((await call(boss, "/api/auth/me")).data.user.platformRole, "superadmin");
  assert.equal(checks, 2);
});

test("a refused sign-in is never remembered", async () => {
  const unknown = "99999999-9999-4999-8999-999999999999";
  assert.equal((await call(unknown, "/api/auth/me")).status, 401);
  assert.equal((await call(unknown, "/api/auth/me")).status, 401);
  assert.equal(checks, 2);
  assert.equal(cache.sessionCacheSize(), 0);
});

test("a suspension from the admin page applies on that person's very next request", async () => {
  assert.equal((await call(member, "/api/auth/me")).status, 200);
  const done = await call(boss, `/api/admin/accounts/${member}/status`, { method: "POST", body: { status: "suspended", reason: "test" } });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const refused = await call(member, "/api/auth/me");
  assert.equal(refused.status, 403);
  assert.equal(refused.data.code, "account_suspended");
  // A suspended account is checked every time (never remembered), so lifting it is immediate too.
  assert.equal((await call(boss, `/api/admin/accounts/${member}/status`, { method: "POST", body: { status: "active" } })).status, 200);
  assert.equal((await call(member, "/api/auth/me")).status, 200);
});

test("a person's own account changes are read fresh at once", async () => {
  assert.equal((await call(member, "/api/auth/me")).data.user.preferences.updatesPopup, true);
  const saved = await call(member, "/api/auth/preferences", { method: "PATCH", body: { updatesPopup: false } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const before = checks;
  assert.equal((await call(member, "/api/auth/me")).data.user.preferences.updatesPopup, false);
  assert.equal(checks, before + 1, "the change dropped the remembered answer");
});

test("logging out drops this device; 'everywhere' drops every device", async () => {
  assert.equal((await call(member, "/api/auth/me")).status, 200);
  assert.equal((await call(member, "/api/auth/me", { extra: { device: 2 } })).status, 200);
  assert.equal(cache.sessionCacheSize(), 2);
  assert.equal((await call(member, "/api/auth/logout", { body: {} })).status, 200);
  assert.equal(cache.sessionCacheSize(), 1, "only this device's entry went");
  assert.equal((await call(member, "/api/auth/logout", { body: { everywhere: true }, extra: { device: 2 } })).status, 200);
  assert.equal(cache.sessionCacheSize(), 0);
});

test("never remembered past the token's own end, and off when AUTH_CACHE_SECONDS is 0", async () => {
  const soon = Math.floor(Date.now() / 1000) - 5;
  assert.equal((await call(member, "/api/auth/me", { extra: { exp: soon } })).status, 200);
  assert.equal(cache.sessionCacheSize(), 0, "an already-ending token isn't kept");
  process.env.AUTH_CACHE_SECONDS = "0";
  try {
    await call(member, "/api/auth/me");
    await call(member, "/api/auth/me");
    assert.equal(checks, 3);
    assert.equal(cache.cacheSeconds(), 0);
  } finally {
    process.env.AUTH_CACHE_SECONDS = "30";
  }
  process.env.AUTH_CACHE_SECONDS = "9999";
  assert.equal(cache.cacheSeconds(), 120, "capped at two minutes");
  process.env.AUTH_CACHE_SECONDS = "30";
});
