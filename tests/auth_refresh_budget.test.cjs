// SB-078: an expired session must not wait for supabase-js's ~25 s refresh retry loop.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-placeholder";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";
const { app } = require("../dist/app");
const { identity } = require("../dist/lib/identity");
const { accountStore } = require("../dist/lib/accounts");
const { clearRefreshGraceCache, REFRESH_WAIT_MS } = require("../dist/routes/auth");

let server, origin;
const originalStore = { ...accountStore };
const member = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "member@example.test",
  email_confirmed_at: "2026-11-01T00:00:00Z",
  app_metadata: {},
  user_metadata: { first_name: "Maya", last_name: "Chen" },
};
const rotated = { access_token: "rotated-access-token", refresh_token: "rotated-refresh-token", expires_in: 3600 };

before(async () => {
  accountStore.load = async (id) => ({
    id, email: "member@example.test", first_name: "Maya", last_name: "Chen", country: "PH",
    racing_role: "trainer", platform_role: "customer", acting_role: null, status: "active",
    status_reason: "", created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z",
  });
  accountStore.record = async () => {};
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(() => {
  Object.assign(accountStore, originalStore);
  return new Promise((resolve) => server.close(resolve));
});
beforeEach(() => clearRefreshGraceCache());

function mockClient(auth) {
  const original = identity.client;
  identity.client = () => ({ auth });
  return () => { identity.client = original; };
}
const post = (path, token) =>
  fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json", Cookie: "stayblz_refresh=" + token }, body: "{}" });
const cleared = (response) => response.headers.getSetCookie().some((c) => c.includes("Expires=Thu, 01 Jan 1970"));

test("a renewal stuck in provider retries answers 503 within the budget and keeps the cookies", async () => {
  let calls = 0;
  const restore = mockClient({ refreshSession: () => { calls += 1; return new Promise(() => undefined); } });
  try {
    for (const path of ["/api/auth/session", "/api/auth/refresh"]) {
      const started = Date.now();
      const response = await post(path, "stuck-" + path.slice(10));
      const took = Date.now() - started;
      assert.equal(response.status, 503, path);
      assert.equal(cleared(response), false, path + " cleared the session cookies");
      assert.ok(took >= REFRESH_WAIT_MS - 50 && took < REFRESH_WAIT_MS + 1500, path + " took " + took + " ms");
    }
    assert.equal(calls, 2);
  } finally {
    restore();
  }
});

test("a retry joins the renewal still running and gets the session once it finishes", async () => {
  let calls = 0;
  let finish;
  const restore = mockClient({
    refreshSession: () => { calls += 1; return new Promise((resolve) => { finish = resolve; }); },
  });
  try {
    const first = await post("/api/auth/session", "slow-refresh-token");
    assert.equal(first.status, 503);
    const retry = post("/api/auth/session", "slow-refresh-token");
    await new Promise((resolve) => setTimeout(resolve, 50));
    finish({ data: { user: member, session: rotated }, error: null });
    const response = await retry;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).user.id, member.id);
    assert.equal(calls, 1, "the retry started a second rotation");
    // Later use of the old token is served from the rotation grace, still one provider call.
    const again = await post("/api/auth/refresh", "slow-refresh-token");
    assert.equal(again.status, 200);
    assert.equal(calls, 1);
  } finally {
    restore();
  }
});

test("an expired refresh token still signs out promptly", async () => {
  const restore = mockClient({ refreshSession: async () => ({ data: {}, error: { message: "invalid_grant", status: 400 } }) });
  try {
    const started = Date.now();
    const session = await post("/api/auth/session", "expired-refresh-token");
    assert.equal(session.status, 200);
    assert.equal((await session.json()).user, null);
    const refresh = await post("/api/auth/refresh", "expired-refresh-token-2");
    assert.equal(refresh.status, 401);
    assert.ok(Date.now() - started < 1000);
  } finally {
    restore();
  }
});
