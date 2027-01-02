// Login-response parsing for the live AI Fill smoke script. No network and no secrets.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { cookieHeader, cookieJar, loginSession, responseShape, signedInUser } = require("../scripts/ai-fill-live-smoke.cjs");

test("production login keeps the HttpOnly session cookies and does not need a JSON token", () => {
  const session = loginSession(
    200,
    { user: { id: "user-1", email: "smoke@example.test" } },
    [
      "stayblz_access=access-token-value; Path=/api; HttpOnly; Secure; SameSite=Lax",
      "stayblz_refresh=refresh-token-value; Path=/api/auth; HttpOnly",
    ],
  );
  assert.equal(session.ok, true);
  assert.equal(session.token, null);
  assert.equal(session.user.id, "user-1");
  assert.equal(session.jar.stayblz_access, "access-token-value");
  assert.equal(session.jar.stayblz_refresh, "refresh-token-value");
  assert.equal(cookieHeader(session.jar), "stayblz_access=access-token-value; stayblz_refresh=refresh-token-value");
  assert.deepEqual(session.shape.cookies, ["stayblz_access", "stayblz_refresh"]);
  assert.equal(session.shape.body.hasToken, false);
  assert.deepEqual(session.shape.body.keys, ["user"]);
  assert.equal(JSON.stringify(session.shape).includes("access-token-value"), false);
  assert.equal(JSON.stringify(session.shape).includes("refresh-token-value"), false);
});

test("demo login still accepts a JSON token", () => {
  const session = loginSession(200, { token: "demo-session", user: { id: "u1" } }, []);
  assert.equal(session.ok, true);
  assert.equal(session.token, "demo-session");
});

test("HTTP 200 with a user but no session cookie is a failed login", () => {
  const session = loginSession(200, { user: { id: "user-1" } }, []);
  assert.equal(session.ok, false);
  assert.equal(session.token, null);
  assert.deepEqual(session.jar, {});
});

test("signed-out /api/auth/me or /session body is not treated as signed in", () => {
  assert.equal(signedInUser({ user: null }), null);
  assert.equal(signedInUser({ user: { id: "user-1" } }).id, "user-1");
  assert.equal(signedInUser({}), null);
});

test("login error shape keeps the message and drops secrets", () => {
  const shape = responseShape({ error: "Incorrect credentials or email not verified.", token: "should-not-leak" });
  assert.equal(shape.error, "Incorrect credentials or email not verified.");
  assert.equal(shape.hasToken, true);
  assert.equal(JSON.stringify(shape).includes("should-not-leak"), false);
  assert.equal(cookieJar(["stayblz_access=abc; Path=/api"]).stayblz_access, "abc");
});
