// Foaling day-rate boarding stays and one-off services write Barn Office billing_charges.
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
const member = "72222222-2222-4222-8222-222222222222";
const tokens = {};
let database, db, server, origin, stable, horseId, clientId, stayId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [member, "Milo"]]) {
    const email = name.toLowerCase() + "@foaling.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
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

test("foaling billing is owner/manager only and writes Barn Office charges", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Wyoming Foaling" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Wyoming Daisy", ownership: "client", clientName: "Dana Smith" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.item.id;
  const mare = await call("/api/workspace/reproduction/mares", {
    as: owner,
    stable,
    json: { memberHorseId: horseId, role: "broodmare", reproductiveStatus: "foal_watch" },
  });
  assert.equal(mare.status, 201, JSON.stringify(mare.data));
  clientId = (await db.query("insert into billing_clients (stable_id, name) values ($1, 'Dana Smith') returning id", [stable])).rows[0].id;

  const denied = await call("/api/workspace/reproduction/foaling-billing/overview", { as: member, stable });
  assert.equal(denied.status, 403);

  const started = await call("/api/workspace/reproduction/foaling-billing/stays", {
    as: owner,
    stable,
    json: {
      memberHorseId: horseId,
      dayRateCents: 4500,
      billingClientId: clientId,
      arrivedOn: "2026-03-01",
      locationName: "Wyoming Ranch",
      notes: "Foaling stall 4",
    },
  });
  assert.equal(started.status, 201, JSON.stringify(started.data));
  stayId = started.data.stay.id;
  assert.equal(started.data.stay.horseName, "Wyoming Daisy");
  assert.equal(started.data.stay.clientName, "Dana Smith");
  assert.equal(started.data.stay.locationName, "Wyoming Ranch");
  assert.equal(started.data.stay.dayRateCents, 4500);
  assert.equal(started.data.stay.collarNumber, null);
  assert.equal(started.data.stay.photoUrl, null);

  const duplicate = await call("/api/workspace/reproduction/foaling-billing/stays", {
    as: owner,
    stable,
    json: { memberHorseId: horseId, dayRateCents: 4500 },
  });
  assert.equal(duplicate.status, 400);

  const overview = await call("/api/workspace/reproduction/foaling-billing/overview", { as: owner, stable });
  assert.equal(overview.status, 200, JSON.stringify(overview.data));
  assert.equal(overview.data.stays.length, 1);
  assert.ok(overview.data.presets.some((row) => row.id === "foaling_fee" && row.unitCents === 50000));
  assert.ok(overview.data.presets.some((row) => row.id === "custom_service" && row.custom === true));
  assert.ok(overview.data.stays[0].unbilledDays >= 1);

  const billed = await call(`/api/workspace/reproduction/foaling-billing/stays/${stayId}/bill-through`, {
    as: owner,
    stable,
    json: { throughDate: "2026-03-31" },
  });
  assert.equal(billed.status, 200, JSON.stringify(billed.data));
  assert.equal(billed.data.billed, true);
  assert.equal(billed.data.days, 31);
  assert.equal(billed.data.charge.category, "board");
  assert.equal(billed.data.charge.quantity, 31);
  assert.equal(billed.data.charge.unitCents, 4500);
  assert.equal(billed.data.charge.amountCents, 31 * 4500);
  assert.equal(billed.data.charge.clientId, clientId);
  assert.equal(billed.data.charge.boardingStayId, stayId);
  assert.equal(billed.data.charge.status, "unbilled");
  assert.match(billed.data.charge.description, /Foaling board — Wyoming Ranch \(Mar 1–Mar 31, 31 days\)/);
  assert.equal(billed.data.stay.billedThrough, "2026-03-31");

  const again = await call(`/api/workspace/reproduction/foaling-billing/stays/${stayId}/bill-through`, {
    as: owner,
    stable,
    json: { throughDate: "2026-03-31" },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.billed, false);
  assert.equal(again.data.days, 0);

  const chargesAfterBoard = await db.query("select count(*)::int as n from billing_charges where boarding_stay_id = $1", [stayId]);
  assert.equal(chargesAfterBoard.rows[0].n, 1);

  const patched = await call(`/api/workspace/reproduction/foaling-billing/stays/${stayId}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { dayRateCents: 5000, notes: "Rate change after March" },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.stay.dayRateCents, 5000);

  const service = await call("/api/workspace/reproduction/foaling-billing/services", {
    as: owner,
    stable,
    json: { memberHorseId: horseId, presetId: "foaling_fee", serviceOn: "2026-03-20" },
  });
  assert.equal(service.status, 201, JSON.stringify(service.data));
  assert.equal(service.data.charge.category, "breeding");
  assert.equal(service.data.charge.amountCents, 50000);
  assert.equal(service.data.charge.clientId, clientId);
  assert.equal(service.data.charge.status, "unbilled");

  const custom = await call("/api/workspace/reproduction/foaling-billing/services", {
    as: owner,
    stable,
    json: { memberHorseId: horseId, presetId: "custom_service", label: "Night check", amountCents: 3500, category: "other" },
  });
  assert.equal(custom.status, 201, JSON.stringify(custom.data));
  assert.equal(custom.data.charge.description, "Night check");
  assert.equal(custom.data.charge.amountCents, 3500);

  const listed = await call(`/api/workspace/reproduction/foaling-billing/charges?memberHorseId=${horseId}`, { as: owner, stable });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.ok(listed.data.charges.length >= 3);
  assert.ok(listed.data.charges.every((row) => row.horseId === horseId));

  const departed = await call(`/api/workspace/reproduction/foaling-billing/stays/${stayId}/depart`, {
    as: owner,
    stable,
    json: { departedOn: "2026-04-02", billRemaining: true },
  });
  assert.equal(departed.status, 200, JSON.stringify(departed.data));
  assert.equal(departed.data.stay.departedOn, "2026-04-02");
  assert.equal(departed.data.billed, true);
  assert.equal(departed.data.days, 2);
  assert.equal(departed.data.charge.unitCents, 5000);
  assert.equal(departed.data.stay.unbilledDays, 0);

  const departAgain = await call(`/api/workspace/reproduction/foaling-billing/stays/${stayId}/depart`, {
    as: owner,
    stable,
    json: { departedOn: "2026-04-02", billRemaining: true },
  });
  assert.equal(departAgain.status, 200, JSON.stringify(departAgain.data));
  assert.equal(departAgain.data.billed, false);
  assert.equal(departAgain.data.days, 0);
});
