// PUT /api/workspace/billing/setup used to swallow every processor error as HTTP 503 billing_unavailable.
// These checks use a pretend real processor (payout bank collected by the processor) and the real route.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const Stripe = require("stripe");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
delete process.env.YOUTUBE_API_KEY;
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const provider = require("../dist/lib/billing/provider");
const { testProvider } = require("../dist/lib/billing/testProcessor");
const { billingErrorFromStripeSetup, stripeSetupLog } = require("../dist/lib/billing/stripeSetupError");

const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let db, database, server, origin, stable;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call(ben, "/api/workspaces", { body: { name: "Bishop Racing" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
});
after(async () => {
  provider.setPaymentProviderForTests(null);
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}
const sb = (path, opts = {}) => call(ben, "/api/workspace/billing" + path, opts);
const setupBody = (extra = {}) => ({
  legalName: "Bishop Racing LLC",
  businessType: "company",
  email: "office@bishop.test",
  statementName: "BISHOP RACING",
  invoicePrefix: "BR",
  termsDays: 15,
  acceptTerms: true,
  ...extra,
});

function pretendProcessor(createMerchant) {
  return {
    ...testProvider,
    name: "fakepay",
    live: false,
    label: "Fakepay",
    payoutBankInStayblz: false,
    publicConfig: () => ({ provider: "fakepay", live: false, label: "Fakepay", publishableKey: "pk_test_fake", payoutBankInStayblz: false }),
    createMerchant,
    async onboardingLink() {
      return "https://processor.example/onboarding/abc";
    },
    async merchantStatus() {
      return { chargesEnabled: false, payoutsEnabled: false, requirements: ["Add a bank account"], payout: null };
    },
  };
}

test("Stripe setup error mapping: secret-free log fields, actionable answers, outages stay unavailable", () => {
  const secret = ["sk", "live", "a".repeat(24)].join("_");
  const logged = stripeSetupLog(
    new Stripe.errors.StripeInvalidRequestError({
      statusCode: 400,
      message: `bad key ${secret}`,
      code: "accounts_v2_access_blocked",
      param: "configuration",
      requestId: "req_test_123",
    }),
  );
  assert.equal(logged.type, "StripeInvalidRequestError");
  assert.equal(logged.code, "accounts_v2_access_blocked");
  assert.equal(logged.param, "configuration");
  assert.equal(logged.statusCode, 400);
  assert.equal(logged.requestId, "req_test_123");
  assert.ok(!JSON.stringify(logged).includes(secret), "logs never keep a secret key");

  const connect = billingErrorFromStripeSetup(
    new Stripe.errors.StripeInvalidRequestError({ statusCode: 400, message: "Accounts v2 is not enabled for your merchant.", code: "accounts_v2_access_blocked" }),
  );
  assert.equal(connect.status, 503);
  assert.equal(connect.code, "stripe_connect_not_ready");
  assert.match(connect.message, /Contact Stayblz support/);
  assert.ok(!connect.message.includes("Accounts v2"), "never Stripe's own wording");

  const invalid = billingErrorFromStripeSetup(new Stripe.errors.StripeInvalidRequestError({ statusCode: 400, message: "Invalid string", param: "display_name", code: "parameter_invalid_empty", requestId: "req_display" }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.code, "stripe_setup_invalid");
  assert.match(invalid.message, /display_name/);
  assert.match(invalid.message, /Invalid string/);
  assert.equal(invalid.extra.stripeParam, "display_name");
  assert.equal(invalid.extra.stripeRequestId, "req_display");

  const email = billingErrorFromStripeSetup(Object.assign(new Error("Stripe needs a contact email"), { code: "contact_email_required", statusCode: 400 }));
  assert.equal(email.code, "billing_email_required");

  const down = billingErrorFromStripeSetup(new Stripe.errors.StripeConnectionError({ message: "socket hang up" }));
  assert.equal(down.status, 503);
  assert.equal(down.code, "billing_unavailable");

  const denied = billingErrorFromStripeSetup(
    new Stripe.errors.StripePermissionError({
      statusCode: 403,
      message: "Permission denied. API Key does not have permission to create an Account with `configuration.recipient`.",
      requestId: "req_v22YBhJBVCD5oHLoA",
    }),
  );
  assert.equal(denied.status, 424);
  assert.equal(denied.code, "stripe_key_permission");
  assert.match(denied.message, /Contact Stayblz support/);
  assert.ok(!denied.message.includes("Permission denied"));
  assert.ok(!denied.message.includes("configuration.recipient"));
  assert.ok(!JSON.stringify(denied.extra ?? {}).includes("configuration.recipient"));
});

test("PUT /setup without an email is 400; a Stripe refusal is logged and answered without a silent 503", async () => {
  const printed = [];
  const saved = console.error;
  console.error = (...args) => printed.push(args);
  provider.setPaymentProviderForTests(
    pretendProcessor(async () => {
      throw new Stripe.errors.StripeInvalidRequestError({
        statusCode: 400,
        message: "Stripe's own wording, which people must never see",
        code: "accounts_v2_access_blocked",
        requestId: "req_live_setup",
      });
    }),
  );
  try {
    const missing = await sb("/setup", { method: "PUT", body: setupBody({ email: "" }) });
    assert.equal(missing.status, 400, JSON.stringify(missing.data));
    assert.equal(missing.data.code, "billing_email_required");
    assert.equal((await db.query("select 1 from billing_merchants where stable_id=$1", [stable])).rows.length, 0);

    const refused = await sb("/setup", { method: "PUT", body: setupBody() });
    assert.equal(refused.status, 503, JSON.stringify(refused.data));
    assert.equal(refused.data.code, "stripe_connect_not_ready");
    assert.match(refused.data.error, /Contact Stayblz support/);
    assert.ok(!JSON.stringify(refused.data).includes("Stripe's own wording"));
    const line = printed.find((args) => String(args[0]).includes("createMerchant"));
    assert.ok(line, "pm2 logs show the Stripe failure");
    assert.equal(line[1].code, "accounts_v2_access_blocked");
    assert.equal(line[1].requestId, "req_live_setup");
    assert.equal(line[1].statusCode, 400);
    assert.equal(line[1].type, "StripeInvalidRequestError");
  } finally {
    console.error = saved;
    provider.setPaymentProviderForTests(null);
  }
});

test("PUT /setup saves the email even when Stripe refuses, and sanitizes the statement name", async () => {
  provider.setPaymentProviderForTests(
    pretendProcessor(async () => {
      throw new Stripe.errors.StripeInvalidRequestError({
        statusCode: 400,
        message: "Statement descriptor is invalid.",
        code: "statement_invalid",
        param: "display_name",
        requestId: "req_statement",
      });
    }),
  );
  try {
    const refused = await sb("/setup", {
      method: "PUT",
      body: setupBody({
        legalName: "LG Racing / Supreme Q Racing",
        email: "jason@supremeqracing.com",
        phone: "",
        statementName: "LG Racing / Supreme Q ",
        invoicePrefix: "LRSQ",
      }),
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.data));
    assert.equal(refused.data.code, "stripe_setup_invalid");
    assert.match(refused.data.error, /statement_invalid|Statement descriptor|display_name/);
    assert.equal(refused.data.stripeParam, "display_name");
    assert.equal(refused.data.stripeRequestId, "req_statement");
    const saved = (await db.query("select email, statement_name, invoice_prefix, account_ref from billing_merchants where stable_id=$1", [stable])).rows[0];
    assert.equal(saved.email, "jason@supremeqracing.com");
    assert.equal(saved.statement_name, "LG Racing Supreme Q");
    assert.equal(saved.invoice_prefix, "LRSQ");
    assert.equal(saved.account_ref, null);
  } finally {
    provider.setPaymentProviderForTests(null);
  }
});

test("POST /setup/onboarding answers 424 stripe_key_permission when Stripe refuses account creation", async () => {
  provider.setPaymentProviderForTests(
    pretendProcessor(async () => {
      throw new Stripe.errors.StripePermissionError({
        statusCode: 403,
        message: "Permission denied. API Key does not have permission to create an Account with `configuration.recipient`.",
        requestId: "req_onboarding_denied",
      });
    }),
  );
  try {
    const saved = await sb("/setup", { method: "PUT", body: setupBody() });
    assert.equal(saved.status, 424, JSON.stringify(saved.data));
    assert.equal(saved.data.code, "stripe_key_permission");

    const onboarding = await sb("/setup/onboarding", { body: {} });
    assert.equal(onboarding.status, 424, JSON.stringify(onboarding.data));
    assert.equal(onboarding.data.code, "stripe_key_permission");
    assert.match(onboarding.data.error, /Contact Stayblz support/);
    assert.ok(!JSON.stringify(onboarding.data).includes("Permission denied"));
    assert.ok(!JSON.stringify(onboarding.data).includes("configuration.recipient"));
  } finally {
    provider.setPaymentProviderForTests(null);
  }
});

test("PUT /setup still answers billing_unavailable when the processor does not answer", async () => {
  provider.setPaymentProviderForTests(
    pretendProcessor(async () => {
      throw new Stripe.errors.StripeConnectionError({ message: "socket hang up" });
    }),
  );
  try {
    const down = await sb("/setup", { method: "PUT", body: setupBody() });
    assert.equal(down.status, 503);
    assert.equal(down.data.code, "billing_unavailable");
    assert.match(down.data.error, /isn't answering/);
  } finally {
    provider.setPaymentProviderForTests(null);
  }
});
