// Barn Office Connect readiness: saved merchant status is fresh for a short TTL,
// and a live processor check is bounded so a hung Stripe call cannot stall the page.
const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { merchantStatusFresh, merchantRefreshAnswer, MERCHANT_STATUS_TTL_MS, MERCHANT_STATUS_TIMEOUT_MS } = require("../dist/lib/billing/merchantRefresh");

test("saved Connect status is fresh only inside the short TTL", () => {
  assert.equal(merchantStatusFresh(null), false);
  assert.equal(merchantStatusFresh(new Date(Date.now() - MERCHANT_STATUS_TTL_MS - 1_000).toISOString()), false);
  assert.equal(merchantStatusFresh(new Date().toISOString()), true);
  assert.ok(MERCHANT_STATUS_TIMEOUT_MS <= 2_000);
});

test("refresh answers keep the existing Connect status shape", () => {
  assert.deepEqual(
    merchantRefreshAnswer({
      stable_id: "s1",
      status: "active",
      charges_enabled: true,
      payouts_enabled: false,
    }),
    { stableId: "s1", status: "active", chargesEnabled: true, payoutsEnabled: false, changed: false },
  );
});
