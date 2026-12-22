const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.FEATURE_HIP_AI_PAYWALL = "on";
process.env.HIP_AI_FREE_LOOKUPS = "15";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";

const paywall = require("../dist/lib/hipAiPaywall");
const value = require("../dist/lib/hipAiValue");
const winback = require("../dist/lib/paywallWinback");
const stripe = require("../dist/lib/hipAiStripe");

const user = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  paywall.resetHipAiPaywallMemory();
  value.resetHipAiValueMemory();
  winback.resetPaywallWinbackMemory();
  paywall.rememberHipAiViewer({ id: user, emailVerified: true });
  paywall.rememberHipAiViewer({ id: other, emailVerified: true });
});

test("every user sees the same hip, pack, and monthly prices", async () => {
  const first = await paywall.hipAiOffer(user, "hip-a");
  const second = await paywall.hipAiOffer(other, "hip-a");
  assert.equal(first.priceCents, 99);
  assert.equal(first.packPriceCents, 799);
  assert.equal(first.monthPassCents, 999);
  assert.equal(second.priceCents, first.priceCents);
  assert.equal(second.packPriceCents, first.packPriceCents);
});

test("a verified account gets 15 free looks, and a re-view does not use another", async () => {
  for (let i = 0; i < 15; i += 1) await paywall.settleHipAiSuccess(user, `hip-${i}`);
  const spent = await paywall.hipAiOffer(user, "hip-new");
  assert.equal(spent.freeLeft, 0);
  assert.equal(spent.paywall, true);
  await paywall.settleHipAiSuccess(user, "hip-0");
  const again = await paywall.hipAiOffer(user, "hip-0");
  assert.equal(again.unlocked, true);
  assert.equal(again.freeLeft, 0);
});

test("lowering the free count does not reduce an allowance already promised", async () => {
  assert.equal(await paywall.promisedHipAiFreeLookups(user), 15);
  await paywall.setConfiguredHipAiFreeLookups(8);
  assert.equal(await paywall.promisedHipAiFreeLookups(user), 15);
  assert.equal(await paywall.promisedHipAiFreeLookups(other), 8);
});

test("an unverified account does not get free looks", async () => {
  paywall.rememberHipAiViewer({ id: user, emailVerified: false });
  const offer = await paywall.hipAiOffer(user, "hip-a");
  assert.equal(offer.freeLeft, 0);
  assert.equal(offer.paywall, true);
});

test("a pack adds 10 hip credits and a second unlock of the same hip does not spend another", async () => {
  for (let i = 0; i < 15; i += 1) await paywall.settleHipAiSuccess(user, `hip-${i}`);
  await paywall.buyHipAiPack(user, "pack-1");
  const before = await paywall.hipAiOffer(user, "hip-paid");
  assert.equal(before.hipCredits, 10);
  const first = await paywall.holdHipAiPurchase(user, "hip-paid");
  assert.equal(first.ok, true);
  const afterHold = await paywall.hipAiOffer(user, "hip-paid");
  assert.equal(afterHold.hipCredits, 9);
  const second = await paywall.holdHipAiPurchase(user, "hip-paid");
  assert.equal(second.ok, true);
  assert.equal((await paywall.hipAiOffer(user, "hip-paid")).hipCredits, 9);
  await paywall.settleHipAiSuccess(user, "hip-paid");
  const again = await paywall.holdHipAiPurchase(user, "hip-paid");
  assert.equal(again.already, true);
  assert.equal((await paywall.hipAiOffer(user, "hip-paid")).hipCredits, 9);
});

test("a failed analysis returns the held hip credit", async () => {
  for (let i = 0; i < 15; i += 1) await paywall.settleHipAiSuccess(user, `hip-${i}`);
  await paywall.buyHipAiPack(user, "pack-1");
  await paywall.holdHipAiPurchase(user, "hip-fail");
  await paywall.refundHipAiFailure(user, "hip-fail");
  assert.equal((await paywall.hipAiOffer(user, "hip-fail")).hipCredits, 10);
});

test("a monthly pass unlocks hips without spending credits", async () => {
  for (let i = 0; i < 15; i += 1) await paywall.settleHipAiSuccess(user, `hip-${i}`);
  paywall.rememberHipAiCheckout("pi_month", { userId: user, kind: "month_pass", amountCents: 999, status: "open" });
  await paywall.fulfillHipAiCheckout("pi_month");
  const offer = await paywall.hipAiOffer(user, "hip-sale", "sale-jan");
  assert.equal(offer.paywall, false);
  assert.equal(offer.monthPass, true);
  await paywall.settleHipAiSuccess(user, "hip-sale", "sale-jan");
  assert.equal((await paywall.hipAiOffer(user, "hip-sale")).hipCredits, 0);
});

test("live Stripe keys are refused for hip checkout", () => {
  const liveSecret = ["sk", "live", "abcdefghijklmnop"].join("_");
  const livePublishable = ["pk", "live", "abcdefghijklmnop"].join("_");
  const testPublishable = ["pk", "test", "abcdefghijklmnop"].join("_");
  assert.equal(stripe.hipAiStripeSettings({ STRIPE_SECRET_KEY: liveSecret, STRIPE_PUBLISHABLE_KEY: livePublishable }), null);
  assert.equal(stripe.hipAiStripeLiveRefused({ STRIPE_SECRET_KEY: liveSecret, STRIPE_PUBLISHABLE_KEY: testPublishable }), true);
});

test("value tracking records a later-day return and the free-limit share", async () => {
  await value.recordHipAiAnalysis(user, "hip-1", false, Date.parse("2026-12-01T12:00:00Z"));
  await value.recordHipAiAnalysis(user, "hip-1", true, Date.parse("2026-12-01T12:05:00Z"));
  value.shiftHipAiValueClock(user, 2 * 24 * 60 * 60 * 1000);
  await value.recordHipAiAnalysis(user, "hip-2", false, Date.parse("2026-12-03T12:00:00Z"));
  const report = value.hipAiValueReport();
  assert.equal(report.users, 1);
  assert.equal(report.averageFreeAnalyses, 2);
  assert.equal(report.medianHookedAtFree, 1);
  assert.equal(report.returnRateByAnalyses.find((row) => row.bucket === "2-3").returnRate, 1);
});

test("win-back stays off by default and sends at most once in three days when on", async () => {
  process.env.FEATURE_PAYWALL_WINBACK = "";
  winback.notePaywallWinbackEvent(user, "paywall_shown_no_purchase", "Hip 6 at Keeneland Jan");
  assert.equal(await winback.runPaywallWinback(), 0);
  process.env.FEATURE_PAYWALL_WINBACK = "on";
  assert.equal(await winback.runPaywallWinback(Date.now()), 1);
  assert.equal(await winback.runPaywallWinback(Date.now()), 0);
  assert.equal(winback.paywallWinbackReport().sent, 1);
  assert.equal(winback.hipAiBonusLookOpen(user), true);
  process.env.FEATURE_PAYWALL_WINBACK = "";
});
