const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-placeholder";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";

const { fresh, fillFresh, clearFreshCache } = require("../dist/lib/freshCache");
const { dropAuctionSaleReads } = require("../dist/lib/auction/saleCache");

test("identical hip page reads share one load", async () => {
  clearFreshCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    await new Promise((resolve) => setTimeout(resolve, 40));
    return { page: 1, n: loads };
  };
  const opts = { ttlMs: 5 * 60_000, staleMs: 30 * 60_000, timeoutMs: 8_000, keepLast: true };
  const [first, second] = await Promise.all([
    fresh("auction-hips:sale-1:1:200::", opts, load),
    fresh("auction-hips:sale-1:1:200::", opts, load),
  ]);
  assert.deepEqual(first, { page: 1, n: 1 });
  assert.deepEqual(second, { page: 1, n: 1 });
  assert.equal(loads, 1);
  clearFreshCache();
});

test("a later hip page stays cached the same way as page 0", async () => {
  clearFreshCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { page: 2, n: loads };
  };
  const opts = { ttlMs: 5 * 60_000, staleMs: 30 * 60_000, timeoutMs: 8_000, keepLast: true };
  await fillFresh("auction-hips:sale-1:2:200::", load);
  const again = await fresh("auction-hips:sale-1:2:200::", opts, load);
  assert.deepEqual(again, { page: 2, n: 1 });
  assert.equal(loads, 1);
  clearFreshCache();
});

test("a catalog write drops every cached hip page and sale read for that sale", async () => {
  clearFreshCache();
  const opts = { ttlMs: 60_000, staleMs: 60_000, timeoutMs: 1_000, keepLast: true };
  await fillFresh("auction-hips:sale-1:0:200::", async () => ({ page: 0 }));
  await fillFresh("auction-hips:sale-1:1:200::", async () => ({ page: 1 }));
  await fillFresh("auction-sale:sale-1", async () => ({ sale: { id: "sale-1" } }));
  await fillFresh("auction-sale-row:sale-1", async () => ({ id: "sale-1" }));
  await fillFresh("auction-hip-count:sale-1", async () => 12);
  await fillFresh("auction-sales::0:200", async () => ({ sales: [] }));
  dropAuctionSaleReads("sale-1");
  let loads = 0;
  assert.deepEqual(await fresh("auction-hips:sale-1:1:200::", opts, async () => {
    loads += 1;
    return { page: 1, fresh: true };
  }), { page: 1, fresh: true });
  assert.equal(loads, 1);
  clearFreshCache();
});
