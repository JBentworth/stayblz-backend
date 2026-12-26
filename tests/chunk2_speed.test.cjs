const { test } = require("node:test");
const assert = require("node:assert/strict");

test("challenge read cache coalesces concurrent loads and drops on write", async () => {
  process.env.FRESH_CACHE = "on";
  const { rememberChallengeRead, dropChallengeReads, challengeReadKey } = require("../dist/lib/challenge/readCache");
  const { clearFreshCache } = require("../dist/lib/freshCache");
  clearFreshCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { ok: true, loads };
  };
  const key = challengeReadKey("leaderboard", { period: "ytd", division: "ALL", breed: "ALL" });
  const [first, second] = await Promise.all([rememberChallengeRead(key, load), rememberChallengeRead(key, load)]);
  assert.deepEqual(first, second);
  assert.equal(loads, 1);
  const third = await rememberChallengeRead(key, load);
  assert.equal(third.loads, 1);
  dropChallengeReads();
  const fourth = await rememberChallengeRead(key, load);
  assert.equal(fourth.loads, 2);
  delete process.env.FRESH_CACHE;
  clearFreshCache();
});

test("horse media cache reuses downloaded bytes", async () => {
  process.env.HORSE_MEDIA_CACHE = "on";
  const { rememberHorseMedia, clearHorseMediaCache } = require("../dist/lib/horseMediaCache");
  clearHorseMediaCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    return Buffer.from("photo-bytes");
  };
  const first = await rememberHorseMedia("horses/a.jpg", "image/jpeg", load);
  const second = await rememberHorseMedia("horses/a.jpg", "image/jpeg", load);
  assert.equal(loads, 1);
  assert.equal(first.etag, second.etag);
  assert.deepEqual(second.body, Buffer.from("photo-bytes"));
  delete process.env.HORSE_MEDIA_CACHE;
  clearHorseMediaCache();
});
