// GET /api/avatars/lookup: per-id cache, coalescing, and a non-503 fallback when the database is slow.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FRESH_CACHE = "on";
process.env.AVATAR_LOOKUP_TIMEOUT_MS = "80";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { dropAvatarLookupCache } = require("../dist/lib/avatarLookup");

const owner = "a1111111-1111-4111-8111-111111111111";
const viewer = "b2222222-2222-4222-8222-222222222222";
const tokens = {};
let db, database, server, origin, avatarReads, accountReads;
const originals = {};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const version = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, first] of [[owner, "Olive"], [viewer, "Victor"]]) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set first_name=$2, last_name='Test' where id=$1", [id, first]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${first} Test`, role: "member", email });
  }
  await db.query(
    "insert into account_avatars(account_id, path, content_type, size_bytes) values($1,$2,'image/jpeg',120)",
    [owner, `avatars/${owner}/${version}`],
  );
  originals.from = supabase.from.bind(supabase);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  supabase.from = originals.from;
  Object.values(tokens).forEach((token) => auth.destroySession(token));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});
beforeEach(() => {
  dropAvatarLookupCache();
  avatarReads = 0;
  accountReads = 0;
  supabase.from = originals.from;
  process.env.AVATAR_LOOKUP_TIMEOUT_MS = "80";
});

async function lookup(ids) {
  const started = Date.now();
  const response = await fetch(origin + "/api/avatars/lookup?ids=" + ids.join(","), {
    headers: { Authorization: "Bearer " + tokens[viewer] },
  });
  return { status: response.status, data: await response.json().catch(() => null), ms: Date.now() - started };
}

function countReads() {
  supabase.from = (table) => {
    if (table === "account_avatars") avatarReads++;
    if (table === "accounts") accountReads++;
    return originals.from(table);
  };
}

function delayReads(ms, fail) {
  supabase.from = (table) => {
    const query = originals.from(table);
    if (table !== "account_avatars" && table !== "accounts") return query;
    const then = query.then.bind(query);
    query.then = (resolve, reject) =>
      wait(ms).then(() => {
        if (table === "account_avatars") avatarReads++;
        if (table === "accounts") accountReads++;
        if (fail) return resolve({ data: null, error: { message: "slow", code: "57014" } });
        return then(resolve, reject);
      }, reject);
    return query;
  };
}

test("lookup batches indexed reads and remembers each account id", async () => {
  countReads();
  const first = await lookup([owner, viewer]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual(first.data, { avatars: { [owner]: version } });
  assert.equal(avatarReads, 1);
  assert.equal(accountReads, 1);
  const second = await lookup([viewer, owner]);
  assert.equal(second.status, 200);
  assert.deepEqual(second.data, { avatars: { [owner]: version } });
  assert.equal(avatarReads, 1, "warm lookup does not read account_avatars again");
  assert.equal(accountReads, 1, "warm lookup does not read accounts again");
  assert.ok(second.ms < 200, `warm lookup ${second.ms}ms`);
});

test("concurrent lookups of the same ids share one database round", async () => {
  delayReads(40, false);
  const burst = await Promise.all(Array.from({ length: 5 }, () => lookup([owner, viewer])));
  assert.deepEqual(burst.map((row) => row.status), [200, 200, 200, 200, 200]);
  assert.deepEqual(burst[0].data, { avatars: { [owner]: version } });
  assert.equal(avatarReads, 1, "five concurrent lookups share one avatar read");
  assert.equal(accountReads, 1, "five concurrent lookups share one account read");
});

test("a slow or failing lookup answers 200 from cache or an empty map, never 503", async () => {
  countReads();
  const warm = await lookup([owner]);
  assert.equal(warm.status, 200);
  assert.deepEqual(warm.data, { avatars: { [owner]: version } });

  dropAvatarLookupCache();
  delayReads(250, false);
  const slow = await lookup([owner, viewer]);
  assert.equal(slow.status, 200, JSON.stringify(slow.data));
  assert.deepEqual(slow.data, { avatars: {} });
  assert.ok(slow.ms < 200, `slow lookup fallback ${slow.ms}ms`);

  dropAvatarLookupCache();
  delayReads(10, true);
  const failed = await lookup([owner]);
  assert.equal(failed.status, 200, JSON.stringify(failed.data));
  assert.notEqual(failed.status, 503);
  assert.deepEqual(failed.data, { avatars: {} });
});
