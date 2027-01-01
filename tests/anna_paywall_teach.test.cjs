const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_BARN_ASSISTANT = "on";
process.env.FEATURE_ANNA_PRICING = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  delete process.env.FEATURE_BARN_ASSISTANT;
  delete process.env.FEATURE_ANNA_PRICING;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function chat(path, message) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Stayblz-Stable": stableA },
    body: JSON.stringify({ message, route: "/workspace/billing" }),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("teach mode answers before Anna is approved", async () => {
  const taught = await chat("/api/workspace/billing/assistant/chat", "How do I send an invoice?");
  assert.equal(taught.status, 200, JSON.stringify(taught.data));
  assert.match(taught.data.reply, /invoice/i);
  const globalTaught = await chat("/api/ai/assistant/chat", "How do I send an invoice?");
  assert.equal(globalTaught.status, 200, JSON.stringify(globalTaught.data));
  assert.match(globalTaught.data.reply, /invoice/i);
});

test("a billing write still waits for Anna approval", async () => {
  const blocked = await chat("/api/workspace/billing/assistant/chat", "Bill all my owners on the 1st of every month for board $800");
  assert.equal(blocked.status, 402, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, "FEATURE_CONSENT_REQUIRED");
  const globalBlocked = await chat("/api/ai/assistant/chat", "Send a reminder to everyone 15+ days late");
  assert.equal(globalBlocked.status, 402, JSON.stringify(globalBlocked.data));
  assert.equal(globalBlocked.data.code, "FEATURE_CONSENT_REQUIRED");
});
