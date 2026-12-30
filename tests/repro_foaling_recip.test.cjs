// Recipient mares on foaling board keep the genetic cross they carry.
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
let database, db, server, origin, stable, clientId, stayId, recipHorseId, pregnancyId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [member, "Milo"]]) {
    const email = name.toLowerCase() + "@recip.test";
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

test("foaling recip check-in is owner/manager only, barn-scoped, and records the cross", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Wyoming Recips" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  clientId = (await db.query("insert into billing_clients (stable_id, name) values ($1, 'Embryo Owner') returning id", [stable])).rows[0].id;

  const denied = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: member,
    stable,
    json: { horseName: "Tag 42", dayRateCents: 3500, billingClientId: clientId, sireName: "First Down Dash", donorMareName: "Donor Star" },
  });
  assert.equal(denied.status, 403);

  const overview = await call("/api/workspace/reproduction/foaling-billing/overview", { as: owner, stable });
  assert.equal(overview.status, 200, JSON.stringify(overview.data));
  assert.equal(overview.data.canCheckInRecip, true);

  const checkedIn = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: owner,
    stable,
    json: {
      horseName: "Tag 42",
      tagNumber: "42",
      dayRateCents: 3500,
      billingClientId: clientId,
      arrivedOn: "2026-03-01",
      locationName: "Wyoming Ranch",
      sireName: "First Down Dash",
      donorMareName: "Donor Star",
      conceptionDate: "2026-02-10",
      transferDate: "2026-02-18",
      providerName: "ET Clinic",
    },
  });
  assert.equal(checkedIn.status, 201, JSON.stringify(checkedIn.data));
  stayId = checkedIn.data.stay.id;
  recipHorseId = checkedIn.data.stay.memberHorseId;
  pregnancyId = checkedIn.data.pregnancy.id;
  assert.equal(checkedIn.data.stay.horseName, "Tag 42");
  assert.equal(checkedIn.data.stay.collarNumber, "42");
  assert.equal(checkedIn.data.stay.clientName, "Embryo Owner");
  assert.equal(checkedIn.data.stay.isRecip, true);
  assert.equal(checkedIn.data.stay.carryingLabel, "Carrying: First Down Dash x Donor Star");
  assert.equal(checkedIn.data.stay.carrying.sireName, "First Down Dash");
  assert.equal(checkedIn.data.stay.carrying.donorMareName, "Donor Star");
  assert.equal(checkedIn.data.stay.carrying.conceptionDate, "2026-02-10");
  assert.equal(checkedIn.data.stay.carrying.transferDate, "2026-02-18");
  assert.equal(checkedIn.data.mare.role, "recip");
  assert.equal(checkedIn.data.mare.horseName, "Tag 42");
  assert.equal(checkedIn.data.pregnancy.stallionName, "First Down Dash");
  assert.equal(checkedIn.data.pregnancy.donorMareName, "Donor Star");
  assert.equal(checkedIn.data.createdHorse, true);
  assert.equal(checkedIn.data.createdStay, true);

  const retry = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: owner,
    stable,
    json: {
      horseName: "Tag 42",
      tagNumber: "42",
      dayRateCents: 3500,
      billingClientId: clientId,
      sireName: "First Down Dash",
      donorMareName: "Donor Star",
    },
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
  assert.equal(retry.data.stay.id, stayId);
  assert.equal(retry.data.createdHorse, false);
  assert.equal(retry.data.createdStay, false);
  const horses = await db.query("select count(*)::int as n from member_horses where stable_id = $1 and inventory->>'horseName' = 'Tag 42'", [stable]);
  assert.equal(horses.rows[0].n, 1);
  const stays = await db.query("select count(*)::int as n from repro_boarding_stays where member_horse_id = $1", [recipHorseId]);
  assert.equal(stays.rows[0].n, 1);

  const mares = await call("/api/workspace/reproduction/mares", { as: owner, stable });
  assert.equal(mares.status, 200, JSON.stringify(mares.data));
  const recip = mares.data.mares.find((row) => row.memberHorseId === recipHorseId);
  assert.ok(recip);
  assert.equal(recip.role, "recip");
  assert.equal(recip.reproductiveStatus, "in_foal");
  assert.equal(recip.inFoalTo, "First Down Dash");

  const pregnancies = await call("/api/workspace/reproduction/pregnancies", { as: owner, stable });
  assert.equal(pregnancies.status, 200);
  assert.ok(pregnancies.data.pregnancies.some((row) => row.id === pregnancyId && row.carryingHorseId === recipHorseId));

  const edited = await call(`/api/workspace/reproduction/foaling-billing/stays/${stayId}/recip`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { sireName: "Corona Cartel", donorMareName: "Donor Star", conceptionDate: "2026-02-11" },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.stay.carryingLabel, "Carrying: Corona Cartel x Donor Star");
  assert.equal(edited.data.pregnancy.stallionName, "Corona Cartel");
  assert.equal(edited.data.pregnancy.conceptionDate, "2026-02-11");

  const billed = await call(`/api/workspace/reproduction/foaling-billing/stays/${stayId}/bill-through`, {
    as: owner,
    stable,
    json: { throughDate: "2026-03-03" },
  });
  assert.equal(billed.status, 200, JSON.stringify(billed.data));
  assert.equal(billed.data.charge.category, "board");
  assert.equal(billed.data.charge.boardingStayId, stayId);
  assert.equal(billed.data.charge.clientId, clientId);
  assert.match(billed.data.charge.description, /^Foaling board — /);
  assert.match(billed.data.charge.description, /\b\d+ days?\)/);
  assert.match(billed.data.charge.description, /3 days\) · Corona Cartel x Donor Star$/);
  assert.ok(billed.data.charge.description.length <= 200);

  const foaled = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}/foal`, {
    as: owner,
    stable,
    json: { foalSex: "colt", foalColor: "Bay" },
  });
  assert.equal(foaled.status, 201, JSON.stringify(foaled.data));
  const foal = await call(`/api/workspace/reproduction/foalings/${foaled.data.foaling.id}/create-foal`, {
    as: owner,
    stable,
    json: {},
  });
  assert.equal(foal.status, 201, JSON.stringify(foal.data));
  assert.equal(foal.data.horse.sire, "Corona Cartel");
  assert.equal(foal.data.horse.dam, "Donor Star");
  assert.notEqual(foal.data.horse.dam, "Tag 42");
});

test("an already checked-in mare can be marked as a recip, and long crosses keep the board-charge markers", async () => {
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Barn Recip", sex: "Mare", ownership: "stable" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  const started = await call("/api/workspace/reproduction/foaling-billing/stays", {
    as: owner,
    stable,
    json: { memberHorseId: horse.data.item.id, dayRateCents: 4000, billingClientId: clientId, arrivedOn: "2026-04-01", locationName: "Wyoming Ranch" },
  });
  assert.equal(started.status, 201, JSON.stringify(started.data));
  assert.equal(started.data.stay.isRecip, false);

  const marked = await call(`/api/workspace/reproduction/foaling-billing/stays/${started.data.stay.id}/recip`, {
    as: owner,
    stable,
    method: "PATCH",
    json: {
      sireName: "S".repeat(120),
      donorMareName: "D".repeat(120),
      transferDate: "2026-03-20",
    },
  });
  assert.equal(marked.status, 200, JSON.stringify(marked.data));
  assert.equal(marked.data.stay.isRecip, true);
  assert.equal(marked.data.mare.role, "recip");
  assert.match(marked.data.stay.carryingLabel, /^Carrying: S+ x D+$/);

  const billed = await call(`/api/workspace/reproduction/foaling-billing/stays/${started.data.stay.id}/bill-through`, {
    as: owner,
    stable,
    json: { throughDate: "2026-04-01" },
  });
  assert.equal(billed.status, 200, JSON.stringify(billed.data));
  assert.equal(billed.data.charge.description.startsWith("Foaling board — "), true);
  assert.match(billed.data.charge.description, /\b1 day\)/);
  assert.ok(billed.data.charge.description.length <= 200);
  assert.ok(billed.data.charge.description.includes(" · "));
});

test("recip check-in stays inside this barn and does not send a client message", async () => {
  const other = await call("/api/workspaces", { as: owner, json: { name: "Other Barn" } });
  assert.equal(other.status, 201, JSON.stringify(other.data));
  const stolen = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: owner,
    stable: other.data.stable.id,
    json: {
      memberHorseId: recipHorseId,
      dayRateCents: 3500,
      billingClientId: clientId,
      sireName: "First Down Dash",
      donorMareName: "Donor Star",
      conceptionDate: "2026-02-10",
    },
  });
  assert.equal(stolen.status, 404);

  const notices = await db.query("select count(*)::int as n from billing_charges where horse_id = $1 and description ilike '%email%'", [recipHorseId]);
  assert.equal(notices.rows[0].n, 0);
});

test("recip dates, tag reuse, undo, and inventory edits stay safe", async () => {
  const missingDates = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: owner,
    stable,
    json: { horseName: "No Dates", dayRateCents: 3500, billingClientId: clientId, sireName: "First Down Dash", donorMareName: "Donor Star" },
  });
  assert.equal(missingDates.status, 400, JSON.stringify(missingDates.data));

  const transferOnly = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: owner,
    stable,
    json: {
      horseName: "Transfer Only",
      tagNumber: "123456789012",
      dayRateCents: 3500,
      billingClientId: clientId,
      arrivedOn: "2026-05-01",
      sireName: "First Down Dash",
      donorMareName: "Donor Star",
      transferDate: "2026-02-18",
      settledThrough: "2026-05-02",
    },
  });
  assert.equal(transferOnly.status, 201, JSON.stringify(transferOnly.data));
  assert.equal(transferOnly.data.pregnancy.conceptionDate, "2026-02-11");
  assert.equal(transferOnly.data.pregnancy.transferDate, "2026-02-18");
  assert.equal(transferOnly.data.stay.billedThrough, "2026-05-02");
  assert.equal(transferOnly.data.stay.collarNumber, "123456789012");
  const horse = await call(`/api/inventory/${transferOnly.data.stay.memberHorseId}`, { as: owner, stable });
  assert.equal(horse.status, 200, JSON.stringify(horse.data));
  assert.equal(horse.data.item.ownership, "stable");
  assert.equal(horse.data.item.billingClientId, clientId);
  assert.equal(horse.data.item.collarNumber, "123456789012");
  assert.equal(horse.data.item.foalingRecip, true);
  assert.equal(horse.data.item.saddlecloth, 0);

  const editedHorse = await call(`/api/inventory/${transferOnly.data.stay.memberHorseId}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { breed: "Quarter Horse", horseName: "Transfer Only", sex: "Mare", ownership: "stable", billingClientId: clientId },
  });
  assert.equal(editedHorse.status, 200, JSON.stringify(editedHorse.data));
  assert.equal(editedHorse.data.item.collarNumber, "123456789012");
  assert.equal(editedHorse.data.item.foalingRecip, true);

  const otherClient = (await db.query("insert into billing_clients (stable_id, name) values ($1, 'Other Clinic') returning id", [stable])).rows[0].id;
  const conflict = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: owner,
    stable,
    json: {
      horseName: "Transfer Only",
      tagNumber: "123456789012",
      dayRateCents: 3500,
      billingClientId: otherClient,
      sireName: "First Down Dash",
      donorMareName: "Donor Star",
      conceptionDate: "2026-02-11",
    },
  });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.data));

  const donorHorse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Linked Donor", sex: "Mare", ownership: "stable" },
  });
  const linked = await call(`/api/workspace/reproduction/foaling-billing/stays/${transferOnly.data.stay.id}/recip`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { sireName: "First Down Dash", donorMareName: "Linked Donor", donorHorseId: donorHorse.data.item.id },
  });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  assert.equal(linked.data.pregnancy.donorHorseId, donorHorse.data.item.id);
  const renamed = await call(`/api/workspace/reproduction/foaling-billing/stays/${transferOnly.data.stay.id}/recip`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { sireName: "Typed Sire", donorMareName: "Typed Donor" },
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.equal(renamed.data.pregnancy.donorHorseId, null);
  assert.equal(renamed.data.pregnancy.stallionId, null);
  assert.equal(renamed.data.pregnancy.donorMareName, "Typed Donor");
  assert.equal(renamed.data.pregnancy.conceptionDate, "2026-02-11");

  const selfDonor = await call(`/api/workspace/reproduction/foaling-billing/stays/${transferOnly.data.stay.id}/recip`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { sireName: "Typed Sire", donorMareName: "Transfer Only", donorHorseId: transferOnly.data.stay.memberHorseId },
  });
  assert.equal(selfDonor.status, 400, JSON.stringify(selfDonor.data));

  const undone = await call(`/api/workspace/reproduction/foaling-billing/stays/${transferOnly.data.stay.id}/recip`, {
    as: owner,
    stable,
    method: "DELETE",
  });
  assert.equal(undone.status, 200, JSON.stringify(undone.data));
  assert.equal(undone.data.stay.isRecip, false);
  assert.equal(undone.data.stay.carryingLabel, null);
  assert.equal(undone.data.pregnancy.donorMareName, null);

  const departed = await call(`/api/workspace/reproduction/foaling-billing/stays/${transferOnly.data.stay.id}/depart`, {
    as: owner,
    stable,
    json: { departedOn: "2026-05-03", billRemaining: false },
  });
  assert.equal(departed.status, 200, JSON.stringify(departed.data));
  const reuse = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: owner,
    stable,
    json: {
      horseName: "Transfer Only",
      tagNumber: "123456789012",
      dayRateCents: 3500,
      billingClientId: otherClient,
      sireName: "First Down Dash",
      donorMareName: "Donor Star",
      expectedFoalingDate: "2027-01-20",
    },
  });
  assert.equal(reuse.status, 409, JSON.stringify(reuse.data));
  const deliberate = await call("/api/workspace/reproduction/foaling-billing/recips", {
    as: owner,
    stable,
    json: {
      memberHorseId: transferOnly.data.stay.memberHorseId,
      dayRateCents: 3500,
      billingClientId: otherClient,
      arrivedOn: "2026-06-01",
      sireName: "First Down Dash",
      donorMareName: "Donor Star",
      expectedFoalingDate: "2027-01-20",
    },
  });
  assert.equal(deliberate.status, 201, JSON.stringify(deliberate.data));
  assert.equal(deliberate.data.pregnancy.expectedFoalingDate, "2027-01-20");
  assert.equal(deliberate.data.stay.memberHorseId, transferOnly.data.stay.memberHorseId);
});
