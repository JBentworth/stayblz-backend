const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.FEATURE_HIP_AI_PAYWALL = "on";
process.env.HIP_AI_PRICE_ARMS = "60,79,99";
process.env.HIP_AI_FREE_LOOKUPS = "15";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";

const paywall = require("../dist/lib/hipAiPaywall");

const user = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  paywall.resetHipAiPaywallMemory();
  paywall.rememberHipAiViewer({ id: user, emailVerified: true });
  paywall.rememberHipAiViewer({ id: other, emailVerified: true });
});

test("price arm stays the same for a user", async () => {
  const first = await paywall.assignHipAiArm(user);
  const again = await paywall.assignHipAiArm(user);
  assert.equal(again.id, first.id);
  assert.ok([60, 79, 99].includes(first.priceCents));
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

test("an unverified account does not get free looks", async () => {
  paywall.rememberHipAiViewer({ id: user, emailVerified: false });
  const offer = await paywall.hipAiOffer(user, "hip-a");
  assert.equal(offer.freeLeft, 0);
  assert.equal(offer.paywall, true);
});

test("a purchase holds credits once and a second buy does not charge again", async () => {
  for (let i = 0; i < 15; i += 1) await paywall.settleHipAiSuccess(user, `hip-${i}`);
  await paywall.buyHipAiPack(user, "pack-1");
  const arm = await paywall.assignHipAiArm(user);
  const before = await paywall.walletBalance(user);
  assert.equal(before, arm.priceCents * 10);
  const first = await paywall.holdHipAiPurchase(user, "hip-paid");
  assert.equal(first.ok, true);
  const afterHold = await paywall.walletBalance(user);
  assert.equal(afterHold, before - arm.priceCents);
  const second = await paywall.holdHipAiPurchase(user, "hip-paid");
  assert.equal(second.ok, true);
  assert.equal(await paywall.walletBalance(user), afterHold);
  await paywall.settleHipAiSuccess(user, "hip-paid");
  const again = await paywall.holdHipAiPurchase(user, "hip-paid");
  assert.equal(again.already, true);
  assert.equal(await paywall.walletBalance(user), afterHold);
});

test("a failed analysis refunds the held credits", async () => {
  for (let i = 0; i < 15; i += 1) await paywall.settleHipAiSuccess(user, `hip-${i}`);
  await paywall.buyHipAiPack(user, "pack-1");
  const before = await paywall.walletBalance(user);
  const held = await paywall.holdHipAiPurchase(user, "hip-fail");
  assert.equal(held.ok, true);
  await paywall.refundHipAiFailure(user, "hip-fail");
  assert.equal(await paywall.walletBalance(user), before);
});

test("a cached re-view stays free after the hip is unlocked", async () => {
  for (let i = 0; i < 15; i += 1) await paywall.settleHipAiSuccess(user, `hip-${i}`);
  await paywall.buyHipAiPack(user, "pack-1");
  await paywall.holdHipAiPurchase(user, "hip-cached");
  await paywall.settleHipAiSuccess(user, "hip-cached");
  const balance = await paywall.walletBalance(user);
  await paywall.settleHipAiSuccess(user, "hip-cached");
  assert.equal(await paywall.walletBalance(user), balance);
  const offer = await paywall.hipAiOffer(user, "hip-cached");
  assert.equal(offer.unlocked, true);
  assert.equal(offer.paywall, false);
});

test("a sale pass unlocks hips in that sale without spending credits", async () => {
  for (let i = 0; i < 15; i += 1) await paywall.settleHipAiSuccess(user, `hip-${i}`);
  await paywall.buyHipAiSalePass(user, "sale-jan", "pass-1");
  const offer = await paywall.hipAiOffer(user, "hip-sale", "sale-jan");
  assert.equal(offer.paywall, false);
  assert.equal(offer.salePass, true);
  await paywall.settleHipAiSuccess(user, "hip-sale", "sale-jan");
  assert.equal(await paywall.walletBalance(user), 0);
});
