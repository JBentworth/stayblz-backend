const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_PASSKEYS = "";
process.env.WEBAUTHN_RP_ID = "";
process.env.WEBAUTHN_ORIGIN = "";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { identity } = require("../dist/lib/identity");
const { webauthnApi } = require("../dist/lib/passkeys");
const { providerSession } = require("../dist/lib/providerSession");

const memberId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const token = "e30.e30.e30";
let database;
let server;
let origin;
let openOriginal;
let verifyRegistration;
let verifyAuthentication;
const publicKey = Buffer.alloc(32, 7);

const member = {
  id: memberId,
  email: "member@example.test",
  email_confirmed_at: "2026-12-18T00:00:00Z",
  app_metadata: {},
  user_metadata: {},
  factors: [],
};

function clientData(challenge, type) {
  return Buffer.from(JSON.stringify({
    type,
    challenge,
    origin: "https://stayblz-app.com",
  })).toString("base64url");
}

function credential(id, challenge, type, handle = memberId) {
  return {
    id,
    rawId: id,
    type: "public-key",
    response: {
      clientDataJSON: clientData(challenge, type),
      attestationObject: "aa",
      authenticatorData: "aa",
      signature: "aa",
      userHandle: handle ? Buffer.from(handle, "utf8").toString("base64url") : undefined,
    },
  };
}

describe("passkeys", { concurrency: 1 }, () => {
  before(async () => {
    database = await installDatabase(supabase);
    await database.db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [
      memberId, "member@example.test", otherId, "other@example.test",
    ]);
    identity.user = async () => ({ data: { user: member }, error: null });
    openOriginal = providerSession.open;
    verifyRegistration = webauthnApi.verifyRegistrationResponse;
    verifyAuthentication = webauthnApi.verifyAuthenticationResponse;
    providerSession.open = async (email, expectedUserId) => ({
      user: { ...member, id: expectedUserId, email },
      session: { access_token: token, refresh_token: "refresh-token", expires_in: 3600 },
    });
    webauthnApi.verifyRegistrationResponse = async () => ({
      verified: true,
      registrationInfo: {
        fmt: "none",
        aaguid: "00000000-0000-0000-0000-000000000000",
        credential: { id: "passkey-credential-id-1", publicKey, counter: 0, transports: ["internal"] },
        credentialType: "public-key",
        attestationObject: Buffer.from("not-stored"),
        userVerified: true,
        credentialDeviceType: "singleDevice",
        credentialBackedUp: false,
        origin: "https://stayblz-app.com",
        rpID: "stayblz-app.com",
      },
    });
    webauthnApi.verifyAuthenticationResponse = async () => ({
      verified: true,
      authenticationInfo: {
        credentialID: "passkey-credential-id-1",
        newCounter: 1,
        userVerified: true,
        credentialDeviceType: "singleDevice",
        credentialBackedUp: false,
        origin: "https://stayblz-app.com",
        rpID: "stayblz-app.com",
      },
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    providerSession.open = openOriginal;
    webauthnApi.verifyRegistrationResponse = verifyRegistration;
    webauthnApi.verifyAuthenticationResponse = verifyAuthentication;
    process.env.FEATURE_PASSKEYS = "";
    process.env.WEBAUTHN_RP_ID = "";
    process.env.WEBAUTHN_ORIGIN = "";
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  async function call(path, { method = "GET", body, signedIn = true } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: signedIn ? auth : { "Content-Type": "application/json" },
      body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data, cookies: response.headers.getSetCookie() };
  }

  test("stays off until FEATURE_PASSKEYS is exactly on", async () => {
    assert.equal((await call("/api/auth/passkeys/config", { signedIn: false })).status, 404);
    assert.equal((await call("/api/auth/passkeys/login/options", { method: "POST", body: {}, signedIn: false })).status, 404);
    assert.equal((await call("/api/auth/passkeys", { signedIn: false })).status, 401);
    assert.equal((await call("/api/auth/passkeys")).status, 404);
    process.env.FEATURE_PASSKEYS = "ON";
    assert.equal((await call("/api/auth/passkeys/config", { signedIn: false })).status, 404);
    process.env.FEATURE_PASSKEYS = "on";
    const config = await call("/api/auth/passkeys/config", { signedIn: false });
    assert.deepEqual(config.data, {
      enabled: true,
      rpId: "stayblz-app.com",
      rpName: "Stayblz",
      origin: "https://stayblz-app.com",
    });
    const flags = await (await fetch(origin + "/api/features")).json();
    assert.equal(flags.passkeys, true);
    assert.equal((await call("/api/auth/passkeys/register/options", { method: "POST", body: {}, signedIn: false })).status, 401);
  });

  test("a signed-in member can register a platform passkey and the server stores only the public key", async () => {
    const options = await call("/api/auth/passkeys/register/options", { method: "POST", body: {} });
    assert.equal(options.status, 200, JSON.stringify(options.data));
    assert.equal(options.data.options.rp.id, "stayblz-app.com");
    assert.equal(options.data.options.rp.name, "Stayblz");
    assert.equal(options.data.options.attestation, "none");
    assert.equal(options.data.options.authenticatorSelection.userVerification, "required");
    assert.equal(options.data.options.authenticatorSelection.authenticatorAttachment, "platform");
    assert.equal(options.data.options.authenticatorSelection.residentKey, "required");
    assert.equal(Buffer.from(options.data.options.user.id, "base64url").toString("utf8"), memberId);
    assert.equal(JSON.stringify(options.data).includes("publicKey"), false);

    const saved = await call("/api/auth/passkeys/register/verify", {
      method: "POST",
      body: {
        name: "iPhone <Face>",
        credential: credential("passkey-credential-id-1", options.data.options.challenge, "webauthn.create"),
      },
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    assert.equal(saved.data.passkey.name, "iPhone Face");
    assert.equal(saved.data.passkey.deviceType, "singleDevice");
    assert.equal(Object.hasOwn(saved.data.passkey, "publicKey"), false);
    assert.equal(Object.hasOwn(saved.data.passkey, "credential_id"), false);
    assert.equal(JSON.stringify(saved.data).includes("not-stored"), false);

    const row = (await database.db.query("select * from account_passkeys where account_id = $1", [memberId])).rows[0];
    assert.deepEqual(Object.keys(row).sort(), [
      "aaguid", "account_id", "backed_up", "counter", "created_at", "credential_id", "device_type", "id", "last_used_at", "name", "public_key", "transports",
    ].sort());
    assert.equal(row.credential_id, "passkey-credential-id-1");
    assert.equal(row.public_key, Buffer.from(publicKey).toString("base64url"));
    assert.equal(JSON.stringify(row).includes("not-stored"), false);

    const list = await call("/api/auth/passkeys");
    assert.equal(list.status, 200);
    assert.equal(list.data.passkeys.length, 1);
    assert.equal(list.data.passkeys[0].id, saved.data.passkey.id);
    assert.equal(JSON.stringify(list.data).includes(row.public_key), false);
    assert.equal(JSON.stringify(list.data).includes(row.credential_id), false);

    const replay = await call("/api/auth/passkeys/register/verify", {
      method: "POST",
      body: { credential: credential("passkey-credential-id-1", options.data.options.challenge, "webauthn.create") },
    });
    assert.equal(replay.status, 401);
    assert.equal(replay.data.code, "passkey_invalid");
  });

  test("a passkey signs the member in and a copied counter does not", async () => {
    const options = await call("/api/auth/passkeys/login/options", { method: "POST", body: {}, signedIn: false });
    assert.equal(options.status, 200);
    assert.equal(options.data.options.rpId, "stayblz-app.com");
    assert.equal(options.data.options.userVerification, "required");
    assert.equal(options.data.options.allowCredentials, undefined);
    const signed = await call("/api/auth/passkeys/login/verify", {
      method: "POST",
      body: {
        remember: true,
        credential: credential("passkey-credential-id-1", options.data.options.challenge, "webauthn.get"),
      },
      signedIn: false,
    });
    assert.equal(signed.status, 200, JSON.stringify(signed.data));
    assert.equal(signed.data.user.id, memberId);
    assert.equal(signed.data.user.role, "member");
    assert.equal(signed.cookies.some((cookie) => cookie.startsWith("stayblz_access=") && cookie.includes("HttpOnly")), true);
    assert.equal(JSON.stringify(signed.data).includes("publicKey"), false);

    const again = await call("/api/auth/passkeys/login/options", { method: "POST", body: {}, signedIn: false });
    webauthnApi.verifyAuthenticationResponse = async () => ({
      verified: true,
      authenticationInfo: {
        credentialID: "passkey-credential-id-1",
        newCounter: 1,
        userVerified: true,
        credentialDeviceType: "singleDevice",
        credentialBackedUp: false,
        origin: "https://stayblz-app.com",
        rpID: "stayblz-app.com",
      },
    });
    const cloned = await call("/api/auth/passkeys/login/verify", {
      method: "POST",
      body: { credential: credential("passkey-credential-id-1", again.data.options.challenge, "webauthn.get") },
      signedIn: false,
    });
    assert.equal(cloned.status, 401);
    assert.equal(cloned.data.code, "passkey_invalid");
  });

  test("a passkey can be removed only by the account that registered it", async () => {
    const list = await call("/api/auth/passkeys");
    const id = list.data.passkeys[0].id;
    const stranger = await call(`/api/auth/passkeys/${otherId}`, { method: "DELETE", body: {} });
    assert.equal(stranger.status, 404);
    const removed = await call(`/api/auth/passkeys/${id}`, { method: "DELETE", body: {} });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.ok, true);
    const left = (await database.db.query("select count(*)::int as n from account_passkeys where account_id = $1", [memberId])).rows[0].n;
    assert.equal(left, 0);
    const missing = await call(`/api/auth/passkeys/${id}`, { method: "DELETE", body: {} });
    assert.equal(missing.status, 404);
  });

  test("a wrong user handle is refused and a missing table does not 500", async () => {
    const options = await call("/api/auth/passkeys/register/options", { method: "POST", body: {} });
    const wrong = await call("/api/auth/passkeys/register/verify", {
      method: "POST",
      body: { credential: credential("passkey-credential-id-1", options.data.options.challenge, "webauthn.create", otherId) },
    });
    assert.equal(wrong.status, 401);
    const original = supabase.from;
    supabase.from = () => {
      const query = {
        select() { return query; },
        limit() {
          return Promise.resolve({ data: null, error: { code: "42P01", message: "relation account_passkeys does not exist" } });
        },
      };
      return query;
    };
    try {
      const down = await call("/api/auth/passkeys/login/options", { method: "POST", body: {}, signedIn: false });
      assert.equal(down.status, 503);
      assert.equal(down.data.code, "passkeys_unavailable");
    } finally {
      supabase.from = original;
    }
  });
});
