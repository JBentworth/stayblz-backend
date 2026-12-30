const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
require("./support/challengeAccess.cjs").allowChallengeTestUsers();

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");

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
});

test("speed migration adds Challenge, Virtual Stayblz, and Team tasks read helpers", async () => {
  const sql = fs.readFileSync("migrations/202612310004_challenge_racing_tasks_speed.sql", "utf8");
  assert.match(sql, /team_task_board_counts/);
  assert.match(sql, /virtual_horse_entry_counts_for/);
  const counts = await db.query("select public.team_task_board_counts() as counts");
  assert.equal(typeof counts.rows[0].counts, "object");
  const entries = await db.query("select public.virtual_horse_entry_counts_for($1::uuid[]) as rows", [[]]);
  assert.ok(Array.isArray(entries.rows[0].rows));
});

test("four Challenge leaderboard divisions share one ranked board", async () => {
  const divisions = ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"];
  const bodies = await Promise.all(
    divisions.map(async (division) => {
      const res = await fetch(`${origin}/api/challenge/leaderboard?quarter=2027-Q1&division=${division}`, {
        headers: { authorization: "Bearer " + token },
      });
      assert.equal(res.status, 200);
      return res.json();
    }),
  );
  for (const [index, body] of bodies.entries()) {
    assert.equal(body.division, divisions[index]);
    assert.ok(body.horses.length >= 1);
    assert.equal(body.horses[0].rank, 1);
  }
});

test("GET /api/challenge/my-barn ranks every division from one standings load", async () => {
  const res = await fetch(origin + "/api/challenge/my-barn?quarter=2027-Q1", {
    headers: { authorization: "Bearer " + token },
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.divisions.length, 4);
  assert.ok(body.top);
  assert.equal(typeof body.top.rank, "number");
});

test("GET /api/challenge/slots and pool-summary stay consistent after the shared slot read", async () => {
  const slots = await fetch(origin + "/api/challenge/slots", { headers: { authorization: "Bearer " + token } });
  const pool = await fetch(origin + "/api/challenge/pool-summary?quarter=2027-Q1", { headers: { authorization: "Bearer " + token } });
  const slotBody = await slots.json();
  const poolBody = await pool.json();
  assert.equal(slots.status, 200);
  assert.equal(pool.status, 200);
  assert.equal(slotBody.filled, slotBody.slots.length);
  assert.equal(typeof slotBody.nextSlotNumber, "number");
  assert.ok(poolBody.activeStallionSlots >= 1);
});
