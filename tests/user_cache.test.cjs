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
  delete process.env.USER_CACHE;
  cache.clearUserCache();
});
