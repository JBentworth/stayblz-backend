const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const prices = require("../dist/lib/aiProviderPrices");
const meter = require("../dist/lib/aiSpendMeter");
const balances = require("../dist/lib/aiSpendBalances");
const alerts = require("../dist/lib/aiSpendAlerts");
const report = require("../dist/lib/aiSpendReport");
const status = require("../dist/lib/stayblzAiProviderStatus");

const admin = "22222222-2222-4222-8222-222222222222";
const member = "11111111-1111-4111-8111-111111111111";
let database, db, server, origin, adminToken, memberToken;

const tokenFor = (id, role) =>
  auth.createSession({
    id,
    username: role + "@example.test",
    displayName: role,
    role,
    email: role + "@example.test",
  });

async function call(token, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: response.status, data };
}

function resetSpend() {
  process.env.FEATURE_AI_SPEND_METERING = "on";
  meter.resetAiSpendMeterForTests();
  balances.resetAiSpendBalancesForTests();
  alerts.resetAiSpendAlertsForTests();
  report.resetAiSpendMarkupsForTests();
  status.resetStayblzAiProviderStatusForTests();
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values ($1,$2), ($3,$4)", [
    admin,
    "admin@example.test",
    member,
    "member@example.test",
  ]);
  await db.query("select public.set_platform_role($1,$2)", ["admin@example.test", "admin"]);
  adminToken = tokenFor(admin, "admin");
  memberToken = tokenFor(member, "member");
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(adminToken);
  auth.destroySession(memberToken);
  process.env.FEATURE_AI_SPEND_METERING = "";
  meter.resetAiSpendMeterForTests();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(() => {
  resetSpend();
});

test("cost calculation uses the verified per-model price table", () => {
  const flash = prices.estimateAiCostUsd({
    provider: "gemini",
    model: "gemini-3.8-flash",
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    groundingCalls: 2,
  });
  assert.equal(flash.lastVerified, "2027-01-02");
  assert.equal(flash.priceKnown, true);
  assert.equal(Number(flash.estimatedUsd.toFixed(6)), Number((1.5 + 7.5 + 0.028).toFixed(6)));

  const tts = prices.estimateAiCostUsd({
    provider: "xai",
    model: "xai-tts",
    ttsCharacters: 1_000_000,
  });
  assert.equal(tts.estimatedUsd, 15);

  const search = prices.estimateAiCostUsd({
    provider: "xai",
    model: "grok-4.3",
    inputTokens: 100_000,
    outputTokens: 0,
    searchCalls: 1000,
  });
  assert.equal(Number(search.estimatedUsd.toFixed(6)), Number((0.125 + 5).toFixed(6)));
});

test("metering never blocks or fails the caller when the write hangs or throws", async () => {
  meter.setAiSpendWriteForTests(() => new Promise(() => {}));
  const started = Date.now();
  const event = meter.recordAiProviderCall({
    provider: "gemini",
    model: "gemini-3.8-flash",
    feature: "chat",
    inputTokens: 10,
    outputTokens: 4,
  });
  assert.ok(event);
  assert.ok(Date.now() - started < 50);
  meter.setAiSpendWriteForTests(async () => {
    throw new Error("db down");
  });
  const again = meter.recordAiProviderCall({
    provider: "xai",
    model: "grok-4.3",
    feature: "invoice",
    inputTokens: 8,
    outputTokens: 2,
  });
  assert.ok(again);
  await meter.flushAiSpendWrites();
});

test("prepaid balance decrements with metered cost and resets on reconcile", async () => {
  await balances.setPrepaidBalance({ provider: "gemini", balanceUsd: 97.08, setAt: "2027-01-02T00:00:00.000Z" });
  meter.recordAiProviderCall({
    provider: "gemini",
    model: "gemini-3.8-flash",
    feature: "chat",
    inputTokens: 1_000_000,
    outputTokens: 0,
    createdAt: "2027-01-02T01:00:00.000Z",
  });
  await meter.flushAiSpendWrites();
  const afterSpend = await balances.currentPrepaidBalance("gemini");
  assert.equal(afterSpend.setUsd, 97.08);
  assert.ok(afterSpend.remainingUsd < 97.08);
  assert.equal(Number(afterSpend.spentSinceSetUsd.toFixed(4)), 1.5);

  await balances.setPrepaidBalance({ provider: "gemini", balanceUsd: 50, setAt: "2027-01-02T02:00:00.000Z" });
  const reset = await balances.currentPrepaidBalance("gemini");
  assert.equal(reset.setUsd, 50);
  assert.equal(reset.remainingUsd, 50);
});

test("25% and 10% alerts fire once until the balance is reset", async () => {
  process.env.AI_SPEND_ALERT_EMAIL = "ops@example.test";
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test";
  process.env.EMAIL_FROM = "Stayblz <alerts@example.test>";
  await balances.setPrepaidBalance({ provider: "gemini", balanceUsd: 100, setAt: "2027-01-01T00:00:00.000Z" });
  meter.recordAiProviderCall({
    provider: "gemini",
    model: "gemini-3.8-flash",
    feature: "chat",
    inputTokens: 50_000_000,
    outputTokens: 0,
    createdAt: "2027-01-02T00:00:00.000Z",
  });
  await meter.flushAiSpendWrites();
  await alerts.evaluateAiSpendAlerts(Date.parse("2027-01-02T00:10:00.000Z"));
  assert.equal(alerts.aiSpendAlertFiredForTests("gemini", "pct_25"), true);
  const second = await alerts.evaluateAiSpendAlerts(Date.parse("2027-01-02T00:11:00.000Z"));
  assert.equal(second.sent.includes("gemini:pct_25"), false);

  meter.recordAiProviderCall({
    provider: "gemini",
    model: "gemini-3.8-flash",
    feature: "chat",
    inputTokens: 12_000_000,
    outputTokens: 0,
    createdAt: "2027-01-02T00:12:00.000Z",
  });
  await meter.flushAiSpendWrites();
  await alerts.evaluateAiSpendAlerts(Date.parse("2027-01-02T00:13:00.000Z"));
  assert.equal(alerts.aiSpendAlertFiredForTests("gemini", "pct_10"), true);
  const tenAgain = await alerts.evaluateAiSpendAlerts(Date.parse("2027-01-02T00:14:00.000Z"));
  assert.equal(tenAgain.sent.includes("gemini:pct_10"), false);
});

test("projected 48h run-out alerts on trailing burn and throttles", async () => {
  await balances.setPrepaidBalance({ provider: "xai", balanceUsd: 0.4, setAt: new Date(Date.now() - 60_000).toISOString() });
  meter.recordAiProviderCall({
    provider: "xai",
    model: "grok-4.7",
    feature: "briefing",
    inputTokens: 150_000,
    outputTokens: 0,
  });
  await meter.flushAiSpendWrites();
  await alerts.evaluateAiSpendAlerts();
  assert.equal(alerts.aiSpendAlertFiredForTests("xai", "burn_48h"), true);
  const second = await alerts.evaluateAiSpendAlerts();
  assert.equal(second.sent.includes("xai:burn_48h"), false);
});

test("402 and 429 send an immediate alert and then throttle", async () => {
  const first402 = await alerts.alertProviderHttp("gemini", 402);
  const second402 = await alerts.alertProviderHttp("gemini", 402);
  const first429 = await alerts.alertProviderHttp("xai", 429);
  assert.equal(first402, true);
  assert.equal(second402, false);
  assert.equal(first429, true);
});

test("SMS goes only to the configured admin number and skips cleanly when unset", async () => {
  process.env.TELNYX_API_KEY = "telnyx-test";
  process.env.TELNYX_FROM_NUMBER = "+15555550100";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.AI_SPEND_ALERT_LIVE = "on";
  const seen = [];
  alerts.useAiSpendAlertFetch(async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ data: { id: "msg" } }), { status: 200 });
  });

  process.env.AI_SPEND_ALERT_EMAIL = "";
  process.env.AI_SPEND_ALERT_PHONE = "";
  const skipped = await alerts.sendAiSpendAlert({ title: "Balance low", body: "Gemini is low" });
  assert.equal(skipped.sms.sent, false);
  assert.equal(skipped.sms.reason, "unset");
  assert.equal(seen.filter((row) => row.url.includes("telnyx")).length, 0);

  process.env.AI_SPEND_ALERT_PHONE = "+15555550999";
  const sent = await alerts.sendAiSpendAlert({ title: "Balance low", body: "Gemini is low" });
  assert.equal(sent.sms.sent, true);
  const sms = seen.filter((row) => row.url.includes("telnyx"));
  assert.equal(sms.length, 1);
  assert.equal(sms[0].body.to, "+15555550999");
  assert.notEqual(sms[0].body.to, "+15555550123");
});

test("email goes only to the configured admin address", async () => {
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test";
  process.env.EMAIL_FROM = "Stayblz <alerts@example.test>";
  process.env.AI_SPEND_ALERT_LIVE = "on";
  const seen = [];
  alerts.useAiSpendAlertFetch(async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response("{}", { status: 200 });
  });
  process.env.AI_SPEND_ALERT_EMAIL = "";
  const skipped = await alerts.sendAiSpendAlert({ title: "Balance low", body: "Gemini is low" });
  assert.equal(skipped.email.reason, "unset");
  process.env.AI_SPEND_ALERT_EMAIL = "ops@example.test";
  const sent = await alerts.sendAiSpendAlert({ title: "Balance low", body: "Gemini is low" });
  assert.equal(sent.email.sent, true);
  const mail = seen.filter((row) => row.url.includes("resend"));
  assert.equal(mail.length, 1);
  assert.deepEqual(mail[0].body.to, ["ops@example.test"]);
});

test("margin math flags a feature whose cost per run meets revenue per run", async () => {
  process.env.STAYBLZ_AI_PRICE_CENTS = "1900";
  process.env.STAYBLZ_AI_INCLUDED_CREDITS = "100";
  process.env.STAYBLZ_AI_OVERAGE_CENTS = "25";
  await report.setAiSpendMarkup({ scope: "feature", key: "briefing", multiplier: 2 });
  meter.recordAiProviderCall({
    provider: "gemini",
    model: "gemini-2.5-pro",
    feature: "briefing",
    userId: member,
    inputTokens: 200_000,
    outputTokens: 50_000,
  });
  await meter.flushAiSpendWrites();
  await db.query(
    `insert into stayblz_ai_usage_logs (user_id, feature, credits_used, overage_cents, input_tokens, output_tokens, model, status)
     values ($1, 'race_briefing', 1, 0, 200000, 50000, 'gemini-2.5-pro', 'succeeded')`,
    [member],
  );
  const body = await report.buildAiSpendReport();
  const briefing = body.costPerRunByFeature.find((row) => row.feature === "briefing");
  assert.ok(briefing);
  assert.equal(briefing.markup, 2);
  assert.ok(briefing.markedUpCostPerRun > briefing.costPerRun);
  assert.equal(body.margin.revenueSource, "stayblz_ai_plan_hook");
  assert.match(body.margin.revenueHook, /ai_credit_ledger/);
  const expensive = prices.estimateAiCostUsd({
    provider: "gemini",
    model: "gemini-2.5-pro",
    inputTokens: 200_000,
    outputTokens: 50_000,
  });
  assert.ok(expensive.estimatedUsd > 0.19);
  assert.ok(body.flags.configuredPriceBelowCost.length >= 1);
});

test("flag off leaves admin routes hidden and does not meter", async () => {
  process.env.FEATURE_AI_SPEND_METERING = "";
  meter.resetAiSpendMeterForTests();
  const hidden = await call(adminToken, "/api/admin/ai-spend");
  assert.equal(hidden.status, 404);
  const recorded = meter.recordAiProviderCall({
    provider: "gemini",
    model: "gemini-3.8-flash",
    feature: "chat",
    inputTokens: 10,
    outputTokens: 10,
  });
  assert.equal(recorded, null);
  const statusBody = await (await fetch(origin + "/api/status")).json();
  assert.equal(statusBody.stayblzAi.gemini, "unknown");
  assert.equal(statusBody.aiProviders, undefined);
});

test("flag on serves the admin report and updates provider status", async () => {
  process.env.FEATURE_AI_SPEND_METERING = "on";
  meter.installAiSpendMetering();
  status.noteStayblzAiProvider("gemini", "ok", 200);
  const memberDenied = await fetch(origin + "/api/admin/ai-spend", {
    headers: { Authorization: "Bearer " + memberToken },
  });
  assert.equal(memberDenied.status, 403);
  const set = await call(adminToken, "/api/admin/ai-spend/balances", {
    body: { provider: "gemini", balanceUsd: 97.08 },
  });
  assert.equal(set.status, 200);
  assert.equal(set.data.balance.setUsd, 97.08);
  const markup = await call(adminToken, "/api/admin/ai-spend/markups", {
    body: { scope: "pack", key: "starter", multiplier: 1.5 },
  });
  assert.equal(markup.status, 200);
  const reportBody = await call(adminToken, "/api/admin/ai-spend");
  assert.equal(reportBody.status, 200);
  assert.equal(reportBody.data.balances.find((row) => row.provider === "gemini").setUsd, 97.08);
  const live = await (await fetch(origin + "/api/status")).json();
  assert.equal(live.stayblzAi.gemini, "ok");
});
