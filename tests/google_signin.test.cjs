const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRONTEND_URL = "http://localhost:5173";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { identity } = require("../dist/lib/identity");
const { googleTokens, GoogleAuthError } = require("../dist/lib/googleAuth");
const { authUsers, providerSession, AuthFlowError } = require("../dist/lib/providerSession");
const { TERMS_VERSION } = require("../dist/lib/profileInput");

const memberId = "11111111-1111-4111-8111-111111111111";
const freshId = "44444444-4444-4444-8444-444444444444";
const suspendedId = "55555555-5555-4555-8555-555555555555";
const createdId = "33333333-3333-4333-8333-333333333333";
const clientId = "test-client.apps.googleusercontent.com";
const secret = "test-client-secret-value";

let database;
let server;
let origin;
const originals = {};

const post = (body, headers = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

function user(id, email, extra = {}) {
  return {
    id,
    email,
    email_confirmed_at: "2026-12-18T00:00:00Z",
    app_metadata: {},
    user_metadata: {},
    factors: [],
    ...extra,
  };
}

const directory = new Map([
  ["member@example.test", user(memberId, "member@example.test")],
  ["fresh@example.test", user(freshId, "fresh@example.test", { email_confirmed_at: null })],
  ["suspended@example.test", user(suspendedId, "suspended@example.test")],
]);

describe("google sign-in", { concurrency: 1 }, () => {
  before(async () => {
    database = await installDatabase(supabase);
    await database.db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4), ($5, $6)", [
      memberId, "member@example.test", freshId, "fresh@example.test", suspendedId, "suspended@example.test",
    ]);
    await database.db.query("update accounts set status = 'suspended' where id = $1", [suspendedId]);
    originals.verify = googleTokens.verify;
    originals.exchange = googleTokens.exchangeCode;
    originals.find = authUsers.findByEmail;
    originals.get = authUsers.getById;
    originals.create = authUsers.create;
    originals.confirm = authUsers.confirmUnverified;
    originals.open = providerSession.open;
    originals.client = identity.client;
    authUsers.getById = async (id) => [...directory.values()].find((row) => row.id === id) ?? null;
    authUsers.findByEmail = async (email) => directory.get(email) ?? null;
    authUsers.confirmUnverified = async (id) => {
      confirmed.push(id);
      const row = [...directory.values()].find((item) => item.id === id);
      if (row) row.email_confirmed_at = "2026-12-18T00:00:00Z";
    };
    authUsers.create = async (email, metadata) => {
      created.push({ email, metadata });
      await database.db.query(
        "insert into auth.users(id, email, raw_user_meta_data) values ($1, $2, $3::jsonb)",
        [createdId, email, JSON.stringify(metadata)],
      );
      const row = user(createdId, email, { user_metadata: metadata });
      directory.set(email, row);
      return row;
    };
    providerSession.open = async (email, expectedUserId) => {
      opened.push({ email, expectedUserId });
      return {
        user: user(expectedUserId, email),
        session: { access_token: "e30.e30.e30", refresh_token: "refresh-token", expires_in: 3600 },
      };
    };
    googleTokens.verify = async (token) => {
      if (!issued.has(token)) throw new GoogleAuthError("invalid");
      return issued.get(token);
    };
    googleTokens.exchangeCode = async (input) => {
      exchanged.push(input);
      return "exchanged-token";
    };
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    googleTokens.verify = originals.verify;
    googleTokens.exchangeCode = originals.exchange;
    authUsers.findByEmail = originals.find;
    authUsers.getById = originals.get;
    authUsers.create = originals.create;
    authUsers.confirmUnverified = originals.confirm;
    providerSession.open = originals.open;
    identity.client = originals.client;
    process.env.FEATURE_GOOGLE_SIGNIN = "";
    process.env.GOOGLE_OAUTH_CLIENT_ID = "";
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "";
    process.env.FRONTEND_URL = "";
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  const issued = new Map();
  const created = [];
  const confirmed = [];
  const opened = [];
  const exchanged = [];

  function google(email, extra = {}, token = email) {
    issued.set(token, {
      sub: `sub-${email}`,
      email,
      emailVerified: true,
      givenName: "Ada",
      familyName: "Lovelace",
      name: "Ada Lovelace",
      ...extra,
    });
    return token;
  }

  async function call(body) {
    const response = await fetch(origin + "/api/auth/google", post(body));
    const data = await response.json();
    return { status: response.status, data, cookies: response.headers.getSetCookie() };
  }

  test("an existing account is found by its exact email", async () => {
    const found = await originals.find("member@example.test");
    assert.equal(found.id, memberId);
    const previous = authUsers.getById;
    authUsers.getById = async () => user(memberId, "other@example.test");
    try {
      await assert.rejects(
        () => originals.find("member@example.test"),
        (error) => error instanceof AuthFlowError && error.code === "unavailable",
      );
      await assert.rejects(
        () => originals.find("nobody@example.test"),
        (error) => error instanceof AuthFlowError && error.code === "unavailable",
      );
    } finally {
      authUsers.getById = previous;
    }
  });

  test("stays off until the flag is exactly on and a client id is set", async () => {
    process.env.FEATURE_GOOGLE_SIGNIN = "";
    process.env.GOOGLE_OAUTH_CLIENT_ID = clientId;
    assert.equal((await fetch(origin + "/api/auth/google/config")).status, 404);
    assert.equal((await call({ idToken: "ignored" })).status, 404);

    process.env.FEATURE_GOOGLE_SIGNIN = "ON";
    assert.equal((await call({ idToken: "ignored" })).status, 404);
    const flags = await (await fetch(origin + "/api/features")).json();
    assert.equal(flags.googleSignIn, false);
    assert.equal(flags.passkeys, false);

    process.env.FEATURE_GOOGLE_SIGNIN = "on";
    process.env.GOOGLE_OAUTH_CLIENT_ID = "";
    const unconfigured = await call({ idToken: "ignored" });
    assert.equal(unconfigured.status, 503);
    assert.equal(unconfigured.data.code, "google_not_configured");
    assert.equal((await fetch(origin + "/api/auth/google/config")).status, 503);

    process.env.GOOGLE_OAUTH_CLIENT_ID = `\n  ${clientId}  \n`;
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = secret;
    const config = await (await fetch(origin + "/api/auth/google/config")).json();
    assert.deepEqual(config, { enabled: true, clientId });
    assert.equal(config.clientId, config.clientId.trim());
    assert.equal(JSON.stringify(config).includes(secret), false);
    assert.equal((await (await fetch(origin + "/api/features")).json()).googleSignIn, true);
  });

  test("an unverified Google email does not link or create an account", async () => {
    const beforeLinks = (await database.db.query("select count(*)::int as n from account_google_links")).rows[0].n;
    const lookups = [];
    const original = authUsers.findByEmail;
    authUsers.findByEmail = async (email) => {
      lookups.push(email);
      return original(email);
    };
    try {
      google("member@example.test", { emailVerified: false }, "unverified");
      const result = await call({ idToken: "unverified" });
      assert.equal(result.status, 403);
      assert.equal(result.data.code, "google_email_unverified");
      assert.equal(result.cookies.length, 0);
      assert.deepEqual(lookups, []);
      assert.equal(created.length, 0);
      const after = (await database.db.query("select count(*)::int as n from account_google_links")).rows[0].n;
      assert.equal(after, beforeLinks);
    } finally {
      authUsers.findByEmail = original;
    }
  });

  test("a new verified Google account waits for the same terms and age confirmation as sign-up", async () => {
    google("new@example.test", { givenName: "", familyName: "", name: "" }, "new-noname");
    const missingName = await call({
      idToken: "new-noname",
      acceptTerms: true,
      ageConfirmed: true,
      termsVersion: TERMS_VERSION,
    });
    assert.equal(missingName.status, 409);
    assert.equal(missingName.data.code, "signup_required");
    assert.ok(missingName.data.needs.includes("firstName"));
    assert.equal(created.length, 0);

    google("fake-name@example.test", { givenName: "Hip", familyName: "Check", name: "Hip Check" }, "fake-name");
    const fakeName = await call({
      idToken: "fake-name",
      acceptTerms: true,
      ageConfirmed: true,
      termsVersion: TERMS_VERSION,
    });
    assert.equal(fakeName.status, 400);
    assert.equal(fakeName.data.code, "INVALID_PERSON_NAME");
    assert.equal(fakeName.data.error, "Please enter your real first and last name.");
    assert.equal(created.length, 0);

    google("new@example.test", {}, "new-token");
    const missingTerms = await call({ idToken: "new-token" });
    assert.equal(missingTerms.status, 409);
    assert.equal(missingTerms.data.code, "signup_required");
    assert.deepEqual(missingTerms.data.needs.sort(), ["acceptTerms", "ageConfirmed", "termsVersion"].sort());
    assert.equal(missingTerms.data.email, "new@example.test");
    assert.equal(missingTerms.data.firstName, "Ada");
    assert.equal(missingTerms.data.lastName, "Lovelace");
    assert.equal(missingTerms.cookies.length, 0);
    assert.equal(Object.hasOwn(missingTerms.data, "sub"), false);

    const permissions = await call({
      idToken: "new-token",
      acceptTerms: true,
      ageConfirmed: true,
      termsVersion: TERMS_VERSION,
      role: "superadmin",
    });
    assert.equal(permissions.status, 400);
    assert.equal(created.length, 0);

    const made = await call({
      idToken: "new-token",
      acceptTerms: true,
      ageConfirmed: true,
      termsVersion: TERMS_VERSION,
      marketingOptIn: true,
    });
    assert.equal(made.status, 200, JSON.stringify(made.data));
    assert.equal(made.data.created, true);
    assert.equal(made.data.googleLinked, true);
    assert.equal(made.data.user.email, "new@example.test");
    assert.equal(made.data.user.role, "member");
    assert.equal(made.cookies.some((cookie) => cookie.startsWith("stayblz_access=") && cookie.includes("HttpOnly")), true);
    assert.equal(JSON.stringify(made.data).includes("sub-new@example.test"), false);
    assert.equal(created.length, 1);
    assert.equal(created[0].metadata.terms_version, TERMS_VERSION);
    assert.equal(created[0].metadata.age_confirmed, true);
    assert.equal(created[0].metadata.marketing_opt_in, true);
    assert.equal(created[0].metadata.first_name, "Ada");
    assert.equal(created[0].metadata.role, undefined);
    const account = (await database.db.query("select first_name, last_name, terms_version, platform_role from accounts where id = $1", [createdId])).rows[0];
    assert.equal(account.first_name, "Ada");
    assert.equal(account.last_name, "Lovelace");
    assert.equal(account.terms_version, TERMS_VERSION);
    assert.equal(account.platform_role, "customer");
    const link = (await database.db.query("select account_id, email from account_google_links where google_sub = $1", ["sub-new@example.test"])).rows[0];
    assert.equal(link.account_id, createdId);
    assert.equal(link.email, "new@example.test");
  });

  test("a verified Google email links the existing account and leaves a confirmed password alone", async () => {
    const before = confirmed.length;
    google("member@example.test");
    const first = await call({ idToken: "member@example.test", remember: false });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.created, false);
    assert.equal(first.data.googleLinked, true);
    assert.equal(first.data.user.id, memberId);
    assert.equal(confirmed.length, before);
    const again = await call({ idToken: "member@example.test" });
    assert.equal(again.status, 200);
    assert.equal(again.data.googleLinked, false);
    assert.equal(again.data.created, false);
    const links = (await database.db.query("select count(*)::int as n from account_google_links where account_id = $1", [memberId])).rows[0].n;
    assert.equal(links, 1);
  });

  test("an unconfirmed sign-up keeps the account but loses the password that was set before Google verified the email", async () => {
    google("fresh@example.test");
    const result = await call({ idToken: "fresh@example.test" });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.created, false);
    assert.equal(result.data.googleLinked, true);
    assert.equal(result.data.user.id, freshId);
    assert.deepEqual(confirmed, [freshId]);
  });

  test("a suspended account is not signed in", async () => {
    const opens = opened.length;
    google("suspended@example.test");
    const result = await call({ idToken: "suspended@example.test" });
    assert.equal(result.status, 403);
    assert.equal(result.data.code, "account_suspended");
    assert.equal(result.cookies.some((cookie) => cookie.startsWith("stayblz_access=")), false);
    assert.equal(opened.length, opens);
  });

  test("an authorization code is checked as an ID token and a foreign redirect is refused", async () => {
    const evil = await call({ code: "auth-code-1", redirectUri: "https://evil.example/auth/google" });
    assert.equal(evil.status, 400);
    assert.equal(exchanged.length, 0);
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "";
    const incomplete = await call({ code: "auth-code-1", redirectUri: "http://localhost:5173/auth/google" });
    assert.equal(incomplete.status, 400);
    assert.equal(incomplete.data.code, "google_code_incomplete");
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = secret;
    google("member@example.test", {}, "exchanged-token");
    const ok = await call({
      code: "auth-code-1",
      redirectUri: "http://localhost:5173/auth/google",
      codeVerifier: "a".repeat(43),
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(exchanged[0].code, "auth-code-1");
    assert.equal(exchanged[0].redirectUri, "http://localhost:5173/auth/google");
    assert.equal(JSON.stringify(exchanged).includes(secret), false);
  });

  test("a missing migration answers 503 and does not create an account", async () => {
    const original = supabase.from;
    supabase.from = () => {
      const query = {
        select() { return query; },
        eq() { return query; },
        limit() {
          return Promise.resolve({ data: null, error: { code: "PGRST205", message: "Could not find the table public.account_google_links in the schema cache" } });
        },
        maybeSingle() {
          return Promise.resolve({ data: null, error: { code: "PGRST205", message: "Could not find the table public.account_google_links in the schema cache" } });
        },
      };
      return query;
    };
    try {
      const before = created.length;
      const result = await call({ idToken: "member@example.test" });
      assert.equal(result.status, 503);
      assert.equal(result.data.code, "google_unavailable");
      assert.equal(created.length, before);
    } finally {
      supabase.from = original;
    }
  });

  test("email and password sign-in still answers on its own route", async () => {
    identity.client = () => ({
      auth: {
        signInWithPassword: async () => ({ data: { user: null, session: null }, error: { code: "invalid_credentials", message: "bad" } }),
      },
    });
    const response = await fetch(origin + "/api/auth/login", post({ username: "member@example.test", password: "WrongPassword123" }));
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.code, undefined);
    assert.match(body.error, /email or password|credentials/i);
  });
});
