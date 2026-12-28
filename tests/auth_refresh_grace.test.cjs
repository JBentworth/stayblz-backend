// Refresh-token rotation grace: a lost 502/timeout retry reuses the new session.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-placeholder";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";
const { app } = require("../dist/app");
const { identity } = require("../dist/lib/identity");
const { accountStore } = require("../dist/lib/accounts");
const { clearRefreshGraceCache } = require("../dist/routes/auth");

let server, origin;
const originalStore = { ...accountStore };
const member = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "member@example.test",
  email_confirmed_at: "2026-11-01T00:00:00Z",
  app_metadata: {},
  user_metadata: { first_name: "Maya", last_name: "Chen" },
};
const rotated = {
  access_token: "rotated-access-token",
  refresh_token: "rotated-refresh-token",
  expires_in: 3600,
};
const accountRow = (id) => ({
  id,
  email: "member@example.test",
  first_name: "Maya",
  last_name: "Chen",
  country: "PH",
  racing_role: "trainer",
  platform_role: "customer",
  acting_role: null,
  status: "active",
  status_reason: "",
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
});

before(async () => {
  accountStore.load = async (id) => accountRow(id);
  accountStore.record = async () => {};
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(() => {
  Object.assign(accountStore, originalStore);
  return new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  clearRefreshGraceCache();
});

function mockClient(auth) {
  const original = identity.client;
  identity.client = () => ({ auth });
  return () => {
    identity.client = original;
  };
}

const refresh = (token) =>
  fetch(origin + "/api/auth/refresh", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: "stayblz_refresh=" + token,
    },
    body: "{}",
  });

const cleared = (response) =>
  response.headers.getSetCookie().length > 0 &&
  response.headers.getSetCookie().every((cookie) => cookie.includes("Expires=Thu, 01 Jan 1970"));

test("a retried refresh with the same old token reuses the rotated session", async () => {
  let calls = 0;
  const restore = mockClient({
    refreshSession: async ({ refresh_token }) => {
      calls += 1;
      if (refresh_token !== "old-refresh-token") {
        return { data: {}, error: { message: "invalid_grant", status: 400 } };
      }
      return { data: { user: member, session: rotated }, error: null };
    },
  });
  try {
    const first = await refresh("old-refresh-token");
    assert.equal(first.status, 200);
    assert.equal((await first.json()).user.id, member.id);
    const retry = await refresh("old-refresh-token");
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).user.id, member.id);
    assert.equal(calls, 1, "retry called the provider again");
    assert.equal(
      retry.headers.getSetCookie().filter((cookie) => /^stayblz_(access|refresh)=/.test(cookie) && !cookie.includes("1970")).length,
      2,
    );
    assert.equal(cleared(retry), false);
  } finally {
    restore();
  }
});

test("concurrent refreshes with the same old token share one rotation", async () => {
  let calls = 0;
  const restore = mockClient({
    refreshSession: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { data: { user: member, session: rotated }, error: null };
    },
  });
  try {
    const [first, second] = await Promise.all([
      refresh("old-refresh-token"),
      refresh("old-refresh-token"),
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal((await first.json()).user.id, member.id);
    assert.equal((await second.json()).user.id, member.id);
    assert.equal(calls, 1, "concurrent retries rotated twice");
    assert.equal(cleared(first), false);
    assert.equal(cleared(second), false);
  } finally {
    restore();
  }
});

test("a genuine invalid refresh token still signs out and clears the session", async () => {
  const restore = mockClient({
    refreshSession: async () => ({
      data: {},
      error: { message: "invalid_grant", status: 400 },
    }),
  });
  try {
    const response = await refresh("unknown-refresh-token");
    assert.equal(response.status, 401);
    assert.equal(cleared(response), true);
  } finally {
    restore();
  }
});
