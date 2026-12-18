const { test } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, createPublicKey, sign } = require("node:crypto");

const {
  GoogleAuthError,
  allowedGoogleRedirect,
  clearGoogleCertCache,
  exchangeGoogleCode,
  verifyGoogleIdToken,
} = require("../dist/lib/googleAuth");

const CLIENT = "test-client.apps.googleusercontent.com";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
jwk.kid = "test-key";
jwk.alg = "RS256";
jwk.use = "sig";

function jwt(payload, header = { alg: "RS256", typ: "JWT", kid: "test-key" }, key = privateKey) {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = sign("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedPayload}`), key).toString("base64url");
  return `${encodedHeader}.${encodedPayload}.${signature}`;
}

const now = Date.UTC(2026, 11, 18, 12, 0, 0);
const claims = (extra = {}) => ({
  iss: "https://accounts.google.com",
  aud: CLIENT,
  sub: "100000000000000000001",
  email: "Ada@Example.test",
  email_verified: true,
  given_name: "Ada",
  family_name: "Lovelace",
  name: "Ada Lovelace",
  picture: "https://example.test/face.jpg",
  iat: Math.floor(now / 1000),
  exp: Math.floor(now / 1000) + 3600,
  ...extra,
});

const loadCerts = async () => [jwk];

test("a Google ID token is accepted only with Google's signature, audience, and issuer", async () => {
  const identity = await verifyGoogleIdToken(jwt(claims()), {
    clientIds: [CLIENT],
    now,
    loadCerts,
  });
  assert.equal(identity.email, "ada@example.test");
  assert.equal(identity.emailVerified, true);
  assert.equal(identity.sub, "100000000000000000001");
  assert.equal(identity.givenName, "Ada");
  assert.equal(identity.familyName, "Lovelace");
  assert.equal(Object.hasOwn(identity, "picture"), false);

  const stringVerified = await verifyGoogleIdToken(jwt(claims({ email_verified: "true" })), {
    clientIds: [CLIENT],
    now,
    loadCerts,
  });
  assert.equal(stringVerified.emailVerified, true);

  const unverified = await verifyGoogleIdToken(jwt(claims({ email_verified: false })), {
    clientIds: [CLIENT],
    now,
    loadCerts,
  });
  assert.equal(unverified.emailVerified, false);
  const stringFalse = await verifyGoogleIdToken(jwt(claims({ email_verified: "false" })), {
    clientIds: [CLIENT],
    now,
    loadCerts,
  });
  assert.equal(stringFalse.emailVerified, false);
});

test("a bad Google token is rejected", async () => {
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const cases = [
    jwt(claims(), { alg: "none", kid: "test-key" }),
    jwt(claims(), { alg: "RS256", kid: "test-key" }, other.privateKey),
    jwt(claims({ aud: "someone-else.apps.googleusercontent.com" })),
    jwt(claims({ iss: "https://evil.example" })),
    jwt(claims({ exp: Math.floor(now / 1000) - 120 })),
    jwt(claims({ azp: "other-client.apps.googleusercontent.com" })),
    "not-a-token",
  ];
  for (const token of cases) {
    await assert.rejects(
      () => verifyGoogleIdToken(token, { clientIds: [CLIENT], now, loadCerts }),
      (error) => error instanceof GoogleAuthError && error.code === "invalid",
    );
  }
  await assert.rejects(
    () => verifyGoogleIdToken(jwt(claims()), { clientIds: [CLIENT], now, loadCerts, nonce: "expected-nonce" }),
    (error) => error instanceof GoogleAuthError && error.code === "invalid",
  );
  const withNonce = await verifyGoogleIdToken(jwt(claims({ nonce: "expected-nonce" })), {
    clientIds: [CLIENT],
    now,
    loadCerts,
    nonce: "expected-nonce",
  });
  assert.equal(withNonce.emailVerified, true);
});

test("an authorization code is exchanged without putting the secret in the token check", async () => {
  const original = global.fetch;
  let body = "";
  global.fetch = async (url, init) => {
    assert.equal(url, "https://oauth2.googleapis.com/token");
    body = String(init.body);
    return new Response(JSON.stringify({ id_token: "header.payload.sig" }), { status: 200 });
  };
  try {
    const token = await exchangeGoogleCode({
      code: "auth-code-value",
      redirectUri: "https://stayblz-app.com/auth/google",
      codeVerifier: "a".repeat(43),
      clientId: CLIENT,
      clientSecret: "server-side-secret",
    });
    assert.equal(token, "header.payload.sig");
    assert.match(body, /client_secret=server-side-secret/);
    assert.match(body, /code_verifier=a{43}/);
    assert.doesNotMatch(body, /header\.payload\.sig/);
  } finally {
    global.fetch = original;
    clearGoogleCertCache();
  }
});

test("Google redirects stay on a Stayblz origin", () => {
  const previous = process.env.FRONTEND_URL;
  process.env.FRONTEND_URL = "https://stayblz-app.com";
  try {
    assert.equal(allowedGoogleRedirect("https://stayblz-app.com/auth/google"), true);
    assert.equal(allowedGoogleRedirect("https://evil.example/auth/google"), false);
    assert.equal(allowedGoogleRedirect("https://stayblz-app.com.evil.example/auth/google"), false);
    assert.equal(allowedGoogleRedirect("javascript:alert(1)"), false);
  } finally {
    process.env.FRONTEND_URL = previous ?? "";
  }
});
