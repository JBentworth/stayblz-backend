const { test } = require("node:test");
const assert = require("node:assert/strict");

test("a saved answer is reused until that person writes", async () => {
  process.env.USER_CACHE = "on";
  const cache = require("../dist/lib/userCache");
  cache.clearUserCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { n: loads };
  };
  const first = await cache.rememberUser("person-1", "alerts", load);
  const second = await cache.rememberUser("person-1", "alerts", load);
  assert.deepEqual(first, { n: 1 });
  assert.deepEqual(second, { n: 1 });
  cache.forgetUser("person-1");
  const third = await cache.rememberUser("person-1", "alerts", load);
  assert.deepEqual(third, { n: 2 });
  cache.storeUser("person-1", "growth", { kept: true });
  cache.forgetUserKey("person-1", "alerts");
  const fourth = await cache.rememberUser("person-1", "alerts", load);
  assert.deepEqual(fourth, { n: 3 });
  assert.deepEqual(cache.peekUser("person-1", "growth"), { kept: true });
  delete process.env.USER_CACHE;
  cache.clearUserCache();
});

test("a stale per-person answer is returned while the next read refreshes", async () => {
  process.env.USER_CACHE = "on";
  const cache = require("../dist/lib/userCache");
  cache.clearUserCache();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { n: loads };
  };
  try {
    const first = await cache.rememberUser("person-2", "growth", load);
    assert.deepEqual(first, { n: 1 });
    now += 21_000;
    const stale = await cache.rememberUser("person-2", "growth", load);
    assert.deepEqual(stale, { n: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(loads, 2);
    const refreshed = await cache.rememberUser("person-2", "growth", load);
    assert.deepEqual(refreshed, { n: 2 });
  } finally {
    Date.now = realNow;
    delete process.env.USER_CACHE;
    cache.clearUserCache();
  }
});

test("a read that started before a write does not bring the old answer back", async () => {
  process.env.USER_CACHE = "on";
  const cache = require("../dist/lib/userCache");
  cache.clearUserCache();
  try {
    let finishOld;
    const old = cache.rememberUser("person-3", "messages:personal:", () => new Promise((resolve) => { finishOld = resolve; }));
    cache.forgetUser("person-3");
    const fresh = await cache.rememberUser("person-3", "messages:personal:", async () => "new");
    assert.equal(fresh, "new");
    finishOld("old");
    assert.equal(await old, "old");
    assert.equal(await cache.rememberUser("person-3", "messages:personal:", async () => "loaded again"), "new");
  } finally {
    delete process.env.USER_CACHE;
    cache.clearUserCache();
  }
});

test("a caller can keep a per-person answer longer than the default window", async () => {
  process.env.USER_CACHE = "on";
  const cache = require("../dist/lib/userCache");
  cache.clearUserCache();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { n: loads };
  };
  try {
    assert.deepEqual(await cache.rememberUser("person-5", "assistant-proactive:", load, 45_000), { n: 1 });
    now += 21_000;
    assert.deepEqual(await cache.rememberUser("person-5", "assistant-proactive:", load, 45_000), { n: 1 });
    assert.equal(loads, 1);
    now += 25_000;
    assert.deepEqual(await cache.rememberUser("person-5", "assistant-proactive:", load, 45_000), { n: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(loads, 2);
  } finally {
    Date.now = realNow;
    delete process.env.USER_CACHE;
    cache.clearUserCache();
  }
});

test("a failed read is not remembered", async () => {
  process.env.USER_CACHE = "on";
  const cache = require("../dist/lib/userCache");
  cache.clearUserCache();
  try {
    await assert.rejects(cache.rememberUser("person-4", "alerts", async () => { throw new Error("down"); }), /down/);
    assert.equal(await cache.rememberUser("person-4", "alerts", async () => "up"), "up");
  } finally {
    delete process.env.USER_CACHE;
    cache.clearUserCache();
  }
});
