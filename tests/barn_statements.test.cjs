const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BARN_ASSISTANT;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const clientA = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, token, stableA, horseId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  await db.query("insert into billing_clients(id, stable_id, name, email, created_by) values ($1, $2, 'Ada', 'ada@example.test', $3)", [clientA, stableA, ann]);
  horseId = (await db.query("insert into member_horses(stable_id, inventory, tracking, created_by) values ($1, $2, '{}', $3) returning id", [stableA, { horseName: "Golden Gate", photo: { version: "v1" } }, ann])).rows[0].id;
  await db.query("insert into billing_horse_owners(horse_id, client_id, stable_id, share_bps) values ($1, $2, $3, 5000)", [horseId, clientA, stableA]);
  await db.query(
    `insert into billing_charges (stable_id, horse_id, horse_name, category, description, quantity, unit_cents, amount_cents, service_on, created_by)
     values ($1, $2, 'Golden Gate', 'board', 'December board', 1, 80000, 80000, '2026-12-01', $3)`,
    [stableA, horseId, ann],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  delete process.env.FEATURE_BARN_ASSISTANT;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token, "X-Stayblz-Stable": stableA } });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("owner statements stay hidden until the flag is on, then show share and photo", async () => {
  assert.equal((await call(`/api/workspace/billing/statements/${horseId}`)).status, 404);
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const statement = await call(`/api/workspace/billing/statements/${horseId}?clientId=${clientA}`);
  assert.equal(statement.status, 200, JSON.stringify(statement.data));
  assert.equal(statement.data.horse.name, "Golden Gate");
  assert.match(statement.data.horse.photoUrl, /inventory-photos/);
  assert.equal(statement.data.partners[0].shareBps, 5000);
  assert.equal(statement.data.charges[0].ownerCents, 40000);
});
