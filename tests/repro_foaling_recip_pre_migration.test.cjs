// Existing foaling board stays keep working before the recip migration is applied.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "71111111-1111-4111-8111-111111111111";
const tokens = {};
let database, db, server, origin, stable, horseId, clientId;

before(async () => {
  database = await installDatabase(supabase, { skip: ["202701070001_repro_foaling_recips.sql"] });
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [owner, "olive@recip-pre.test"]);
  tokens[owner] = auth.createSession({ id: owner, username: "olive@recip-pre.test", displayName: "Olive Test", role: "member", email: "olive@recip-pre.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, stable: sid } = {}) {
  const headers = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (sid) headers["X-Stayblz-Stable"] = sid;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined ? "POST" : "GET"),
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("foaling billing stays available and recip check-in waits for the migration", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Pre Recip Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Wyoming Daisy", ownership: "client", clientName: "Dana Smith" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.item.id;
  clientId = (await db.query("insert into billing_clients (stable_id, name) values ($1, 'Dana Smith') returning id", [stable])).rows[0].id;

  const started = await call("/api/workspace/reproduction/foaling-billing/stays", {
    as: owner,
    stable,
    json: { memberHorseId: horseId, dayRateCents: 4500, billingClientId: clientId, arrivedOn: "2026-03-01" },
  });
  assert.equal(started.status, 201, JSON.stringify(started.data));

  const overview = await call("/api/workspace/reproduction/foaling-billing/overview", { as: owner, stable });
  assert.equal(overview.status, 200, JSON.stringify(overview.data));
  assert.equal(overview.data.canCheckInRecip, false);
  assert.equal(overview.data.stays.length, 1);
  assert.equal(overview.data.stays[0].horseName, "Wyoming Daisy");

  const billed = await call(`/api/workspace/reproduction/foaling-billing/stays/${started.data.stay.id}/bill-through`, {
    as: owner,
    stable,
    json: { throughDate: "2026-03-02" },
  });
  assert.equal(billed.status, 200, JSON.stringify(billed.data));
  assert.match(billed.data.charge.description, /^Foaling board — /);
  assert.match(billed.data.charge.description, /\b2 days\)/);

  const recip = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: owner,
    stable,
    json: { horseName: "Tag 42", dayRateCents: 3500, billingClientId: clientId, sireName: "First Down Dash", donorMareName: "Donor Star" },
  });
  assert.equal(recip.status, 503, JSON.stringify(recip.data));
  assert.equal(recip.data.code, "schema_pending");
});
