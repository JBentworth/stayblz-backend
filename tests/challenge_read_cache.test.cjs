const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");
const { clearFreshCache } = require("../dist/lib/freshCache");
const { CHALLENGE_READ_TTL_MS } = require("../dist/lib/challenge/readCache");

let database, db, server, origin, admin, originalFrom;

before(async () => {
  database = await installDatabase(supabase);
  originalFrom = supabase.from.bind(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  const adminId = "c0a1ad00-1111-4111-8111-111111111111";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [adminId, "challenge.admin@example.test"]);
  await db.query("update accounts set platform_role='admin', first_name='Ada', last_name='Admin' where id=$1", [adminId]);
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
  admin = auth.createSession({
    id: adminId,
    username: "challenge.admin@example.test",
    displayName: "Ada Admin",
    role: "admin",
    email: "challenge.admin@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  if (originalFrom) supabase.from = originalFrom;
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
});

async function get(path) {
  const res = await fetch(origin + path);
  return { status: res.status, body: await res.json() };
}

function wrapConfigReads(delayMs = 0) {
  let reads = 0;
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table !== "challenge_config") return query;
    reads += 1;
    if (!delayMs) return query;
    const maybeSingle = query.maybeSingle.bind(query);
    query.maybeSingle = async () => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return maybeSingle();
    };
    return query;
  };
  return {
    count: () => reads,
    restore() {
      if (originalFrom) supabase.from = originalFrom;
    },
  };
}

test("Challenge public reads keep a 20s TTL", () => {
  assert.equal(CHALLENGE_READ_TTL_MS, 20_000);
});

test("GET /api/challenge/config serves a cache hit without another challenge_config read", async () => {
  clearFreshCache();
  const first = await get("/api/challenge/config");
  assert.equal(first.status, 200);
  assert.equal(first.body.foundingStallionSlots, 50);
  const probe = wrapConfigReads();
  try {
    const second = await get("/api/challenge/config");
    assert.equal(second.status, 200);
    assert.equal(second.body.pursePoolSplit, first.body.pursePoolSplit);
    assert.equal(probe.count(), 0);
  } finally {
    probe.restore();
  }
});

test("concurrent Challenge config reads share one in-flight challenge_config load", async () => {
  clearFreshCache();
  const probe = wrapConfigReads(80);
  try {
    const [a, b, c] = await Promise.all([
      get("/api/challenge/config"),
      get("/api/challenge/config"),
      get("/api/challenge/config"),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(c.status, 200);
    assert.equal(probe.count(), 1);
  } finally {
    probe.restore();
  }
});

test("admin config update drops the Challenge read cache", async () => {
  clearFreshCache();
  const beforeUpdate = await get("/api/challenge/config");
  assert.equal(beforeUpdate.status, 200);
  const nextFee = beforeUpdate.body.founding1Fee === 500 ? 525 : 500;
  const patched = await fetch(origin + "/api/challenge/admin/config", {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ founding1Fee: nextFee }),
  });
  assert.equal(patched.status, 200);
  const afterUpdate = await get("/api/challenge/config");
  assert.equal(afterUpdate.status, 200);
  assert.equal(afterUpdate.body.founding1Fee, nextFee);
  const restored = await fetch(origin + "/api/challenge/admin/config", {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ founding1Fee: 500 }),
  });
  assert.equal(restored.status, 200);
});

test("pool-summary, leaderboard, and activity reuse a warm Challenge cache", async () => {
  clearFreshCache();
  const pool = await get("/api/challenge/pool-summary");
  const board = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG");
  const activity = await get("/api/challenge/activity");
  assert.equal(pool.status, 200);
  assert.equal(board.status, 200);
  assert.equal(activity.status, 200);
  const probe = wrapConfigReads();
  try {
    const poolAgain = await get("/api/challenge/pool-summary");
    const boardAgain = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG");
    const activityAgain = await get("/api/challenge/activity");
    assert.equal(poolAgain.body.grossInflows, pool.body.grossInflows);
    assert.equal(boardAgain.body.horses.length, board.body.horses.length);
    assert.equal(activityAgain.body.events.length, activity.body.events.length);
    assert.equal(probe.count(), 0);
  } finally {
    probe.restore();
  }
});
