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
  assert.equal(started.data.stay.settleFloor, null);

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
  assert.equal(overview.data.canSettle, true);
  assert.equal(overview.data.stays[0].settleFloor, null);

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
  assert.equal(billed.data.stay.settleFloor, "2026-03-31");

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

function addDays(day, delta) {
  return new Date(Date.parse(day + "T00:00:00Z") + delta * 86400000).toISOString().slice(0, 10);
}

test("foaling board days can be marked settled without a Barn Office charge", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Wyoming Settle" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const settleStable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [settleStable, member]);
  const horse = await call("/api/inventory", {
    as: owner,
    stable: settleStable,
    json: { breed: "Quarter Horse", horseName: "August Mare", ownership: "client", clientName: "Riley Board" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  const settleHorse = horse.data.item.id;
  const settleClient = (await db.query("insert into billing_clients (stable_id, name) values ($1, 'Riley Board') returning id", [settleStable])).rows[0].id;

  const todayHorse = await call("/api/inventory", {
    as: owner,
    stable: settleStable,
    json: { breed: "Quarter Horse", horseName: "Service Today Mare", ownership: "client", clientName: "Riley Board" },
  });
  assert.equal(todayHorse.status, 201, JSON.stringify(todayHorse.data));
  const todayStayStart = await call("/api/workspace/reproduction/foaling-billing/stays", {
    as: owner,
    stable: settleStable,
    json: { memberHorseId: todayHorse.data.item.id, dayRateCents: 4000, billingClientId: settleClient, arrivedOn: "2026-08-15" },
  });
  assert.equal(todayStayStart.status, 201, JSON.stringify(todayStayStart.data));
  const todayStay = todayStayStart.data.stay.id;
  assert.equal(todayStayStart.data.stay.billedThrough, null);
  assert.equal(todayStayStart.data.stay.settleFloor, null);
  const today = new Date().toISOString().slice(0, 10);
  const vetToday = await call("/api/workspace/reproduction/foaling-billing/services", {
    as: owner,
    stable: settleStable,
    json: { memberHorseId: todayHorse.data.item.id, presetId: "vet_check", serviceOn: today, boardingStayId: todayStay },
  });
  assert.equal(vetToday.status, 201, JSON.stringify(vetToday.data));
  const todayOverview = await call("/api/workspace/reproduction/foaling-billing/overview", { as: owner, stable: settleStable });
  const todayRow = todayOverview.data.stays.find((row) => row.id === todayStay);
  assert.equal(todayRow.billedThrough, null);
  assert.equal(todayRow.settleFloor, null);
  const paidThroughNov = await call(`/api/workspace/reproduction/foaling-billing/stays/${todayStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-11-30", expectedBilledThrough: null },
  });
  assert.equal(paidThroughNov.status, 200, JSON.stringify(paidThroughNov.data));
  assert.equal(paidThroughNov.data.stay.billedThrough, "2026-11-30");
  assert.equal(paidThroughNov.data.stay.settleFloor, null);
  assert.equal(paidThroughNov.data.stay.arrivedOn, "2026-08-15");

  const denied = await call("/api/workspace/reproduction/foaling-billing/stays", {
    as: member,
    stable: settleStable,
    json: { memberHorseId: settleHorse, dayRateCents: 4000, arrivedOn: "2026-08-15", settledThrough: "2026-11-30" },
  });
  assert.equal(denied.status, 403);

  const beforeArrival = await call("/api/workspace/reproduction/foaling-billing/stays", {
    as: owner,
    stable: settleStable,
    json: { memberHorseId: settleHorse, dayRateCents: 4000, arrivedOn: "2026-08-15", settledThrough: "2026-08-14" },
  });
  assert.equal(beforeArrival.status, 400);
  assert.match(beforeArrival.data.error, /Paid through cannot be before arrival/);

  const started = await call("/api/workspace/reproduction/foaling-billing/stays", {
    as: owner,
    stable: settleStable,
    json: {
      memberHorseId: settleHorse,
      dayRateCents: 4000,
      billingClientId: settleClient,
      arrivedOn: "2026-08-15",
      settledThrough: "2026-11-30",
    },
  });
  assert.equal(started.status, 201, JSON.stringify(started.data));
  const settleStay = started.data.stay.id;
  assert.equal(started.data.stay.arrivedOn, "2026-08-15");
  assert.equal(started.data.stay.billedThrough, "2026-11-30");
  assert.equal(started.data.stay.settleFloor, null);
  assert.equal(started.data.stay.unbilledFrom, "2026-12-01");

  const chargesAfterCreate = await db.query("select count(*)::int as n from billing_charges where boarding_stay_id = $1", [settleStay]);
  assert.equal(chargesAfterCreate.rows[0].n, 0);
  const invoicesAfterCreate = await db.query("select count(*)::int as n from billing_invoices where stable_id = $1", [settleStable]);
  assert.equal(invoicesAfterCreate.rows[0].n, 0);

  const memberSettle = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: member,
    stable: settleStable,
    json: { throughDate: "2026-12-15", expectedBilledThrough: "2026-11-30" },
  });
  assert.equal(memberSettle.status, 403);

  const stale = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-12-15", expectedBilledThrough: null },
  });
  assert.equal(stale.status, 409);
  assert.match(stale.data.error, /paid-through date changed/);

  const tooFar = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: addDays(new Date().toISOString().slice(0, 10), 367), expectedBilledThrough: "2026-11-30" },
  });
  assert.equal(tooFar.status, 400);

  const movedBack = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-10-31", expectedBilledThrough: "2026-11-30" },
  });
  assert.equal(movedBack.status, 200, JSON.stringify(movedBack.data));
  assert.equal(movedBack.data.days, 0);
  assert.equal(movedBack.data.stay.billedThrough, "2026-10-31");
  assert.equal(movedBack.data.stay.arrivedOn, "2026-08-15");
  assert.equal(movedBack.data.stay.settleFloor, null);

  const cleared = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: null, expectedBilledThrough: "2026-10-31" },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.days, 0);
  assert.equal(cleared.data.stay.billedThrough, null);

  const settled = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-11-30", expectedBilledThrough: null },
  });
  assert.equal(settled.status, 200, JSON.stringify(settled.data));
  assert.equal(settled.data.days, 108);
  assert.equal(settled.data.stay.billedThrough, "2026-11-30");
  assert.equal(settled.data.stay.settleFloor, null);

  const service = await call("/api/workspace/reproduction/foaling-billing/services", {
    as: owner,
    stable: settleStable,
    json: {
      memberHorseId: settleHorse,
      presetId: "custom_service",
      label: "Night check board watch",
      amountCents: 4000,
      category: "board",
      boardingStayId: settleStay,
      serviceOn: "2026-12-10",
    },
  });
  assert.equal(service.status, 201, JSON.stringify(service.data));

  const lookalike = await call("/api/workspace/reproduction/foaling-billing/services", {
    as: owner,
    stable: settleStable,
    json: {
      memberHorseId: settleHorse,
      presetId: "custom_service",
      label: "Foaling board — extra hay",
      amountCents: 1500,
      category: "board",
      boardingStayId: settleStay,
      serviceOn: "2026-12-12",
    },
  });
  assert.equal(lookalike.status, 201, JSON.stringify(lookalike.data));

  const overview = await call("/api/workspace/reproduction/foaling-billing/overview", { as: owner, stable: settleStable });
  assert.equal(overview.status, 200, JSON.stringify(overview.data));
  assert.equal(overview.data.canSettle, true);
  assert.equal(overview.data.stays.find((row) => row.id === settleStay).settleFloor, null);
  assert.equal(overview.data.stays.find((row) => row.id === settleStay).billedThrough, "2026-11-30");

  const billed = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/bill-through`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-12-15" },
  });
  assert.equal(billed.status, 200, JSON.stringify(billed.data));
  assert.equal(billed.data.billed, true);
  assert.equal(billed.data.days, 15);
  assert.equal(billed.data.charge.category, "board");
  assert.equal(billed.data.stay.billedThrough, "2026-12-15");
  assert.equal(billed.data.stay.settleFloor, "2026-12-15");

  const belowFloor = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-12-01", expectedBilledThrough: "2026-12-15" },
  });
  assert.equal(belowFloor.status, 400);

  const clearCharged = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: null, expectedBilledThrough: "2026-12-15" },
  });
  assert.equal(clearCharged.status, 400);

  const prepaid = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2027-01-31", expectedBilledThrough: "2026-12-15" },
  });
  assert.equal(prepaid.status, 200, JSON.stringify(prepaid.data));
  assert.equal(prepaid.data.days, 47);
  assert.equal(prepaid.data.stay.billedThrough, "2027-01-31");
  assert.equal(prepaid.data.stay.settleFloor, "2026-12-15");

  const backToFloor = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-12-15", expectedBilledThrough: "2027-01-31" },
  });
  assert.equal(backToFloor.status, 200, JSON.stringify(backToFloor.data));
  assert.equal(backToFloor.data.days, 0);
  assert.equal(backToFloor.data.stay.billedThrough, "2026-12-15");

  const prepaidAgain = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2027-01-31", expectedBilledThrough: "2026-12-15" },
  });
  assert.equal(prepaidAgain.status, 200, JSON.stringify(prepaidAgain.data));

  const chargesBeforeCheckout = await db.query("select count(*)::int as n from billing_charges where boarding_stay_id = $1 and category = 'board' and description like 'Foaling board — %'", [settleStay]);
  const departed = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/depart`, {
    as: owner,
    stable: settleStable,
    json: { departedOn: "2026-12-20", billRemaining: true },
  });
  assert.equal(departed.status, 200, JSON.stringify(departed.data));
  assert.equal(departed.data.stay.departedOn, "2026-12-20");
  assert.equal(departed.data.stay.billedThrough, "2026-12-20");
  assert.equal(departed.data.billed, false);
  assert.equal(departed.data.days, 0);
  const chargesAfterCheckout = await db.query("select count(*)::int as n from billing_charges where boarding_stay_id = $1 and category = 'board' and description like 'Foaling board — %'", [settleStay]);
  assert.equal(chargesAfterCheckout.rows[0].n, chargesBeforeCheckout.rows[0].n);

  const closed = await call(`/api/workspace/reproduction/foaling-billing/stays/${settleStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-12-20", expectedBilledThrough: "2026-12-20" },
  });
  assert.equal(closed.status, 400);

  const billedHorse = await call("/api/inventory", {
    as: owner,
    stable: settleStable,
    json: { breed: "Quarter Horse", horseName: "Prepaid Billed Mare", ownership: "client", clientName: "Riley Board" },
  });
  assert.equal(billedHorse.status, 201, JSON.stringify(billedHorse.data));
  const billedStayStart = await call("/api/workspace/reproduction/foaling-billing/stays", {
    as: owner,
    stable: settleStable,
    json: { memberHorseId: billedHorse.data.item.id, dayRateCents: 4000, arrivedOn: "2026-12-01" },
  });
  assert.equal(billedStayStart.status, 201, JSON.stringify(billedStayStart.data));
  const billedStay = billedStayStart.data.stay.id;
  const futureBill = await call(`/api/workspace/reproduction/foaling-billing/stays/${billedStay}/bill-through`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2027-01-15" },
  });
  assert.equal(futureBill.status, 200, JSON.stringify(futureBill.data));
  const earlyDepart = await call(`/api/workspace/reproduction/foaling-billing/stays/${billedStay}/depart`, {
    as: owner,
    stable: settleStable,
    json: { departedOn: "2026-12-20", billRemaining: false },
  });
  assert.equal(earlyDepart.status, 400);

  const edited = await call(`/api/workspace/billing/charges/${futureBill.data.charge.id}`, {
    as: owner,
    stable: settleStable,
    method: "PATCH",
    json: {
      horseId: billedHorse.data.item.id,
      clientId: settleClient,
      category: "other",
      description: "March board",
      quantity: 1,
      unitCents: 4000,
      serviceOn: "2027-01-15",
    },
  });
  assert.equal(edited.status, 409, JSON.stringify(edited.data));
  assert.match(edited.data.error, /date and type can't be changed/);
  const dated = await call(`/api/workspace/billing/charges/${futureBill.data.charge.id}`, {
    as: owner,
    stable: settleStable,
    method: "PATCH",
    json: {
      horseId: billedHorse.data.item.id,
      clientId: settleClient,
      category: "board",
      description: futureBill.data.charge.description,
      quantity: futureBill.data.charge.quantity,
      unitCents: futureBill.data.charge.unitCents,
      serviceOn: "2026-12-20",
    },
  });
  assert.equal(dated.status, 409, JSON.stringify(dated.data));
  const adjusted = await call(`/api/workspace/billing/charges/${futureBill.data.charge.id}`, {
    as: owner,
    stable: settleStable,
    method: "PATCH",
    json: {
      horseId: todayHorse.data.item.id,
      clientId: settleClient,
      category: "board",
      description: `${futureBill.data.charge.description} adjusted`,
      quantity: 40,
      unitCents: 4500,
      serviceOn: "2027-01-15",
    },
  });
  assert.equal(adjusted.status, 200, JSON.stringify(adjusted.data));
  assert.equal(adjusted.data.charge.unit, 4500);
  assert.equal(adjusted.data.charge.quantity, 40);
  assert.equal(adjusted.data.charge.horseId, todayHorse.data.item.id);
  const afterEdit = await call("/api/workspace/reproduction/foaling-billing/overview", { as: owner, stable: settleStable });
  const editedStay = afterEdit.data.stays.find((row) => row.id === billedStay);
  assert.equal(editedStay.settleFloor, "2027-01-15");
  const backPastEdited = await call(`/api/workspace/reproduction/foaling-billing/stays/${billedStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-12-10", expectedBilledThrough: "2027-01-15" },
  });
  assert.equal(backPastEdited.status, 400);
  assert.match(backPastEdited.data.error, /Paid through cannot move back/);

  const removed = await call(`/api/workspace/billing/charges/${futureBill.data.charge.id}/remove`, {
    as: owner,
    stable: settleStable,
    json: {},
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  const afterDelete = await call("/api/workspace/reproduction/foaling-billing/overview", { as: owner, stable: settleStable });
  const deletedStay = afterDelete.data.stays.find((row) => row.id === billedStay);
  assert.equal(deletedStay.settleFloor, null);
  assert.equal(deletedStay.billedThrough, "2027-01-15");
  const rolled = await call(`/api/workspace/reproduction/foaling-billing/stays/${billedStay}/settle`, {
    as: owner,
    stable: settleStable,
    json: { throughDate: "2026-12-10", expectedBilledThrough: "2027-01-15" },
  });
  assert.equal(rolled.status, 200, JSON.stringify(rolled.data));
  assert.equal(rolled.data.stay.billedThrough, "2026-12-10");
  assert.equal(rolled.data.stay.settleFloor, null);
});
