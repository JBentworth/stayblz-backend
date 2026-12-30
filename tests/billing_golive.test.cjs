const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
const { stripeReadiness } = require("../dist/lib/billing/stripeReadiness");
const { catalogStripe, catalogChargeCents, useCatalogCardRate, useCatalogStripe } = require("../dist/lib/auction/catalogPay");
const liveKey = ["sk", "live", "examplekeyvalue"].join("_");
const testPublishable = ["pk", "test", "examplekeyvalue"].join("_");

test("processor readiness names modes and never returns a secret", () => {
  const readiness = stripeReadiness({
    STRIPE_SECRET_KEY: liveKey,
    STRIPE_PUBLISHABLE_KEY: testPublishable,
    STRIPE_WEBHOOK_SECRET: "whsec_examplewebhook",
    STRIPE_CONNECT_WEBHOOK_SECRET: "",
  });
  assert.deepEqual(readiness, {
    secretKey: "live",
    secretKeyKind: "secret",
    publishableKey: "test",
    webhookSecret: "present",
    connectWebhookSecret: "missing",
  });
  const restricted = stripeReadiness({
    STRIPE_SECRET_KEY: ["rk", "live", "examplekeyvalue"].join("_"),
    STRIPE_PUBLISHABLE_KEY: testPublishable,
    STRIPE_WEBHOOK_SECRET: "whsec_examplewebhook",
    STRIPE_CONNECT_WEBHOOK_SECRET: "",
  });
  assert.equal(restricted.secretKey, "live");
  assert.equal(restricted.secretKeyKind, "restricted");
  const text = JSON.stringify(readiness) + JSON.stringify(restricted);
  assert.equal(text.includes("sk_"), false);
  assert.equal(text.includes("rk_"), false);
  assert.equal(text.includes("pk_"), false);
  assert.equal(text.includes("whsec_"), false);
});

test("a live catalog key is accepted only while the paywall is on", () => {
  const previousKey = process.env.STRIPE_SECRET_KEY;
  const previousFlag = process.env.FEATURE_CATALOG_PAYWALL;
  useCatalogStripe(null);
  process.env.STRIPE_SECRET_KEY = liveKey;
  process.env.FEATURE_CATALOG_PAYWALL = "off";
  assert.throws(() => catalogStripe(), /paywall is on/);
  process.env.FEATURE_CATALOG_PAYWALL = "on";
  assert.equal(typeof catalogStripe().authorize, "function");
  process.env.STRIPE_SECRET_KEY = ["rk", "live", "examplekeyvalue"].join("_");
  assert.equal(typeof catalogStripe().authorize, "function");
  process.env.STRIPE_SECRET_KEY = previousKey;
  process.env.FEATURE_CATALOG_PAYWALL = previousFlag;
});

test("catalog fees follow billing_settings.fees.card", async () => {
  useCatalogCardRate({ bps: 299, fixed: 0, cap: 0 });
  assert.deepEqual(await catalogChargeCents(1500), { amountCents: 1500, feeCents: 45, totalCents: 1545 });
  useCatalogCardRate(null);
});
