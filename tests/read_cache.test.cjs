const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-placeholder";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";
process.env.FEATURE_CATALOG_ANY_HORSE = "on";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { fresh, clearFreshCache } = require("../dist/lib/freshCache");

let server;
let origin;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  server.keepAliveTimeout = 120_000;
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(() => new Promise((resolve) => server.close(resolve)));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let gate = Promise.resolve();
const serial = (fn) => {
  const run = gate.then(fn, fn);
  gate = run.then(() => undefined, () => undefined);
  return run;
};

test("a stale public read returns in a few milliseconds and a cold read waits", async () => {
  clearFreshCache();
  let calls = 0;
  const load = () =>
    new Promise((resolve) => {
      calls += 1;
      const delay = calls === 1 ? 80 : 400;
      setTimeout(() => resolve({ n: calls, delay }), delay);
    });
  const opts = { ttlMs: 30, staleMs: 5_000, timeoutMs: 1_000 };
  const coldStart = Date.now();
  const first = await fresh("timing", opts, load);
  const coldMs = Date.now() - coldStart;
  assert.equal(first.n, 1);
  assert.ok(coldMs >= 70, `cold ${coldMs}ms`);
  await wait(40);
  const warmStart = Date.now();
  const second = await fresh("timing", opts, load);
  const warmMs = Date.now() - warmStart;
  assert.equal(second.n, 1);
  assert.ok(warmMs < 30, `warm ${warmMs}ms`);
  await wait(450);
  assert.equal(calls, 2, "the stale hit refreshes in the background");
  console.log(`read cache timings: cold ${coldMs}ms, stale ${warmMs}ms, background refresh counted`);
});

test("racing overview serves the last good page when the next read is slow", async () => serial(async () => {
  clearFreshCache();
  const originalRpc = supabase.rpc;
  const originalFrom = supabase.from;
  let delay = 50;
  supabase.rpc = async (name, args) => {
    await wait(delay);
    return { data: args.p_kind === "racecards" ? [{ id: "r1", name: "Race 1" }] : [], error: null };
  };
  supabase.from = (table) => {
    const builder = {
      select() { return this; },
      eq() { return this; },
      lte() { return this; },
      order() { return this; },
      in() { return this; },
      range() { return Promise.resolve({ data: [], error: table === "racing_days" ? { message: "use fallback" } : null }); },
      limit() { return Promise.resolve({ data: [], error: null }); },
    };
    return builder;
  };
  try {
    const coldStart = Date.now();
    const cold = await fetch(origin + "/api/public/racing-overview");
    const coldMs = Date.now() - coldStart;
    assert.equal(cold.status, 200);
    delay = 5_000;
    const warmStart = Date.now();
    const warm = await fetch(origin + "/api/public/racing-overview");
    const warmMs = Date.now() - warmStart;
    assert.equal(warm.status, 200);
    const body = await warm.json();
    assert.deepEqual(body.sections.racecards, [{ id: "r1", name: "Race 1" }]);
    assert.ok(warmMs < 500, `cached overview ${warmMs}ms (cold ${coldMs}ms)`);
    console.log(`racing overview timings: cold ${coldMs}ms, cached ${warmMs}ms`);
  } finally {
    supabase.rpc = originalRpc;
    supabase.from = originalFrom;
    clearFreshCache();
  }
}));

test("a kept answer is served after the stale window when the refresh fails", async () => {
  clearFreshCache();
  let calls = 0;
  const load = async () => {
    calls += 1;
    if (calls > 1) throw new Error("refresh failed");
    return { n: 1 };
  };
  const opts = { ttlMs: 10, staleMs: 20, timeoutMs: 200, keepLast: true };
  assert.deepEqual(await fresh("keep-last", opts, load), { n: 1 });
  await wait(40);
  assert.deepEqual(await fresh("keep-last", opts, load), { n: 1 });
  await wait(30);
  assert.equal(calls, 2);
});

test("catalog recent reports an error instead of an empty list when the database fails", async () => serial(async () => {
  clearFreshCache();
  const original = supabase.from;
  supabase.from = (table) => {
    if (table !== "auction_hip_index") return original(table);
    const chain = {
      select() { return chain; },
      neq() { return chain; },
      order() { return chain; },
      limit() { return Promise.resolve({ data: null, error: { message: "statement timeout", code: "57014" } }); },
    };
    return chain;
  };
  try {
    const res = await fetch(origin + "/api/catalog/recent");
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.equal(body.code, "catalog_unavailable");
    assert.equal(body.recent, undefined);
  } finally {
    supabase.from = original;
    clearFreshCache();
  }
}));
