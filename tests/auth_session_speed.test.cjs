// POST /api/auth/session: cache, coalescing, parallel account read, and invalidation.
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
const { clearAuthCooldown } = require("../dist/middleware/auth");
const { installDatabase } = require("./support/pgrest.cjs");

const member = "11111111-1111-4111-8111-111111111111";
const providerUsers = new Map();
const originals = {};
let database, db, server, origin, checks, accountReads, ensureCalls;

const token = (id, extra = {}) =>
  "h." + Buffer.from(JSON.stringify({ sub: id, aal: "aal1", ...extra })).toString("base64url") + ".s";
const subject = (value) => JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString()).sub;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function session(id, extra) {
  const started = Date.now();
  const response = await fetch(origin + "/api/auth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: "stayblz_access=" + token(id, extra) },
    body: "{}",
  });
  return { status: response.status, data: await response.json().catch(() => null), ms: Date.now() - started };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)", [
    member,
    "member@example.test",
    JSON.stringify({ first_name: "Pat", last_name: "Person" }),
  ]);
  providerUsers.set(member, {
    id: member,
    email: "member@example.test",
    email_confirmed_at: "2026-11-01T00:00:00Z",
    app_metadata: {},
    user_metadata: {},
    factors: [],
  });
  originals.user = identity.user;
  originals.from = supabase.from.bind(supabase);
  originals.rpc = supabase.rpc.bind(supabase);
  originals.signOut = supabase.auth.admin.signOut;
  identity.user = async (value) => {
    checks++;
    const user = providerUsers.get(subject(value));
    return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 401 } };
  };
  supabase.auth.admin.signOut = async () => ({ data: null, error: null });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  identity.user = originals.user;
  supabase.from = originals.from;
  supabase.rpc = originals.rpc;
  supabase.auth.admin.signOut = originals.signOut;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});
beforeEach(() => {
  cache.clearSessionCache();
  clearAuthCooldown();
  checks = 0;
  accountReads = 0;
  ensureCalls = 0;
  supabase.from = originals.from;
  supabase.rpc = originals.rpc;
  identity.user = async (value) => {
    checks++;
    const user = providerUsers.get(subject(value));
    return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 401 } };
  };
});

test("warm and concurrent /api/auth/session checks reuse one provider round trip and stay under 200ms", async () => {
  const first = await session(member);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.user.id, member);
  assert.equal(checks, 1);
  const warm = await session(member);
  assert.equal(warm.status, 200);
  assert.equal(warm.data.user.id, member);
  assert.equal(checks, 1, "warm session uses the remembered check");
  assert.ok(warm.ms < 200, `warm session ${warm.ms}ms`);
  const burst = await Promise.all(Array.from({ length: 6 }, () => session(member)));
  assert.deepEqual(burst.map((row) => row.status), [200, 200, 200, 200, 200, 200]);
  assert.equal(checks, 1, "concurrent warm sessions share the remembered answer");
  assert.ok(burst.every((row) => row.ms < 200), burst.map((row) => row.ms).join(","));
});

test("a cache miss reads the account beside the provider check, not after it", async () => {
  identity.user = async (value) => {
    checks++;
    await wait(80);
    const user = providerUsers.get(subject(value));
    return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 401 } };
  };
  supabase.from = (table) => {
    const query = originals.from(table);
    if (table !== "accounts") return query;
    const execute = query.execute.bind(query);
    query.execute = async () => {
      accountReads++;
      await wait(80);
      return execute();
    };
    return query;
  };
  const cold = await session(member);
  assert.equal(cold.status, 200, JSON.stringify(cold.data));
  assert.equal(checks, 1);
  assert.ok(accountReads >= 1);
  assert.ok(cold.ms < 150, `parallel session miss ${cold.ms}ms`);
});

test("a failed account read does not start a second ensure_account trip", async () => {
  supabase.from = (table) => {
    if (table !== "accounts") return originals.from(table);
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      maybeSingle() {
        accountReads++;
        return Promise.resolve({ data: null, error: { message: "statement timeout", code: "57014" } });
      },
    };
    return chain;
  };
  supabase.rpc = async (name, args) => {
    if (name === "ensure_account") ensureCalls++;
    return originals.rpc(name, args);
  };
  const failed = await session(member);
  assert.equal(failed.status, 503);
  assert.equal(ensureCalls, 0, "a timed-out read is not treated as a missing account");
  assert.ok(accountReads >= 1);
});

test("logout drops the remembered session so the next check is fresh", async () => {
  assert.equal((await session(member)).status, 200);
  assert.equal(cache.sessionCacheSize(), 1);
  const loggedOut = await fetch(origin + "/api/auth/logout", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: "stayblz_access=" + token(member) },
    body: "{}",
  });
  assert.equal(loggedOut.status, 200);
  assert.equal(cache.sessionCacheSize(), 0);
  const before = checks;
  assert.equal((await session(member)).status, 200);
  assert.equal(checks, before + 1, "logout forced a fresh check");
});
