const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BANK_LINK;
delete process.env.FEATURE_AI_COLLECTIONS;
delete process.env.SMS_PRICE_CENTS_PER_SEGMENT;
delete process.env.BANK_LINK_PRICE_CENTS_MONTHLY;
delete process.env.AI_COLLECTIONS_PRICE_CENTS_MONTHLY;
delete process.env.POSTGRID_PRICE_CENTS_PER_ITEM;

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const userId = "a1111111-1111-4111-8111-111111111111";
const stableId = "c3333333-3333-4333-8333-333333333333";
let database;
let db;
let server;
let origin;
let token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users (id, email) values ($1, 'owner@example.test')", [userId]);
  await db.query("select public.ensure_account($1)", [userId]);
  await db.query("insert into public.member_stables (id, name, owner_id) values ($1, 'Supreme Q Racing', $2)", [stableId, userId]);
  await db.query(
    "insert into public.stable_memberships (stable_id, user_id, display_name, role) values ($1, $2, 'Owner', 'owner')",
    [stableId, userId],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession({ id: userId, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
});

after(async () => {
  auth.destroySession(token);
  delete process.env.FEATURE_BANK_LINK;
  delete process.env.FEATURE_AI_COLLECTIONS;
  delete process.env.BANK_LINK_PRICE_CENTS_MONTHLY;
  await db.query("update billing_settings set enforce_paywalls = false");
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      authorization: "Bearer " + token,
      "x-stayblz-stable": stableId,
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("the catalog names Stayblz prices, and an approval is stored for the barn", async () => {
  const listed = await call("/api/workspace/billing/feature-consents");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.hasPaymentMethod, false);
  const byKey = Object.fromEntries(listed.data.features.map((feature) => [feature.featureKey, feature]));
  assert.equal(byKey.sms.priceSummary, "Stayblz Texting — $29.00 setup, $9.00 per month per barn, $0.05 per text segment");
  assert.equal(byKey.sms.priceCents, 5);
  assert.equal(byKey.sms.billingUnit, "per_segment");
  assert.equal(byKey.bank_link.priceSummary, "Stayblz Bank & Profit Linking — $9.00 per month per barn");
  assert.equal(byKey.bank_link.billingUnit, "monthly");
  assert.equal(byKey.ai_collections.priceSummary, "Stayblz Automated Collections — $19.00 per month per barn");
  assert.equal(byKey.postgrid_mail.priceSummary, "Stayblz Mailed Checks & Notices — $2.50 per mailed item");
  assert.equal(byKey.postgrid_mail.billingUnit, "per_piece");
  assert.equal(byKey.sms.approved, false);
  assert.equal(byKey.sms.termsVersion, "2026-12-29");

  const refused = await call("/api/workspace/billing/feature-consents", {
    method: "POST",
    body: { featureKey: "bank_link", accepted: false, termsVersion: "2026-12-17" },
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.code, "consent_required");
  const unknown = await call("/api/workspace/billing/feature-consents", {
    method: "POST",
    body: { featureKey: "tv", accepted: true, termsVersion: "2026-12-17" },
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.code, "invalid_feature");

  process.env.BANK_LINK_PRICE_CENTS_MONTHLY = "1000";
  const changed = await call("/api/workspace/billing/feature-consents");
  const bank = changed.data.features.find((feature) => feature.featureKey === "bank_link");
  assert.equal(bank.priceSummary, "Stayblz Bank & Profit Linking — $10.00 per month per barn");
  const stale = await call("/api/workspace/billing/feature-consents", {
    method: "POST",
    body: { featureKey: "bank_link", accepted: true, termsVersion: "2020-01-01" },
  });
  assert.equal(stale.status, 400);
  assert.equal(stale.data.code, "terms_changed");
  const saved = await call("/api/workspace/billing/feature-consents", {
    method: "POST",
    body: { featureKey: "bank_link", accepted: true, termsVersion: bank.termsVersion },
    headers: { "user-agent": "StayblzTest/1.0", "x-forwarded-for": "203.0.113.8" },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.priceSummary, bank.priceSummary);
  assert.equal(saved.data.priceCents, 1000);
  assert.equal(saved.data.userId, userId);
  assert.equal(saved.data.stableId, stableId);
  const again = await call("/api/workspace/billing/feature-consents");
  const approved = again.data.features.find((feature) => feature.featureKey === "bank_link");
  assert.equal(approved.approved, true);
  assert.equal(approved.acceptedByUserId, userId);
  assert.ok(approved.acceptedAt);
  const stored = await db.query("select price_summary, user_agent from paid_feature_consents where id = $1", [saved.data.id]);
  assert.equal(stored.rows[0].price_summary, bank.priceSummary);
  assert.equal(stored.rows[0].user_agent, "StayblzTest/1.0");
  delete process.env.BANK_LINK_PRICE_CENTS_MONTHLY;
});

test("a paid feature asks for a card first, then a stored approval, and a missing table does not 500", async () => {
  process.env.FEATURE_BANK_LINK = "on";
  process.env.FEATURE_AI_COLLECTIONS = "on";
  await db.query("delete from paid_feature_consents");
  await db.query("update billing_settings set enforce_paywalls = true");
  try {
    const link = await call("/api/workspace/billing/bank/link-token", { method: "POST", body: { consentAccepted: true } });
    assert.equal(link.status, 402, JSON.stringify(link.data));
    assert.equal(link.data.code, "PAYMENT_METHOD_REQUIRED");
    assert.equal(link.data.billingMethodsPath, "/billing/methods");
    assert.equal(link.data.featureKey, "bank_link");
    const card = await call("/api/billing/methods", {
      method: "POST",
      body: { type: "card", token: "tok_visa", expMonth: 12, expYear: 2030, holderName: "Owner" },
    });
    assert.equal(card.status, 201, JSON.stringify(card.data));
    const needsPrice = await call("/api/workspace/billing/bank/link-token", { method: "POST", body: { consentAccepted: true } });
    assert.equal(needsPrice.status, 402, JSON.stringify(needsPrice.data));
    assert.equal(needsPrice.data.code, "FEATURE_CONSENT_REQUIRED");
    assert.match(needsPrice.data.priceSummary, /Stayblz Bank & Profit Linking/);
    assert.equal(needsPrice.data.termsVersion, "2026-12-17");
    const listed = await call("/api/workspace/billing/feature-consents");
    const bank = listed.data.features.find((feature) => feature.featureKey === "bank_link");
    if (!bank.approved) {
      const saved = await call("/api/workspace/billing/feature-consents", {
        method: "POST",
        body: { featureKey: "bank_link", accepted: true, termsVersion: bank.termsVersion },
      });
      assert.equal(saved.status, 201, JSON.stringify(saved.data));
    }
    const opened = await call("/api/workspace/billing/bank/link-token", { method: "POST", body: { consentAccepted: true } });
    assert.notEqual(opened.status, 402, JSON.stringify(opened.data));
    const collections = await call("/api/workspace/billing/collections/settings", { method: "PUT", body: { enabled: true } });
    assert.equal(collections.status, 402, JSON.stringify(collections.data));
    assert.equal(collections.data.code, "FEATURE_CONSENT_REQUIRED");
    assert.equal(collections.data.featureKey, "ai_collections");

    await db.query("alter table paid_feature_consents rename to paid_feature_consents_away");
    const quiet = await call("/api/workspace/billing/feature-consents");
    assert.equal(quiet.status, 200, JSON.stringify(quiet.data));
    assert.equal(quiet.data.features.every((feature) => feature.approved === false), true);
    const unstored = await call("/api/workspace/billing/feature-consents", {
      method: "POST",
      body: { featureKey: "sms", accepted: true, termsVersion: "2026-12-29" },
    });
    assert.equal(unstored.status, 503);
    assert.equal(unstored.data.code, "consent_unavailable");
    const stillOpens = await call("/api/workspace/billing/bank/link-token", { method: "POST", body: { consentAccepted: true } });
    assert.equal(stillOpens.status, 503, JSON.stringify(stillOpens.data));
    assert.equal(stillOpens.data.code, "consent_unavailable");
  } finally {
    await db.query("alter table if exists paid_feature_consents_away rename to paid_feature_consents");
    await db.query("update billing_settings set enforce_paywalls = false");
    delete process.env.FEATURE_BANK_LINK;
    delete process.env.FEATURE_AI_COLLECTIONS;
  }
});
