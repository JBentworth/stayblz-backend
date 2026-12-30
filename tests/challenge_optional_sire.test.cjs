const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
require("./support/challengeAccess.cjs").allowChallengeTestUsers();

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS } = require("../dist/lib/challenge/seed");

let database, db, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3, email=$4 where id=$1", [
      owner.id,
      owner.first,
      owner.last,
      owner.email,
    ]);
  }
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

async function json(path, options = {}) {
  const res = await fetch(origin + path, options);
  return { status: res.status, body: await res.json() };
}

async function nominate(body) {
  return json("/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(body),
  });
}

test("stallion enrollment requires stallionName and still 400s without it", async () => {
  const missing = await nominate({ kind: "stallion_slot", maresBredPerYear: 20 });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "invalid_slot");
});

test("stallion enrollment succeeds when equibaseSireId is omitted or blank", async () => {
  const omitted = await nominate({
    kind: "stallion_slot",
    stallionName: "Phone Test Dash",
    maresBredPerYear: 20,
  });
  assert.equal(omitted.status, 201);
  assert.equal(omitted.body.stallionName, "Phone Test Dash");
  assert.equal(omitted.body.equibaseSireId, "pending:phone-test-dash");

  const blank = await nominate({
    kind: "stallion_slot",
    stallion_name: "Blank Id Dash",
    equibase_sire_id: "  ",
    maresBredPerYear: 18,
  });
  assert.equal(blank.status, 201);
  assert.equal(blank.body.equibaseSireId, "pending:blank-id-dash");

  const stored = await db.query(
    "select stallion_name, equibase_sire_id from challenge_stallion_slots where stallion_name in ('Phone Test Dash', 'Blank Id Dash') order by stallion_name",
  );
  assert.deepEqual(
    stored.rows.map((row) => row.equibase_sire_id),
    ["pending:blank-id-dash", "pending:phone-test-dash"],
  );
});

test("omitted sire IDs match Stayblz stallion registration or Equibase racing source_ref by name", async () => {
  await db.query(
    `insert into stallions (owner_id, owner_name, name, breed, registration, location, region, season_year, methods, owner_confirmed_at)
     values ($1, 'Owner', 'Matched Catalog Sire', 'quarter_horse', 'QH-REG-88', 'Kentucky', 'US-KY', 2026, '{live_cover}', now())`,
    [CHALLENGE_DEMO_OWNERS[0].id],
  );
  await db.query(
    `insert into racing_horses (name, source, source_ref, breed, sex)
     values ('Matched Racing Sire', 'equibase', 'T:11513931', 'quarter_horse', 'horse')`,
  );

  const catalog = await nominate({
    kind: "stallion_slot",
    stallionName: "Matched Catalog Sire",
    maresBredPerYear: 22,
  });
  assert.equal(catalog.status, 201);
  assert.equal(catalog.body.equibaseSireId, "QH-REG-88");

  const racing = await nominate({
    kind: "stallion_slot",
    stallionName: "Matched Racing Sire",
    maresBredPerYear: 22,
  });
  assert.equal(racing.status, 201);
  assert.equal(racing.body.equibaseSireId, "T:11513931");
});

test("a second enrollment of the same unnamed-ID stallion still succeeds", async () => {
  const again = await nominate({
    kind: "stallion_slot",
    stallionName: "Phone Test Dash",
    maresBredPerYear: 16,
  });
  assert.equal(again.status, 201);
  assert.equal(again.body.equibaseSireId, "pending:phone-test-dash-2");
});
