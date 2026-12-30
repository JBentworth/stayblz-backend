// Remaining nominations, Challenge, and horse-media reads: shared caches, write invalidation,
// and the same response shapes after the cold-path query cuts.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
require("./support/challengeAccess.cjs").allowChallengeTestUsers();
process.env.FRESH_CACHE = "on";
process.env.USER_CACHE = "on";
process.env.MEDIA_LOOKUP_CACHE = "on";
process.env.HORSE_MEDIA_CACHE = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");
const { clearFreshCache } = require("../dist/lib/freshCache");
const { dropChallengeReads } = require("../dist/lib/challenge/readCache");
const { clearUserCache } = require("../dist/lib/userCache");
const { clearMediaLookupCache } = require("../dist/lib/mediaLookupCache");
const { clearHorseMediaCache } = require("../dist/lib/horseMediaCache");

let database, db, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
  token = auth.createSession({
    id: CHALLENGE_DEMO_OWNERS[0].id,
    username: CHALLENGE_DEMO_OWNERS[0].email,
    displayName: "Riley Hart",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[0].email,
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("concurrent Challenge page reads share one warm answer", async () => {
  clearFreshCache();
  dropChallengeReads();
  const paths = [
    "/api/challenge/config",
    "/api/challenge/slots",
    "/api/challenge/pool-summary",
    "/api/challenge/activity",
    "/api/challenge/my-barn",
    "/api/challenge/payout-ledger",
  ];
  const first = await Promise.all(
    paths.map(async (path) => {
      const res = await fetch(origin + path, { headers: { authorization: "Bearer " + token } });
      assert.equal(res.status, 200, path);
      return res.json();
    }),
  );
  const started = Date.now();
  const second = await Promise.all(
    paths.map(async (path) => {
      const res = await fetch(origin + path, { headers: { authorization: "Bearer " + token } });
      assert.equal(res.status, 200, path);
      assert.match(String(res.headers.get("server-timing") || ""), /challenge-/);
      return res.json();
    }),
  );
  assert.ok(Date.now() - started < 250, "warm Challenge reads should stay under 250ms in process");
  assert.equal(first[0].activeQuarter, second[0].activeQuarter);
  assert.equal(typeof first[1].nextSlotNumber, "number");
  assert.equal(first[2].bonusPool, second[2].bonusPool);
  assert.ok(Array.isArray(first[3].events));
  assert.equal(first[4].divisions.length, 4);
  assert.ok(Array.isArray(first[5].horses));
});

test("Challenge writes drop the shared read cache", async () => {
  const { rememberChallengeRead, challengeReadKey } = require("../dist/lib/challenge/readCache");
  dropChallengeReads();
  let loads = 0;
  const key = challengeReadKey("config");
  await rememberChallengeRead(key, async () => {
    loads += 1;
    return { warmed: loads };
  });
  await rememberChallengeRead(key, async () => {
    loads += 1;
    return { warmed: loads };
  });
  assert.equal(loads, 1);
  dropChallengeReads();
  const again = await rememberChallengeRead(key, async () => {
    loads += 1;
    return { warmed: loads };
  });
  assert.equal(again.warmed, 2);
});
