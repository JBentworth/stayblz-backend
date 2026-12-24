// GET /api/status reports email and SMS readiness as booleans only. No secret values.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { deliveryReadiness } = require("../dist/lib/deliveryReadiness");

let database, server, origin;
const saved = {};
const names = [
  "EMAIL_PROVIDER",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "SMS_PROVIDER",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_MESSAGING_PROFILE_ID",
  "TELNYX_FROM_NUMBER",
];

before(async () => {
  for (const name of names) saved[name] = process.env[name];
  database = await installDatabase(supabase);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

function clearDeliveryEnv() {
  for (const name of names) process.env[name] = "";
}

test("delivery readiness is false when email and SMS settings are missing", () => {
  clearDeliveryEnv();
  assert.deepEqual(deliveryReadiness(), {
    email: { provider: false, apiKey: false, from: false, configured: false },
    sms: { provider: false, apiKey: false, publicKey: false, messagingProfile: false, fromNumber: false, configured: false },
  });
});

test("delivery readiness is true only when each required setting is present", () => {
  clearDeliveryEnv();
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_secret_value";
  process.env.EMAIL_FROM = "Stayblz <office@example.test>";
  process.env.SMS_PROVIDER = "telnyx";
  process.env.TELNYX_API_KEY = "KEY_test_secret_value";
  process.env.TELNYX_PUBLIC_KEY = "public_test_secret_value";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.TELNYX_FROM_NUMBER = "+15555550100";
  const ready = deliveryReadiness();
  assert.equal(ready.email.configured, true);
  assert.equal(ready.sms.configured, true);
  process.env.EMAIL_PROVIDER = "RESEND";
  process.env.TELNYX_FROM_NUMBER = "5555550100";
  assert.equal(deliveryReadiness().email.provider, true);
  assert.equal(deliveryReadiness().sms.fromNumber, true);
  process.env.TELNYX_FROM_NUMBER = "not-a-phone";
  assert.equal(deliveryReadiness().sms.fromNumber, false);
  assert.equal(deliveryReadiness().sms.configured, false);
});

test("GET /api/status reports delivery booleans and never echoes a secret", async () => {
  clearDeliveryEnv();
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_secret_value";
  process.env.EMAIL_FROM = "Stayblz <office@example.test>";
  process.env.TELNYX_API_KEY = "KEY_test_secret_value";
  process.env.TELNYX_PUBLIC_KEY = "public_test_secret_value";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.TELNYX_FROM_NUMBER = "+15555550100";
  const response = await fetch(origin + "/api/status");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.delivery, {
    email: { provider: true, apiKey: true, from: true, configured: true },
    sms: { provider: false, apiKey: true, publicKey: true, messagingProfile: true, fromNumber: true, configured: true },
  });
  const text = JSON.stringify(body);
  for (const secret of ["re_test_secret_value", "KEY_test_secret_value", "public_test_secret_value", "office@example.test", "+15555550100", "profile-test"]) {
    assert.equal(text.includes(secret), false, secret);
  }
});
