const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const Stripe = require("stripe");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_PLANS_ENABLED = "on";
process.env.USAGE_BILLING_ENABLED = "on";
process.env.PAYWALLS_ENABLED = "on";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_platform_plans_secret";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { recordUsage, usageSnapshot, UsageCapError, assertUsageAllowed } = require("../dist/lib/plans/usage");
const { handlePlanStripeEvent, verifyPlanWebhook } = require("../dist/lib/plans/webhooks");
const { requirePlan } = require("../dist/lib/plans/gates");
const { publicCatalog, monthlyCap } = require("../dist/lib/plans/catalog");

const ann = "a1111111-1111-4111-8111-111111111111";
let db, database, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("plan catalog lists Free, Pro, Barn, and Association with allowances", async () => {
  const catalog = publicCatalog();
  assert.deepEqual(
    catalog.plans.map((plan) => plan.key),
    ["free", "pro", "barn", "association"],
  );
  assert.equal(catalog.plans[1].monthlyCents, 1900);
  assert.equal(catalog.plans[2].monthlyCents, 4900);
  assert.equal(catalog.plans[3].monthlyCents, 14900);
  assert.equal(catalog.plans[1].yearlyCents, 19000);
  const status = await call("/api/plans/catalog");
  assert.equal(status.status, 200);
  assert.equal(status.data.enabled, true);
});

test("usage meters count, warn, and stop at the monthly cap", async () => {
  await db.query(
    "insert into platform_plan_subscriptions(account_id, plan_key, interval, status) values ($1, 'pro', 'month', 'active') on conflict (account_id) do update set plan_key='pro', status='active'",
    [ann],
  );
  const first = await recordUsage({ accountId: ann, kind: "texts", quantity: 40, idempotencyKey: "t1" });
  assert.equal(first.texts.used, 40);
  assert.equal(first.texts.label, "40 of 50 texts this month");
  assert.equal(first.texts.warn, true);
  const again = await recordUsage({ accountId: ann, kind: "texts", quantity: 40, idempotencyKey: "t1" });
  assert.equal(again.texts.used, 40);
  await recordUsage({ accountId: ann, kind: "texts", quantity: 60, idempotencyKey: "t2" });
  const snap = await usageSnapshot(ann);
  assert.equal(snap.texts.used, 100);
  assert.equal(snap.texts.cap, monthlyCap("pro", "texts"));
  await assert.rejects(() => assertUsageAllowed(ann, "texts", 1), (error) => error instanceof UsageCapError);
});

test("paywalls read the plan and ask for an upgrade", async () => {
  await db.query("update platform_plan_subscriptions set plan_key='free', status='active' where account_id=$1", [ann]);
  await assert.rejects(() => requirePlan(ann, "barn", "Barn Assistant"), (error) => error.code === "PLAN_REQUIRED");
  await db.query("update platform_plan_subscriptions set plan_key='barn' where account_id=$1", [ann]);
  await requirePlan(ann, "barn", "Barn Assistant");
});

test("legacy AI consent asks for a plan and does not charge", async () => {
  await db.query("delete from platform_plan_prompts where account_id=$1", [ann]);
  await db.query(
    "insert into stayblz_ai_consents(user_id, price_cents, included_credits, overage_cents, consent_text) values ($1, 1900, 100, 25, 'I approve $19 a month.')",
    [ann],
  );
  const status = await call("/api/plans/status");
  assert.equal(status.status, 200);
  assert.equal(status.data.needsPlanConfirm, true);
  assert.equal(status.data.suggestedPlan, "pro");
  const checkout = await call("/api/plans/checkout", { method: "POST", body: { plan: "pro", interval: "month" } });
  assert.equal(checkout.status, 409);
  assert.equal(checkout.data.code, "confirm_plan");
});

test("subscription webhooks are signature-checked and idempotent", async () => {
  const payload = JSON.stringify({
    id: "evt_plan_1",
    object: "event",
    type: "customer.subscription.updated",
    livemode: false,
    data: {
      object: {
        id: "sub_12345678",
        object: "subscription",
        status: "active",
        customer: "cus_12345678",
        cancel_at_period_end: false,
        current_period_end: 1893456000,
        metadata: { accountId: ann, plan: "barn" },
        items: { data: [{ price: { id: "price_12345678", lookup_key: "stayblz_barn_monthly", recurring: { interval: "month" } } }] },
      },
    },
  });
  assert.throws(() => verifyPlanWebhook(Buffer.from(payload), "bad"), /./);
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
  const event = verifyPlanWebhook(Buffer.from(payload), header);
  const first = await handlePlanStripeEvent(event);
  assert.equal(first.handled, true);
  const second = await handlePlanStripeEvent(event);
  assert.equal(second.note, "duplicate");
  const row = await db.query("select plan_key, status from platform_plan_subscriptions where account_id=$1", [ann]);
  assert.equal(row.rows[0].plan_key, "barn");
  const events = await db.query("select count(*)::int as n from platform_stripe_events where event_id='evt_plan_1'");
  assert.equal(events.rows[0].n, 1);

  const handled = await handlePlanStripeEvent({
    id: "evt_plan_1",
    type: "customer.subscription.updated",
    data: { object: { metadata: { accountId: ann, plan: "pro" }, items: { data: [] }, status: "active", customer: "cus_12345678" } },
  });
  assert.equal(handled.note, "duplicate");
});

test("group size and Barn Assistant read the plan", async () => {
  const { requireGroupSize } = require("../dist/lib/plans/gates");
  await db.query("update platform_plan_subscriptions set plan_key='free', status='active' where account_id=$1", [ann]);
  await assert.rejects(() => requireGroupSize(ann, 9), (error) => error.code === "PLAN_REQUIRED");
  await db.query("update platform_plan_subscriptions set plan_key='association' where account_id=$1", [ann]);
  await requireGroupSize(ann, 9);
  await db.query("update platform_plan_subscriptions set plan_key='pro' where account_id=$1", [ann]);
  await assert.rejects(() => requirePlan(ann, "barn", "Barn Assistant"), (error) => error.code === "PLAN_REQUIRED");
});

test("video minutes count toward the monthly meter", async () => {
  await db.query("update platform_plan_subscriptions set plan_key='pro', status='active' where account_id=$1", [ann]);
  const snap = await recordUsage({ accountId: ann, kind: "video", quantity: 4, idempotencyKey: "v1" });
  assert.equal(snap.video.used, 4);
  assert.equal(snap.video.label, "4 of 30 video minutes this month");
});

test("free plan checkout stays free and never opens Stripe", async () => {
  await db.query("update platform_plan_prompts set confirmed_at=now() where account_id=$1", [ann]);
  const checkout = await call("/api/plans/checkout", { method: "POST", body: { plan: "free", confirm: true } });
  assert.equal(checkout.status, 200);
  assert.equal(checkout.data.free, true);
});
