const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";

const { remember, clearFreshCache } = require("../dist/lib/freshCache");
const { lastKnownStartHint } = require("../dist/lib/publicHorseProfile");

const root = path.join(__dirname, "..");

test("hip detail sales and houses stay cached for a short TTL", async () => {
  clearFreshCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    return [{ id: "sale-1" }];
  };
  const opts = { ttlMs: 90_000, staleMs: 5 * 60_000, timeoutMs: 8_000, keepLast: true };
  assert.deepEqual(await remember("auction-sales-all", opts, load), [{ id: "sale-1" }]);
  assert.deepEqual(await remember("auction-sales-all", opts, load), [{ id: "sale-1" }]);
  assert.deepEqual(await remember("auction-houses-all", opts, async () => [{ id: "house-1" }]), [{ id: "house-1" }]);
  assert.equal(loads, 1);
  clearFreshCache();
});

test("stallion detail reuses a 60s remembered answer", async () => {
  clearFreshCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { id: "stallion-1", name: "Sample" };
  };
  const opts = { ttlMs: 60_000, staleMs: 5 * 60_000, timeoutMs: 6_000, keepLast: true };
  const key = "stallions:profile:stallion-1::0";
  assert.deepEqual(await remember(key, opts, load), { id: "stallion-1", name: "Sample" });
  assert.deepEqual(await remember(key, opts, load), { id: "stallion-1", name: "Sample" });
  assert.equal(loads, 1);
  clearFreshCache();
});

test("a cold horse profile does not start a live FormFav runner search", async () => {
  const hint = await lastKnownStartHint("gallops", "No Such Horse");
  assert.deepEqual(hint, []);
});

test("route sources keep the short caches and bound the entries-ahead scan", () => {
  const auction = fs.readFileSync(path.join(root, "src/routes/auction.ts"), "utf8");
  const stallions = fs.readFileSync(path.join(root, "src/routes/stallionsPublic.ts"), "utf8");
  const history = fs.readFileSync(path.join(root, "src/lib/publicHorseHistory.ts"), "utf8");
  const ahead = fs.readFileSync(path.join(root, "src/lib/entriesAheadCards.ts"), "utf8");
  const claim = fs.readFileSync(path.join(root, "src/lib/claimValueProfile.ts"), "utf8");
  assert.match(auction, /export async function loadSales/);
  assert.match(auction, /export async function loadHouses/);
  assert.match(auction, /auction-sales-all/);
  assert.match(auction, /auction-houses-all/);
  assert.match(stallions, /stallions:profile:/);
  assert.match(stallions, /ttlMs: 60_000/);
  assert.match(ahead, /ENTRIES_AHEAD_LIMIT = 80/);
  assert.match(ahead, /\.gte\("race_date", today\)/);
  assert.match(history, /loadEntriesAheadCards/);
  assert.doesNotMatch(history, /entries_ahead_cards"\)\.select\("race_date,code,track_name,races"\)\.limit\(800\)/);
  assert.doesNotMatch(claim, /entries_ahead_cards"\)\.select\("race_date,track_slug,track_name,races"\)\.gte\("race_date", today\)\.limit\(400\)/);
});
