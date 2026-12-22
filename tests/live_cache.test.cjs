// A member's schedule is remembered for a minute. The second call does not read the race catalog again.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
process.env.SCHEDULE_CACHE_FRESH_MS = "60000";
process.env.SCHEDULE_CACHE_STALE_MS = "120000";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";
let database;
let server;
let origin;
let token;
let reads = 0;
let delayMs = 0;

before(async () => {
  database = await installDatabase(supabase);
  const inner = supabase.from.bind(supabase);
  supabase.from = (table) => {
    reads += 1;
    const query = inner(table);
    if (!delayMs) return query;
    const wait = delayMs;
    const originalThen = query.then.bind(query);
    query.then = (ok, err) => new Promise((resolve) => setTimeout(resolve, wait)).then(() => originalThen(ok, err));
    return query;
  };
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
  await database.db.query("select public.ensure_account($1)", [owner]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  // The test moves the clock ahead, which can leave the database an 11 minute timer. Closing it lets the process end.
  await database.close();
});

test("a warm my-schedule answer is the cached one and does not read the race catalog again", async () => {
  const load = async () => {
    const started = Date.now();
    const response = await fetch(origin + "/api/nominations/my-schedule?window=week", {
      headers: { Authorization: "Bearer " + token },
    });
    const body = await response.json();
    return { status: response.status, body, ms: Date.now() - started };
  };
  reads = 0;
  const cold = await load();
  assert.equal(cold.status, 200, JSON.stringify(cold.body));
  assert.ok(reads > 0, "the first call reads the database");
  assert.ok(Array.isArray(cold.body.schedule));
  reads = 0;
  const warm = await load();
  assert.equal(warm.status, 200);
  assert.equal(reads, 0, "a warm call reuses the member answer and the race catalog");
  assert.ok(warm.ms < 2000, `warm ${warm.ms}ms`);
  assert.deepEqual(warm.body, cold.body);
  process.env.SCHEDULE_CACHE_FRESH_MS = "1";
  await new Promise((resolve) => setTimeout(resolve, 20));
  delayMs = 400;
  const stale = await load();
  delayMs = 0;
  assert.equal(stale.status, 200);
  assert.deepEqual(stale.body, cold.body);
  assert.ok(stale.ms < 2000, `stale ${stale.ms}ms`);
  await new Promise((resolve) => setTimeout(resolve, 500));

  // Past 10 minutes the old answer is never shown again, not even once: access may have ended meanwhile.
  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 60_000;
  delayMs = 400;
  try {
    const old = await load();
    assert.equal(old.status, 200);
    assert.ok(old.ms >= 350, `waited for a new answer, ${old.ms}ms`);
  } finally {
    delayMs = 0;
    Date.now = realNow;
  }
});
