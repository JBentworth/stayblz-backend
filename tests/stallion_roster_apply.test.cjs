const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_STALLION_IMPORTER;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "admin", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  if (token) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(path, body) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("a new roster row is inserted unclaimed, and a claimed listing is left unchanged", async () => {
  await database.db.query(
    `insert into stallions (owner_id, owner_name, name, breed, location, region, season_year, owner_confirmed_at, claimed, source, foaled_year, fee_cents, pedigree)
     values ($1, 'Ann Archer', 'Claimed Horse', 'quarter_horse', 'Oklahoma', 'US-OK', 2026, now(), true, 'Smoke Farm', 2016, 100000, '{"s":"Easy Jet"}'::jsonb)`,
    [ann],
  );
  const csv = [
    "farm,stallion,sire,dam,year,breed,fee,state",
    "Smoke Farm,Separate Smoke,Dash Ta Fame,Lena,2018,QH,2500,OK",
    "Smoke Farm,Claimed Horse,Easy Jet,Dam,2016,QH,9000,OK",
  ].join("\n");
  const uploaded = await call("/api/admin/stallion-roster/csv", { source: "Smoke Farm", csv });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  assert.equal(uploaded.data.report.added, 1);
  assert.equal(uploaded.data.report.changed, 0);
  const added = await database.db.query(
    "select claimed, owner_id, listing_state, fee_cents, region from stallions where name = 'Separate Smoke'",
  );
  assert.equal(added.rows.length, 1);
  assert.equal(added.rows[0].claimed, false);
  assert.equal(added.rows[0].owner_id, null);
  assert.equal(added.rows[0].listing_state, "listed");
  assert.equal(Number(added.rows[0].fee_cents), 250000);
  assert.equal(added.rows[0].region, "US-OK");
  const claimed = await database.db.query("select fee_cents, claimed from stallions where name = 'Claimed Horse'");
  assert.equal(claimed.rows.length, 1);
  assert.equal(claimed.rows[0].claimed, true);
  assert.equal(Number(claimed.rows[0].fee_cents), 100000);
});
