const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-placeholder";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.STAYBLZ_PROXY_SECRET = "signup-instant-test-proxy-secret-32b";
const { app } = require("../dist/app");
const { identity } = require("../dist/lib/identity");
const { supabase } = require("../dist/lib/supabase");
const { accountStore } = require("../dist/lib/accounts");
const { memberAlertsSettled } = require("../dist/lib/memberAlerts");

let server, origin, visitor = 0;
const originalStore = { ...accountStore };
const accountRow = (id, extra = {}) => ({
  id,
  email: "new@example.test",
  first_name: "Maya",
  last_name: "Chen",
  country: "PH",
  racing_role: "fan",
  platform_role: "customer",
  acting_role: null,
  status: "active",
  status_reason: "",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
  ...extra,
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
  delete process.env.STAYBLZ_PROXY_SECRET;
  return new Promise((resolve) => server.close(resolve));
});

const member = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "new@example.test",
  email_confirmed_at: "2026-12-25T00:00:00Z",
  identities: [{ id: "email", provider: "email" }],
  app_metadata: {},
  user_metadata: { first_name: "Maya", last_name: "Chen" },
};
const session = {
  access_token: "test-access-token",
  refresh_token: "test-refresh-token",
  expires_in: 3600,
};
const signup = {
  firstName: "Maya",
  lastName: "Chen",
  email: "new@example.test",
  password: "TestOnlyPassword123",
  confirmPassword: "TestOnlyPassword123",
  acceptTerms: true,
  ageConfirmed: true,
  termsVersion: "2026-11-10",
};
const post = (body) => ({
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Stayblz-Proxy": process.env.STAYBLZ_PROXY_SECRET,
    "X-Forwarded-For": `203.0.113.${++visitor}`,
  },
  body: JSON.stringify(body),
});
const pendingSignup = {
  ok: true,
  requiresVerification: true,
  message:
    "We sent a verification link to your email. Open it to finish creating your account.",
};

function mockClient(auth) {
  const original = identity.client;
  identity.client = () => ({ auth });
  return () => {
    identity.client = original;
  };
}

function authCookies(response) {
  return response.headers
    .getSetCookie()
    .filter((c) => /^stayblz_(access|refresh)=/.test(c) && !c.includes("1970"));
}

test("instant signup starts a cookie session and returns the login user shape", async () => {
  const restore = mockClient({
    signUp: async () => ({ data: { user: member, session }, error: null }),
    signInWithPassword: async () => ({
      data: { user: member, session },
      error: null,
    }),
  });
  const originalRpc = supabase.rpc;
  const alerts = [];
  supabase.rpc = async (name, args) => {
    alerts.push({ name, args });
    return { data: { alerts: [], targets: [] }, error: null };
  };
  try {
    const signedUp = await fetch(origin + "/api/auth/signup", post(signup));
    assert.equal(signedUp.status, 200);
    const created = await signedUp.json();
    assert.equal(created.requiresVerification, false);
    assert.equal(created.ok, undefined);
    assert.equal(created.token, undefined);
    assert.equal(created.session, undefined);
    assert.equal(authCookies(signedUp).length, 2);
    assert.ok(authCookies(signedUp).every((c) => c.includes("HttpOnly")));

    await memberAlertsSettled();
    const joined = alerts.filter((call) => call.name === "member_joined_alert");
    assert.equal(joined.length, 1);
    assert.equal(joined[0].args.p_account, member.id);

    const loggedIn = await fetch(
      origin + "/api/auth/login",
      post({ username: member.email, password: "unused" }),
    );
    assert.equal(loggedIn.status, 200);
    const loginBody = await loggedIn.json();
    assert.deepEqual(Object.keys(created.user).sort(), Object.keys(loginBody.user).sort());
    assert.equal(created.user.id, loginBody.user.id);
    assert.equal(created.user.emailVerified, true);
    assert.equal(created.user.role, "member");
  } finally {
    restore();
    supabase.rpc = originalRpc;
  }
});

test("legacy confirmation signup still answers 202 and never sets cookies", async () => {
  const restore = mockClient({
    signUp: async () => ({
      data: {
        user: { ...member, email_confirmed_at: null, identities: [{ id: "email" }] },
        session: null,
      },
      error: null,
    }),
  });
  try {
    const r = await fetch(
      origin + "/api/auth/signup",
      post({ ...signup, email: "legacy@example.test" }),
    );
    assert.equal(r.status, 202);
    assert.deepEqual(await r.json(), pendingSignup);
    assert.equal(authCookies(r).length, 0);
  } finally {
    restore();
  }
});

test("duplicate email stays a generic 202 and never starts a session", async () => {
  for (const result of [
    { data: { user: null, session: null }, error: { code: "user_already_exists" } },
    { data: { user: null, session: null }, error: { code: "email_exists" } },
    {
      data: {
        user: { ...member, identities: [] },
        session: null,
      },
      error: null,
    },
    {
      data: {
        user: { ...member, identities: [] },
        session,
      },
      error: null,
    },
  ]) {
    const restore = mockClient({
      signUp: async () => result,
    });
    try {
      const r = await fetch(
        origin + "/api/auth/signup",
        post({
          ...signup,
          email: `taken-${result.error?.code ?? "obfuscated"}@example.test`,
        }),
      );
      assert.equal(r.status, 202, JSON.stringify(result.error ?? "obfuscated"));
      const body = await r.json();
      assert.deepEqual(body, pendingSignup);
      assert.equal(body.user, undefined);
      assert.equal(authCookies(r).length, 0);
      assert.doesNotMatch(JSON.stringify(body), /already|taken|exists/i);
    } finally {
      restore();
    }
  }
});

test("an unconfirmed session never signs the new account in", async () => {
  const restore = mockClient({
    signUp: async () => ({
      data: {
        user: { ...member, email_confirmed_at: null },
        session,
      },
      error: null,
    }),
  });
  try {
    const r = await fetch(
      origin + "/api/auth/signup",
      post({ ...signup, email: "unconfirmed@example.test" }),
    );
    assert.equal(r.status, 202);
    assert.deepEqual(await r.json(), pendingSignup);
    assert.equal(authCookies(r).length, 0);
  } finally {
    restore();
  }
});
