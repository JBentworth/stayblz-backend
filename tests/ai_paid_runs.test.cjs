const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const Stripe = require("stripe");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
process.env.APPLE_IAP_TEST_MODE = "on";
process.env.APPLE_BUNDLE_ID = "com.stayblz.app";
process.env.APPLE_AI_CREDITS_BUNDLE_ID = "com.stayblz.app";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_ai_credits_secret";
process.env.STRIPE_SECRET_KEY = "sk_test_ai_credits_placeholder_key";
process.env.AI_CREDIT_AUTO_REFILL_DEBOUNCE_MS = "60000";
process.env.AI_CREDIT_PACK_100_PRICE_CENTS = "500";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const stripeLib = require("../dist/lib/aiCreditsStripe");
const autoRefill = require("../dist/lib/aiCreditsAutoRefill");
const ledger = require("../dist/lib/aiCreditLedger");
const config = require("../dist/lib/aiPaidRunsConfig");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";

function testJws(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ test: true, bundleId: "com.stayblz.app", ...payload })).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("paid Stayblz AI runs", { concurrency: 1 }, () => {
  let database, db, server, origin, token, other;
  const originalFetch = global.fetch;
  let scripted = { json: { summary: "On file.", strengths: [], riskFlags: [], notChecked: [] } };
  const stripeSdk = new Stripe("sk_test_ai_credits_placeholder_key");
  let intentStatus = "succeeded";
  let intentSeq = 0;
  let declineNext = false;

  before(async () => {
    global.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
      if (scripted.httpStatus) return new Response("no", { status: scripted.httpStatus });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(scripted.json) } }],
          usage: { prompt_tokens: 11, completion_tokens: 7 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    stripeLib.setAiCreditsStripeForTests({
      customers: { create: async () => ({ id: "cus_ai_credits" }) },
      paymentIntents: {
        create: async (input) => {
          intentSeq += 1;
          if (declineNext) {
            declineNext = false;
            const error = new Error("card_declined");
            error.code = "card_declined";
            throw error;
          }
          return {
            id: `pi_ai_${intentSeq}`,
            status: intentStatus,
            client_secret: `sec_ai_${intentSeq}`,
            payment_method: input.payment_method ?? "pm_saved",
            metadata: input.metadata,
            amount: input.amount,
          };
        },
        retrieve: async (id) => ({ id, status: "succeeded", client_secret: "sec", payment_method: "pm_saved" }),
      },
      checkout: {
        sessions: {
          create: async () => ({ id: "cs_ai_credits", url: "https://checkout.stripe.test/ai-credits" }),
        },
      },
      webhooks: stripeSdk.webhooks,
    });
    database = await installDatabase(supabase);
    db = database.db;
    for (const [id, email, first, last] of [
      [ann, "ann@example.test", "Ann", "Archer"],
      [ben, "ben@example.test", "Ben", "Bishop"],
    ]) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    }
    await db.query(
      `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
       values ($1, 'card', 'test', 'pm_saved_ann', 'visa', '4242', 12, 2030, true, 'active')`,
      [ann],
    );
    token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    global.fetch = originalFetch;
    stripeLib.setAiCreditsStripeForTests(null);
    delete process.env.FEATURE_AI_PAID_RUNS;
    auth.destroySession(token);
    auth.destroySession(other);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, { method = "GET", body, who = token, headers = {} } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", ...headers },
      ...(body !== undefined ? { body: typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {}),
    });
    const type = response.headers.get("content-type") || "";
    const data = type.includes("json") ? await response.json() : await response.text();
    return { status: response.status, data };
  }

  test("flag off keeps the earlier Stayblz AI meter and hides credit routes", async () => {
    delete process.env.FEATURE_AI_PAID_RUNS;
    const hidden = await call("/api/ai/credits");
    assert.equal(hidden.status, 404);
    const purchase = await call("/api/ai/credits/purchase", { method: "POST", body: { packId: "runs_100" } });
    assert.equal(purchase.status, 404);
    scripted = { json: { summary: "Catalog hip on file.", strengths: [], riskFlags: [], notChecked: [] } };
    const run = await call("/api/ai/sale-hip-analyze", { method: "POST", body: { horseName: "Catalog Filly", hipNumber: "42" } });
    assert.equal(run.status, 200, JSON.stringify(run.data));
    assert.equal(run.data.usage.creditsUsedThisRun, 1);
    assert.equal(run.data.usage.overageCents, 0);
    const status = await call("/api/ai/status");
    assert.equal(status.status, 200);
    assert.equal(status.data.includedCredits, 100);
  });

  test("weights, charging, and no charge on failure", async () => {
    process.env.FEATURE_AI_PAID_RUNS = "on";
    const credits = await call("/api/ai/credits");
    assert.equal(credits.status, 200, JSON.stringify(credits.data));
    assert.equal(credits.data.included, 100);
    assert.equal(credits.data.remaining, 100);
    assert.equal(credits.data.packs.length, 3);
    assert.equal(credits.data.hasSavedCard, true);
    assert.equal(config.aiRunWeight("race_briefing"), 3);
    assert.equal(config.aiRunWeight("builtin_howto"), 0);
    assert.equal(config.aiRunWeight("simple"), 1);

    scripted = { json: { summary: "Catalog hip on file.", strengths: [], riskFlags: [], notChecked: [] } };
    const simple = await call("/api/ai/sale-hip-analyze", { method: "POST", body: { horseName: "Catalog Filly", hipNumber: "42" } });
    assert.equal(simple.status, 200, JSON.stringify(simple.data));
    assert.equal(simple.data.usage.creditsUsedThisRun, 1);

    scripted = { httpStatus: 500 };
    const failed = await call("/api/ai/sale-hip-analyze", { method: "POST", body: { horseName: "Catalog Filly", hipNumber: "42" } });
    assert.equal(failed.status >= 400, true);
    scripted = { json: { summary: "Catalog hip on file.", strengths: [], riskFlags: [], notChecked: [] } };
    const afterFail = await call("/api/ai/credits");
    assert.equal(afterFail.data.remaining, 99);
    assert.equal(afterFail.data.usedThisPeriod >= 1, true);

    const briefingWeight = config.aiRunWeight("race_briefing");
    await ledger.chargeAiRuns(ann, briefingWeight, "race_briefing", "usage:test-briefing-weight");
    const afterBrief = await call("/api/ai/credits");
    assert.equal(afterBrief.data.remaining, 96);
  });

  test("exhaustion returns 402 with packs", async () => {
    process.env.FEATURE_AI_PAID_RUNS = "on";
    const view = await ledger.loadAiCreditsView({ id: ann, role: "member", email: "ann@example.test" });
    if (view.remaining > 0) {
      await ledger.chargeAiRuns(ann, view.remaining, "barn_copilot", "usage:drain-ann");
    }
    scripted = { json: { summary: "Catalog hip on file.", strengths: [], riskFlags: [], notChecked: [] } };
    const exhausted = await call("/api/ai/sale-hip-analyze", { method: "POST", body: { horseName: "Catalog Filly", hipNumber: "42" } });
    assert.equal(exhausted.status, 402, JSON.stringify(exhausted.data));
    assert.equal(exhausted.data.code, "ai_runs_exhausted");
    assert.equal(exhausted.data.remaining, 0);
    assert.equal(Array.isArray(exhausted.data.packs), true);
    assert.equal(exhausted.data.packs[0].id, "runs_100");
  });

  test("concurrent charges cannot overspend", async () => {
    process.env.FEATURE_AI_PAID_RUNS = "on";
    await ledger.grantPurchasedRuns({ memberId: ben, runs: 3, source: "stripe", externalId: "stripe:seed-ben", packId: "runs_100", amountCents: 500 });
    const start = await ledger.ledgerBalance(ben);
    assert.equal(start >= 3, true);
    const results = await Promise.allSettled([
      ledger.chargeAiRuns(ben, 3, "race_briefing", "usage:race-a"),
      ledger.chargeAiRuns(ben, 3, "race_briefing", "usage:race-b"),
    ]);
    const fulfilled = results.filter((row) => row.status === "fulfilled");
    const rejected = results.filter((row) => row.status === "rejected");
    const leftover = await ledger.ledgerBalance(ben);
    assert.equal(leftover >= 0, true);
    assert.equal(fulfilled.length + rejected.length, 2);
    if (start === 3 || start < 6) {
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
    }
  });

  test("stripe purchase, SCA, checkout, and idempotent webhook", async () => {
    process.env.FEATURE_AI_PAID_RUNS = "on";
    intentStatus = "succeeded";
    const bought = await call("/api/ai/credits/purchase", { method: "POST", body: { packId: "runs_100" } });
    assert.equal(bought.status, 200, JSON.stringify(bought.data));
    assert.equal(bought.data.status, "succeeded");
    const afterBuy = await call("/api/ai/credits");
    assert.equal(afterBuy.data.purchased >= 100, true);

    intentStatus = "requires_action";
    const sca = await call("/api/ai/credits/purchase", { method: "POST", body: { packId: "runs_100" } });
    assert.equal(sca.status, 402);
    assert.equal(sca.data.code, "requires_action");
    assert.ok(sca.data.client_secret);
    intentStatus = "succeeded";

    const checkout = await call("/api/ai/credits/purchase", { method: "POST", body: { packId: "runs_300" }, who: other });
    assert.equal(checkout.status, 200, JSON.stringify(checkout.data));
    assert.equal(checkout.data.status, "checkout");
    assert.match(checkout.data.checkoutUrl, /checkout\.stripe\.test/);

    const payload = JSON.stringify({
      id: "evt_ai_1",
      object: "event",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_webhook_1",
          object: "payment_intent",
          amount: 500,
          metadata: { purpose: "ai_credits", stayblzUserId: ben, packId: "runs_100" },
          payment_method: "pm_ben",
          customer: "cus_ben",
        },
      },
    });
    const header = stripeSdk.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
    const first = await fetch(origin + "/api/ai/credits/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": header },
      body: payload,
    });
    assert.equal(first.status, 200);
    const second = await fetch(origin + "/api/ai/credits/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": header },
      body: payload,
    });
    assert.equal(second.status, 200);
    const benCredits = await call("/api/ai/credits", { who: other });
    const purchases = (await db.query("select external_id from ai_credit_ledger where member_id=$1 and external_id=$2", [ben, "stripe:pi_webhook_1"])).rows;
    assert.equal(purchases.length, 1);
    assert.equal(benCredits.data.purchased >= 100, true);

    const bad = await fetch(origin + "/api/ai/credits/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": "bad" },
      body: payload,
    });
    assert.equal(bad.status, 400);

    const checkoutPayload = JSON.stringify({
      id: "evt_ai_2",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          object: "checkout.session",
          payment_intent: "pi_webhook_1",
          amount_total: 500,
          metadata: { purpose: "ai_credits", stayblzUserId: ben, packId: "runs_100" },
        },
      },
    });
    const checkoutHeader = stripeSdk.webhooks.generateTestHeaderString({ payload: checkoutPayload, secret: process.env.STRIPE_WEBHOOK_SECRET });
    const checkoutDone = await fetch(origin + "/api/ai/credits/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": checkoutHeader },
      body: checkoutPayload,
    });
    assert.equal(checkoutDone.status, 200);
    const again = (await db.query("select external_id from ai_credit_ledger where member_id=$1 and external_id=$2", [ben, "stripe:pi_webhook_1"])).rows;
    assert.equal(again.length, 1);
  });

  test("auto-refill debounce and failure disables it", async () => {
    process.env.FEATURE_AI_PAID_RUNS = "on";
    autoRefill.resetAutoRefillForTests();
    await call("/api/ai/credits/auto-refill", { method: "POST", body: { enabled: true, packId: "runs_100", threshold: 50 } });
    const before = await ledger.ledgerBalance(ann);
    if (before > 5) await ledger.chargeAiRuns(ann, before - 5, "barn_copilot", "usage:drop-for-refill");
    await db.query("update ai_credit_settings set last_refill_at = null, refill_in_flight = false, auto_refill_enabled = true where member_id=$1", [ann]);
    autoRefill.resetAutoRefillForTests();
    const first = await autoRefill.maybeAutoRefill(ann, 5);
    const second = await autoRefill.maybeAutoRefill(ann, 5);
    assert.equal(first.started, true);
    assert.equal(second.started, false);

    declineNext = true;
    await db.query("update ai_credit_settings set last_refill_at = now() - interval '2 hours', refill_in_flight = false, auto_refill_enabled = true where member_id=$1", [ann]);
    autoRefill.resetAutoRefillForTests();
    const failed = await autoRefill.maybeAutoRefill(ann, 1);
    assert.equal(failed.failed, true);
    const settings = await ledger.loadCreditSettings(ann);
    assert.equal(settings.auto_refill_enabled, false);
  });

  test("Apple verify rejects a bad signature or wrong bundle, grants once, and refunds reverse", async () => {
    process.env.FEATURE_AI_PAID_RUNS = "on";
    const previous = process.env.APPLE_IAP_TEST_MODE;
    delete process.env.APPLE_IAP_TEST_MODE;
    const bad = await call("/api/ai/credits/apple/verify", {
      method: "POST",
      body: { signedTransaction: "aaa.bbb.ccc" },
    });
    assert.equal(bad.status >= 400, true);
    process.env.APPLE_IAP_TEST_MODE = previous || "on";

    const wrong = await call("/api/ai/credits/apple/verify", {
      method: "POST",
      body: {
        signedTransaction: testJws({
          bundleId: "com.other.app",
          transactionId: "tx-wrong-bundle",
          productId: "com.stayblz.app.ai.runs100",
        }),
      },
    });
    assert.equal(wrong.status, 401);

    const receipt = testJws({
      transactionId: "tx-ai-runs-1",
      originalTransactionId: "tx-ai-runs-1",
      productId: "com.stayblz.app.ai.runs100",
    });
    const grant = await call("/api/ai/credits/apple/verify", { method: "POST", body: { signedTransaction: receipt } });
    assert.equal(grant.status, 200, JSON.stringify(grant.data));
    const replay = await call("/api/ai/credits/apple/verify", { method: "POST", body: { signedTransaction: receipt } });
    assert.equal(replay.status, 200);
    const grants = (await db.query("select id from ai_credit_ledger where external_id=$1", ["apple:tx-ai-runs-1"])).rows;
    assert.equal(grants.length, 1);

    const beforeRefund = await ledger.ledgerBalance(ann);
    const notice = testJws({
      notificationType: "REFUND",
      data: { signedTransactionInfo: receipt },
    });
    const refund = await fetch(origin + "/api/ai/credits/apple/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signedPayload: notice }),
    });
    assert.equal(refund.status, 200);
    const afterRefund = await ledger.ledgerBalance(ann);
    assert.equal(afterRefund, Math.max(0, beforeRefund - 100));
    const refundAgain = await fetch(origin + "/api/ai/credits/apple/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signedPayload: notice }),
    });
    assert.equal(refundAgain.status, 200);
    assert.equal(await ledger.ledgerBalance(ann), afterRefund);
  });
});
