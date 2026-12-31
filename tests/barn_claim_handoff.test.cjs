const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BARN_RACING_BOOKS;

const handoff = require("../dist/lib/barnClaimHandoff");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA, horseId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  horseId = (await db.query("insert into member_horses(stable_id, inventory, tracking, created_by) values ($1, $2, '{}', $3) returning id", [stableA, { horseName: "Golden Gate" }, ann])).rows[0].id;
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  delete process.env.FEATURE_BARN_RACING_BOOKS;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Stayblz-Stable": stableA },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("stored results do not count a claiming price as a completed claim", () => {
  assert.equal(handoff.claimFromStoredResult({ claimingPrice: 16000, finish: 1 }), null);
  assert.equal(handoff.claimFromStoredResult({ claimed: true, raceDate: "2026-12-01", newOwner: "New Barn" }).newOwner, "New Barn");
});

test("claim handoff stays hidden, then waits for confirm and can be reversed", async () => {
  assert.equal((await call("/api/workspace/billing/claim-handoffs")).status, 404);
  process.env.FEATURE_BARN_RACING_BOOKS = "on";
  const note = await call("/api/workspace/billing/claim-handoffs");
  assert.equal(note.status, 200);
  assert.equal(note.data.claimsFromResults, false);
  const blocked = await call("/api/workspace/billing/claim-handoffs", {
    method: "POST",
    body: { horseId, raceDate: "2026-12-20", newOwnerName: "New Owner" },
  });
  assert.equal(blocked.status, 400);
  const saved = await call("/api/workspace/billing/claim-handoffs", {
    method: "POST",
    body: { horseId, raceDate: "2026-12-20", newOwnerName: "New Owner", confirm: true },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.sent, false);
  assert.equal(saved.data.status, "claimed");
  const status = await db.query("select status, started_on from barn_horse_status_events where horse_id=$1 order by created_at", [horseId]);
  assert.equal(status.rows[0].status, "claimed");
  const reversed = await call("/api/workspace/billing/claim-handoffs", {
    method: "POST",
    body: { horseId, raceDate: "2026-12-20", newOwnerName: "New Owner", voided: true, confirm: true },
  });
  assert.equal(reversed.status, 200, JSON.stringify(reversed.data));
  assert.equal(reversed.data.status, "in_barn");
});
