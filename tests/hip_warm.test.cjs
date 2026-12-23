const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-placeholder";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";

const { hipSaleWorthWarming } = require("../dist/routes/auction");
const { fresh, fillFresh, clearFreshCache } = require("../dist/lib/freshCache");

test("hip warm-up keeps sales that already have hips and skips catalog-only and finished sales", () => {
  assert.equal(hipSaleWorthWarming({ id: "sale-1", when: "upcoming", hipCount: 12 }), true);
  assert.equal(hipSaleWorthWarming({ id: "sale-2", when: "live", listedHips: 4 }), true);
  assert.equal(hipSaleWorthWarming({ id: "sale-3", when: "upcoming", hipCount: 0, listedHips: 0, catalogUrl: "https://example.test/catalog" }), false);
  assert.equal(hipSaleWorthWarming({ id: "sale-4", when: "past", hipCount: 40 }), false);
  assert.equal(hipSaleWorthWarming({ id: "cal~keeneland~2027~jan", when: "upcoming", hipCount: 100 }), false);
});

test("a warmed hip page, including a later page, stays fresh for five minutes and a fill waits for the load", async () => {
  clearFreshCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { n: loads };
  };
  const opts = { ttlMs: 5 * 60_000, staleMs: 30 * 60_000, timeoutMs: 8_000, keepLast: true };
  const first = await fillFresh("auction-hips:sale:0:200::", load);
  const later = await fillFresh("auction-hips:sale:1:200::", load);
  const second = await fresh("auction-hips:sale:0:200::", opts, load);
  const next = await fresh("auction-hips:sale:1:200::", opts, load);
  assert.deepEqual(first, { n: 1 });
  assert.deepEqual(later, { n: 2 });
  assert.deepEqual(second, { n: 1 });
  assert.deepEqual(next, { n: 2 });
  assert.equal(loads, 2);
  clearFreshCache();
});

test("a sale detail cache returns the last good payload while a refresh is outstanding", async () => {
  clearFreshCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    if (loads > 1) throw new Error("database_busy");
    return { sale: { id: "sale-1" }, listed: true };
  };
  const opts = { ttlMs: 30_000, staleMs: 5 * 60_000, timeoutMs: 200, keepLast: true };
  assert.deepEqual(await fresh("auction-sale:sale-1", opts, load), { sale: { id: "sale-1" }, listed: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const held = await fresh("auction-sale:sale-1", { ...opts, ttlMs: 1 }, load);
  assert.deepEqual(held, { sale: { id: "sale-1" }, listed: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(loads, 2);
  clearFreshCache();
});
