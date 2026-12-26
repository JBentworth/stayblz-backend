// Reproduction staff routes, timing, billing presets, shares, and public token reads.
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
const features = require("../dist/lib/features");

const owner = "61111111-1111-4111-8111-111111111111";
const member = "62222222-2222-4222-8222-222222222222";
const outsider = "63333333-3333-4333-8333-333333333333";
const tokens = {};
const stored = new Map();
let database, db, server, origin, stable, horseId, checkId, mediaId, shareToken, shareId, pregnancyId, foalingId;

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("ultrasound")]);

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [member, "Milo"], [outsider, "Otto"]]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  supabase.storage.from = () => ({
    upload: async (path, body) => (stored.set(path, Buffer.from(body)), { error: null }),
    download: async (path) =>
      stored.has(path) ? { data: new Blob([stored.get(path)]), error: null } : { data: null, error: new Error("missing") },
    remove: async (paths) => (paths.forEach((p) => stored.delete(p)), { error: null }),
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, body, type, stable: sid } = {}) {
  const headers = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (sid) headers["X-Stayblz-Stable"] = sid;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  if (type) headers["Content-Type"] = type;
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined || body !== undefined ? "POST" : "GET"),
    headers,
    body: json !== undefined ? JSON.stringify(json) : body,
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let data = null;
  try {
    data = JSON.parse(buffer.toString());
  } catch {}
  return { status: res.status, data, buffer, headers: res.headers };
}

test("reproduction is on by default and staff routes need a stable", async () => {
  assert.equal(features.featureFlags().reproduction, true);
  assert.equal((await call("/api/workspace/reproduction/overview")).status, 401);
  const created = await call("/api/workspaces", { as: owner, json: { name: "Foaling Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  assert.equal((await call("/api/workspace/reproduction/overview", { as: owner })).status, 403);
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Daisy", ownership: "client", clientName: "Dana Smith" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.item.id;
});

test("staff can open a mare, log a check, and get a timing recommendation", async () => {
  const mare = await call("/api/workspace/reproduction/mares", {
    as: member,
    stable,
    json: { memberHorseId: horseId, role: "broodmare", reproductiveStatus: "in_heat" },
  });
  assert.equal(mare.status, 201, JSON.stringify(mare.data));
  assert.equal(mare.data.mare.ownership, "client");
  const cycle = await call("/api/workspace/reproduction/cycles", {
    as: member,
    stable,
    json: { memberHorseId: horseId, seasonYear: 2026, breedingMethod: "cooled_ai", stallionName: "Dash For Cash" },
  });
  assert.equal(cycle.status, 201, JSON.stringify(cycle.data));
  const check = await call("/api/workspace/reproduction/checks", {
    as: member,
    stable,
    json: {
      memberHorseId: horseId,
      cycleId: cycle.data.cycle.id,
      checkType: "ultrasound",
      leftFollicleMm: 36,
      rightFollicleMm: 18,
      uterineEdemaGrade: 3,
    },
  });
  assert.equal(check.status, 201, JSON.stringify(check.data));
  checkId = check.data.check.id;
  assert.equal(check.data.recommendation.deslorelin.administerNow, true);
  const timing = await call("/api/workspace/reproduction/timing-recommendation", {
    as: member,
    stable,
    json: { follicleMm: 32, uterineEdemaGrade: 2, breedingMethod: "live_cover", inductionPreference: "deslorelin" },
  });
  assert.equal(timing.status, 200);
  assert.equal(timing.data.recommendation.deslorelin.administerNow, false);
  const overview = await call("/api/workspace/reproduction/overview", { as: owner, stable });
  assert.equal(overview.status, 200);
  assert.equal(overview.data.activeMares, 1);
});

test("ultrasound upload checks magic bytes and stays private", async () => {
  const badType = await call(`/api/workspace/reproduction/checks/${checkId}/media`, {
    as: member,
    stable,
    type: "image/jpeg",
    body: Buffer.from("not-an-image"),
  });
  assert.equal(badType.status, 415);
  const uploaded = await call(`/api/workspace/reproduction/checks/${checkId}/media`, {
    as: member,
    stable,
    type: "image/jpeg",
    body: JPEG,
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
  mediaId = uploaded.data.media.id;
  const streamed = await call(`/api/workspace/reproduction/media/${mediaId}`, { as: member, stable });
  assert.equal(streamed.status, 200);
  assert.equal(streamed.headers.get("cache-control"), "private, no-store");
  assert.equal((await call(`/api/workspace/reproduction/media/${mediaId}`)).status, 401);
});

test("a plain member cannot create a breeding charge; a manager can", async () => {
  const presets = await call("/api/workspace/reproduction/billing/presets", { as: member, stable });
  assert.equal(presets.status, 200);
  assert.ok(presets.data.presets.some((row) => row.id === "palp_ultrasound"));
  const denied = await call("/api/workspace/reproduction/billing/charge", {
    as: member,
    stable,
    json: { memberHorseId: horseId, presetId: "palp_ultrasound", checkId },
  });
  assert.equal(denied.status, 403);
  const charged = await call("/api/workspace/reproduction/billing/charge", {
    as: owner,
    stable,
    json: { memberHorseId: horseId, presetId: "palp_ultrasound", checkId },
  });
  assert.equal(charged.status, 201, JSON.stringify(charged.data));
  assert.equal(charged.data.charge.category, "breeding");
  const check = await call(`/api/workspace/reproduction/checks/${checkId}`, { as: owner, stable });
  assert.equal(check.data.check.billingChargeId, charged.data.charge.id);
});

test("pregnancy, foaling, and one-tap foal keep client ownership", async () => {
  const preg = await call("/api/workspace/reproduction/pregnancies", {
    as: member,
    stable,
    json: { carryingHorseId: horseId, conceptionDate: "2026-04-01", stallionName: "Dash For Cash" },
  });
  assert.equal(preg.status, 201, JSON.stringify(preg.data));
  pregnancyId = preg.data.pregnancy.id;
  assert.equal(preg.data.pregnancy.expectedFoalingDate, "2027-03-07");
  const foal = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}/foal`, {
    as: member,
    stable,
    json: { foalSex: "filly", foalColor: "Bay", birthWeightLbs: 92 },
  });
  assert.equal(foal.status, 201, JSON.stringify(foal.data));
  foalingId = foal.data.foaling.id;
  const created = await call(`/api/workspace/reproduction/foalings/${foalingId}/create-foal`, {
    as: owner,
    stable,
    json: { name: "Daisy Filly" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.horse.ownership, "client");
  assert.equal(created.data.horse.clientName, "Dana Smith");
  assert.equal(created.data.horse.horseName, "Daisy Filly");
});

test("client shares stay private until staff creates a token, then revoke closes the link", async () => {
  const created = await call("/api/workspace/reproduction/shares", {
    as: member,
    stable,
    json: {
      memberHorseId: horseId,
      reportType: "mare_check",
      title: "Daisy check",
      customNote: "Follicle looking good.",
      includedCheckIds: [checkId],
      includedMediaIds: [mediaId],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  shareId = created.data.share.id;
  shareToken = created.data.share.sharePath.split("/").pop();
  assert.match(created.data.sharePath, /^\/repro\/share\//);
  const listed = await call(`/api/workspace/reproduction/shares?memberHorseId=${horseId}`, { as: owner, stable });
  assert.equal(listed.data.shares.length, 1);
  const pub = await call(`/api/reproduction/share/${shareToken}`);
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  assert.equal(pub.data.report.mare.name, "Daisy");
  assert.equal(pub.data.report.customNote, "Follicle looking good.");
  assert.equal(pub.data.report.checks[0].leftFollicleMm, 36);
  assert.equal(pub.data.report.checks[0].notes, undefined);
  assert.equal(pub.data.report.billing, undefined);
  const image = await call(`/api/reproduction/share/${shareToken}/media/${mediaId}`);
  assert.equal(image.status, 200);
  const other = await call(`/api/reproduction/share/${shareToken}/media/61111111-1111-4111-8111-111111111111`);
  assert.equal(other.status, 404);
  const revoked = await call(`/api/workspace/reproduction/shares/${shareId}/revoke`, { as: owner, stable, json: {} });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.data.share.active, false);
  assert.equal((await call(`/api/reproduction/share/${shareToken}`)).status, 404);
});

test("an outsider cannot read another stable's reproduction records", async () => {
  assert.equal((await call("/api/workspace/reproduction/mares", { as: outsider, stable })).status, 403);
});

test("frozen embryo inventory can be created, filtered, updated, transferred, and deleted", async () => {
  const recip = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Recip Mae", ownership: "stable" },
  });
  assert.equal(recip.status, 201, JSON.stringify(recip.data));
  const recipId = recip.data.item.id;
  const enrolled = await call("/api/workspace/reproduction/mares", {
    as: member,
    stable,
    json: { memberHorseId: recipId, role: "recip", recipStatus: "available" },
  });
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.data));

  const created = await call("/api/workspace/reproduction/frozen-embryos", {
    as: member,
    stable,
    json: {
      ownership: "client",
      clientName: "Dana Smith",
      donorHorseId: horseId,
      donorMareName: "Daisy",
      stallionName: "Dash For Cash",
      origin: "icsi",
      grade: "1",
      stage: "blastocyst",
      sex: "filly",
      freezeDate: "2026-05-01",
      labName: "North Lab",
      tankName: "Tank A",
      caneCode: "C12",
      strawId: "S4",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.item.donorMareName, "Daisy");
  assert.equal(created.data.item.status, "in_storage");
  assert.equal(created.data.item.freezeDate, "2026-05-01");
  const embryoId = created.data.item.id;

  const listed = await call("/api/workspace/reproduction/frozen-embryos?status=in_storage&ownership=client&origin=icsi", { as: member, stable });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.items.length, 1);
  const overview = await call("/api/workspace/reproduction/overview", { as: owner, stable });
  assert.equal(overview.data.frozenEmbryosInStorage, 1);

  const patched = await call(`/api/workspace/reproduction/frozen-embryos/${embryoId}`, {
    as: member,
    stable,
    method: "PATCH",
    json: { tankName: "Tank B", notes: "Moved cane" },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.item.tankName, "Tank B");

  const transferred = await call(`/api/workspace/reproduction/frozen-embryos/${embryoId}/transfer`, {
    as: member,
    stable,
    json: { recipHorseId: recipId, transferDate: "2026-06-02", notes: "Thawed and transferred" },
  });
  assert.equal(transferred.status, 200, JSON.stringify(transferred.data));
  assert.equal(transferred.data.item.status, "transferred");
  assert.equal(transferred.data.transfer.transferType, "frozen");
  assert.equal(transferred.data.transfer.recipHorseId, recipId);
  assert.equal(transferred.data.item.embryoTransferId, transferred.data.transfer.id);
  const recipMare = await call(`/api/workspace/reproduction/mares/${recipId}`, { as: member, stable });
  assert.equal(recipMare.data.mare.recipStatus, "assigned");

  const spare = await call("/api/workspace/reproduction/frozen-embryos", {
    as: member,
    stable,
    json: { donorMareName: "Daisy", stallionName: "Dash For Cash", origin: "purchased" },
  });
  assert.equal(spare.status, 201, JSON.stringify(spare.data));
  const removed = await call(`/api/workspace/reproduction/frozen-embryos/${spare.data.item.id}`, { as: member, stable, method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.ok, true);
});

test("mares, cycles, checks, and transfers keep in-house or outsourced clinic fields", async () => {
  const listed = await call("/api/workspace/reproduction/mares", { as: member, stable });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.mares[0].serviceMode, "in_house");
  assert.equal(listed.data.mares[0].providerName, null);
  assert.equal(listed.data.mares[0].locationName, null);

  const patched = await call(`/api/workspace/reproduction/mares/${horseId}`, {
    as: member,
    stable,
    method: "PATCH",
    json: { serviceMode: "outsourced", providerName: "Equine Medical Services", locationName: "At EMS Clinic" },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.mare.serviceMode, "outsourced");
  assert.equal(patched.data.mare.providerName, "Equine Medical Services");
  assert.equal(patched.data.mare.locationName, "At EMS Clinic");

  const alias = await call(`/api/reproduction/mares/${horseId}`, { as: member, stable });
  assert.equal(alias.status, 200, JSON.stringify(alias.data));
  assert.equal(alias.data.mare.serviceMode, "outsourced");

  const cycle = await call("/api/reproduction/cycles", {
    as: member,
    stable,
    json: {
      memberHorseId: horseId,
      seasonYear: 2026,
      breedingMethod: "embryo_transfer",
      stallionName: "Dash For Cash",
      serviceMode: "outsourced",
      providerName: "Equine Medical Services",
      locationName: "Recipient Farm",
    },
  });
  assert.equal(cycle.status, 201, JSON.stringify(cycle.data));
  assert.equal(cycle.data.cycle.serviceMode, "outsourced");
  const cyclePatch = await call(`/api/workspace/reproduction/cycles/${cycle.data.cycle.id}`, {
    as: member,
    stable,
    method: "PATCH",
    json: { locationName: "At Ranch" },
  });
  assert.equal(cyclePatch.status, 200, JSON.stringify(cyclePatch.data));
  assert.equal(cyclePatch.data.cycle.locationName, "At Ranch");

  const check = await call("/api/workspace/reproduction/checks", {
    as: member,
    stable,
    json: {
      memberHorseId: horseId,
      checkType: "ultrasound",
      serviceMode: "outsourced",
      providerName: "Equine Medical Services",
      locationName: "At EMS Clinic",
    },
  });
  assert.equal(check.status, 201, JSON.stringify(check.data));
  assert.equal(check.data.check.serviceMode, "outsourced");
  const checkPatch = await call(`/api/workspace/reproduction/checks/${check.data.check.id}`, {
    as: member,
    stable,
    method: "PATCH",
    json: { memberHorseId: horseId, checkType: "ultrasound", locationName: "At Ranch" },
  });
  assert.equal(checkPatch.status, 200, JSON.stringify(checkPatch.data));
  assert.equal(checkPatch.data.check.locationName, "At Ranch");

  const transfer = await call("/api/reproduction/transfers", {
    as: member,
    stable,
    json: {
      donorHorseId: horseId,
      transferType: "fresh",
      serviceMode: "outsourced",
      providerName: "Equine Medical Services",
      locationName: "Recipient Farm",
    },
  });
  assert.equal(transfer.status, 201, JSON.stringify(transfer.data));
  assert.equal(transfer.data.embryoTransfer.serviceMode, "outsourced");
  const transferPatch = await call(`/api/workspace/reproduction/embryo-transfers/${transfer.data.embryoTransfer.id}`, {
    as: member,
    stable,
    method: "PATCH",
    json: { locationName: "At Ranch" },
  });
  assert.equal(transferPatch.status, 200, JSON.stringify(transferPatch.data));
  assert.equal(transferPatch.data.embryoTransfer.locationName, "At Ranch");
});

test("billingClientId persists on mares, inventory, frozen embryos, and ICSI sessions", async () => {
  const createdClient = await call("/api/workspace/billing/clients", {
    as: owner,
    stable,
    json: { name: "Dana Smith", email: "dana@example.test" },
  });
  assert.equal(createdClient.status, 201, JSON.stringify(createdClient.data));
  const clientId = createdClient.data.client.id;

  const ownerList = await call("/api/workspace/billing/clients", { as: owner, stable });
  assert.equal(ownerList.status, 200, JSON.stringify(ownerList.data));
  assert.ok(ownerList.data.clients.some((row) => row.id === clientId));
  assert.equal((await call("/api/workspace/billing/clients", { as: member, stable })).status, 403);
  const staffList = await call("/api/workspace/reproduction/clients", { as: member, stable });
  assert.equal(staffList.status, 200, JSON.stringify(staffList.data));
  assert.ok(staffList.data.clients.some((row) => row.id === clientId && row.name === "Dana Smith"));

  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Client Mare", ownership: "client", clientName: "Dana Smith", billingClientId: clientId },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  assert.equal(horse.data.item.billingClientId, clientId);
  const kept = await call(`/api/inventory/${horse.data.item.id}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { breed: "Quarter Horse", horseName: "Client Mare II", ownership: "client", clientName: "Dana Smith" },
  });
  assert.equal(kept.status, 200, JSON.stringify(kept.data));
  assert.equal(kept.data.item.billingClientId, clientId);

  const mare = await call("/api/workspace/reproduction/mares", {
    as: member,
    stable,
    json: { memberHorseId: horse.data.item.id, role: "donor", billingClientId: clientId },
  });
  assert.equal(mare.status, 201, JSON.stringify(mare.data));
  assert.equal(mare.data.mare.billingClientId, clientId);
  const mares = await call("/api/workspace/reproduction/mares", { as: member, stable });
  assert.ok(mares.data.mares.some((row) => row.memberHorseId === horse.data.item.id && row.billingClientId === clientId));

  const embryo = await call("/api/workspace/reproduction/frozen-embryos", {
    as: member,
    stable,
    json: {
      ownership: "client",
      billingClientId: clientId,
      donorMareName: "Client Mare",
      stallionName: "Dash For Cash",
      origin: "icsi",
    },
  });
  assert.equal(embryo.status, 201, JSON.stringify(embryo.data));
  assert.equal(embryo.data.item.billingClientId, clientId);
  const embryoPatch = await call(`/api/workspace/reproduction/embryos/${embryo.data.item.id}`, {
    as: member,
    stable,
    method: "PATCH",
    json: { notes: "Client embryo" },
  });
  assert.equal(embryoPatch.status, 200, JSON.stringify(embryoPatch.data));
  assert.equal(embryoPatch.data.item.billingClientId, clientId);
});

test("ICSI sessions can be created, filtered, frozen into embryos, and deleted", async () => {
  const created = await call("/api/workspace/reproduction/icsi-sessions", {
    as: member,
    stable,
    json: {
      donorMareId: horseId,
      donorName: "Daisy",
      stallionName: "Dash For Cash",
      aspirationDate: "2026-05-10",
      clinicName: "Equine Medical Services",
      labName: "North Lab",
      oocytesCollected: 12,
      oocytesMatured: 9,
      cleavedCount: 6,
      embryosProduced: 2,
      status: "in_lab",
      ownership: "client",
      notes: "Ship oocytes overnight",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.session.serviceMode, "outsourced");
  assert.equal(created.data.session.embryosProduced, 2);
  const sessionId = created.data.session.id;

  const listed = await call(`/api/reproduction/icsi-sessions?ownership=client&status=in_lab&donorMareId=${horseId}`, { as: member, stable });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.sessions.length, 1);

  const patched = await call(`/api/workspace/reproduction/icsi-sessions/${sessionId}`, {
    as: member,
    stable,
    method: "PATCH",
    json: { status: "aspirated", labName: "West Lab" },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.session.labName, "West Lab");

  const frozen = await call(`/api/workspace/reproduction/icsi-sessions/${sessionId}/freeze`, {
    as: member,
    stable,
    json: {
      storageFacility: "Ranch Tank Room",
      tank: "Tank A",
      canister: "2",
      cane: "C12",
      straw: "S4",
      grade: "1",
      freezeDate: "2026-05-18",
    },
  });
  assert.equal(frozen.status, 201, JSON.stringify(frozen.data));
  assert.equal(frozen.data.items.length, 2);
  assert.equal(frozen.data.session.status, "embryos_frozen");
  assert.equal(frozen.data.items[0].origin, "icsi");
  assert.equal(frozen.data.items[0].donorMareName, "Daisy");
  assert.equal(frozen.data.items[0].labName, "West Lab");
  assert.equal(frozen.data.items[0].tankName, "Tank A");
  assert.equal(frozen.data.items[0].icsiSessionId, sessionId);
  assert.equal(frozen.data.items[0].ownership, "client");

  const embryos = await call("/api/workspace/reproduction/frozen-embryos?origin=icsi", { as: member, stable });
  assert.ok(embryos.data.items.some((row) => row.icsiSessionId === sessionId));

  const spare = await call("/api/workspace/reproduction/icsi-sessions", {
    as: member,
    stable,
    json: { donorName: "Daisy", stallionName: "Dash For Cash", status: "scheduled" },
  });
  assert.equal(spare.status, 201, JSON.stringify(spare.data));
  const removed = await call(`/api/workspace/reproduction/icsi-sessions/${spare.data.session.id}`, { as: member, stable, method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.ok, true);
});

test("marking a mare in foal saves stallion, breed dates, and auto-computed foaling dates", async () => {
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "In Foal Mae", ownership: "stable" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  const mareHorseId = horse.data.item.id;
  const enrolled = await call("/api/workspace/reproduction/mares", {
    as: member,
    stable,
    json: { memberHorseId: mareHorseId, role: "broodmare", reproductiveStatus: "open" },
  });
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.data));

  const patched = await call(`/api/workspace/reproduction/mares/${mareHorseId}`, {
    as: member,
    stable,
    method: "PATCH",
    json: {
      reproductiveStatus: "in_foal",
      stallionName: "Dash For Cash",
      breedDates: ["2026-03-28", "2026-04-01"],
      conceptionDate: "2026-04-01",
    },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.mare.reproductiveStatus, "in_foal");
  assert.equal(patched.data.mare.inFoalTo, "Dash For Cash");
  assert.deepEqual(patched.data.mare.breedDates, ["2026-03-28", "2026-04-01"]);
  assert.equal(patched.data.mare.conceptionDate, "2026-04-01");
  assert.equal(patched.data.mare.expectedFoalingDate, "2027-03-07");
  assert.equal(patched.data.mare.foalWatchStartDate, "2027-02-15");
  assert.ok(patched.data.mare.pregnancyId);

  const listed = await call("/api/workspace/reproduction/mares", { as: member, stable });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const summary = listed.data.mares.find((row) => row.memberHorseId === mareHorseId);
  assert.ok(summary);
  assert.equal(summary.pregnancyId, patched.data.mare.pregnancyId);
  assert.equal(summary.inFoalTo, "Dash For Cash");
  assert.deepEqual(summary.breedDates, ["2026-03-28", "2026-04-01"]);
  assert.equal(summary.conceptionDate, "2026-04-01");
  assert.equal(summary.expectedFoalingDate, "2027-03-07");
  assert.equal(summary.foaledAt, null);

  const detail = await call(`/api/workspace/reproduction/mares/${mareHorseId}`, { as: member, stable });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.mare.inFoalTo, "Dash For Cash");
  assert.deepEqual(detail.data.breedDates, ["2026-03-28", "2026-04-01"]);
  assert.equal(detail.data.pregnancy.stallionName, "Dash For Cash");
  assert.equal(detail.data.pregnancy.expectedFoalingDate, "2027-03-07");
});

test("editing an in-foal mare or pregnancy updates stallion, conception, and expected foaling", async () => {
  const listed = await call("/api/workspace/reproduction/mares", { as: member, stable });
  const mare = listed.data.mares.find((row) => row.horseName === "In Foal Mae");
  assert.ok(mare?.pregnancyId);

  const edited = await call(`/api/workspace/reproduction/mares/${mare.memberHorseId}`, {
    as: member,
    stable,
    method: "PATCH",
    json: {
      inFoalTo: "First Down Dash",
      conceptionDate: "2026-04-10",
      breedDates: ["2026-04-08", "2026-04-10"],
    },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.mare.inFoalTo, "First Down Dash");
  assert.equal(edited.data.mare.conceptionDate, "2026-04-10");
  assert.equal(edited.data.mare.expectedFoalingDate, "2027-03-16");
  assert.deepEqual(edited.data.mare.breedDates, ["2026-04-08", "2026-04-10"]);

  const pregnancy = await call(`/api/workspace/reproduction/pregnancies/${mare.pregnancyId}`, {
    as: member,
    stable,
    method: "PATCH",
    json: {
      stallionName: "Corona Cartel",
      conceptionDate: "2026-04-12",
      breedDates: ["2026-04-12"],
    },
  });
  assert.equal(pregnancy.status, 200, JSON.stringify(pregnancy.data));
  assert.equal(pregnancy.data.pregnancy.stallionName, "Corona Cartel");
  assert.equal(pregnancy.data.pregnancy.conceptionDate, "2026-04-12");
  assert.equal(pregnancy.data.pregnancy.expectedFoalingDate, "2027-03-18");

  const overridden = await call(`/api/workspace/reproduction/pregnancies/${mare.pregnancyId}`, {
    as: member,
    stable,
    method: "PATCH",
    json: { conceptionDate: "2026-04-12", expectedFoalingDate: "2027-03-20" },
  });
  assert.equal(overridden.status, 200, JSON.stringify(overridden.data));
  assert.equal(overridden.data.pregnancy.expectedFoalingDate, "2027-03-20");
});

test("a pregnant check copies the stallion from the linked cycle", async () => {
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Check Mae", ownership: "stable" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  const mareHorseId = horse.data.item.id;
  const enrolled = await call("/api/workspace/reproduction/mares", {
    as: member,
    stable,
    json: { memberHorseId: mareHorseId, role: "broodmare" },
  });
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.data));
  const cycle = await call("/api/workspace/reproduction/cycles", {
    as: member,
    stable,
    json: {
      memberHorseId: mareHorseId,
      seasonYear: 2026,
      breedingMethod: "cooled_ai",
      stallionName: "Dash For Cash",
      breedingDates: ["2026-04-01"],
    },
  });
  assert.equal(cycle.status, 201, JSON.stringify(cycle.data));
  const check = await call("/api/workspace/reproduction/checks", {
    as: member,
    stable,
    json: {
      memberHorseId: mareHorseId,
      cycleId: cycle.data.cycle.id,
      checkType: "pregnancy_check",
      pregnancyStatus: "pregnant",
      gestationalDays: 16,
      checkedAt: "2026-04-17T12:00:00.000Z",
    },
  });
  assert.equal(check.status, 201, JSON.stringify(check.data));
  const detail = await call(`/api/workspace/reproduction/mares/${mareHorseId}`, { as: member, stable });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.mare.reproductiveStatus, "in_foal");
  assert.equal(detail.data.pregnancy.stallionName, "Dash For Cash");
  assert.equal(detail.data.mare.inFoalTo, "Dash For Cash");
  assert.deepEqual(detail.data.mare.breedDates, ["2026-04-01"]);
});

test("recording foaledAt surfaces on mare list and detail", async () => {
  const listed = await call("/api/workspace/reproduction/mares", { as: member, stable });
  const mare = listed.data.mares.find((row) => row.horseName === "In Foal Mae");
  assert.ok(mare);
  const foaled = await call(`/api/workspace/reproduction/mares/${mare.memberHorseId}`, {
    as: member,
    stable,
    method: "PATCH",
    json: { reproductiveStatus: "foaled", foaledAt: "2027-03-18T04:15:00.000Z" },
  });
  assert.equal(foaled.status, 200, JSON.stringify(foaled.data));
  assert.equal(foaled.data.mare.reproductiveStatus, "foaled");
  assert.equal(foaled.data.mare.foaledAt, "2027-03-18T04:15:00.000Z");
  assert.equal(foaled.data.mare.pregnancyId, mare.pregnancyId);

  const mares = await call("/api/workspace/reproduction/mares", { as: member, stable });
  const summary = mares.data.mares.find((row) => row.memberHorseId === mare.memberHorseId);
  assert.equal(summary.foaledAt, "2027-03-18T04:15:00.000Z");
  assert.equal(summary.pregnancyId, mare.pregnancyId);

  const detail = await call(`/api/workspace/reproduction/mares/${mare.memberHorseId}`, { as: member, stable });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.mare.foaledAt, "2027-03-18T04:15:00.000Z");
  assert.equal(detail.data.foaling.foaledAt, "2027-03-18T04:15:00.000Z");
  assert.equal(detail.data.pregnancy.status, "foaled");
});

test("another stable cannot read or mutate mare pregnancy fields", async () => {
  const other = await call("/api/workspaces", { as: outsider, json: { name: "Other Foaling Barn" } });
  assert.equal(other.status, 201, JSON.stringify(other.data));
  const otherStable = other.data.stable.id;
  const listed = await call("/api/workspace/reproduction/mares", { as: member, stable });
  const mare = listed.data.mares.find((row) => row.horseName === "Check Mae");
  assert.ok(mare?.pregnancyId);

  assert.equal((await call("/api/workspace/reproduction/mares", { as: outsider, stable })).status, 403);
  const otherList = await call("/api/workspace/reproduction/mares", { as: outsider, stable: otherStable });
  assert.equal(otherList.status, 200, JSON.stringify(otherList.data));
  assert.equal(otherList.data.mares.some((row) => row.memberHorseId === mare.memberHorseId), false);

  assert.equal((await call(`/api/workspace/reproduction/mares/${mare.memberHorseId}`, { as: outsider, stable: otherStable })).status, 404);
  const stolenPatch = await call(`/api/workspace/reproduction/mares/${mare.memberHorseId}`, {
    as: outsider,
    stable: otherStable,
    method: "PATCH",
    json: { reproductiveStatus: "in_foal", stallionName: "Stolen Stallion", conceptionDate: "2026-05-01" },
  });
  assert.equal(stolenPatch.status, 404);
  const stolenPregnancy = await call(`/api/workspace/reproduction/pregnancies/${mare.pregnancyId}`, {
    as: outsider,
    stable: otherStable,
    method: "PATCH",
    json: { stallionName: "Stolen Stallion", conceptionDate: "2026-05-01" },
  });
  assert.equal(stolenPregnancy.status, 404);

  const kept = await call(`/api/workspace/reproduction/mares/${mare.memberHorseId}`, { as: member, stable });
  assert.equal(kept.data.mare.inFoalTo, "Dash For Cash");
  assert.equal(kept.data.pregnancy.stallionName, "Dash For Cash");
});

test("existing reproduction writes still work before the hybrid migration is applied", async () => {
  await db.exec(`
    alter table repro_frozen_embryos drop column if exists icsi_session_id;
    drop table if exists repro_icsi_sessions;
    alter table repro_mares drop column if exists billing_client_id;
    alter table repro_mares drop column if exists location_name;
    alter table repro_mares drop column if exists provider_name;
    alter table repro_mares drop column if exists service_mode;
    alter table repro_cycles drop column if exists location_name;
    alter table repro_cycles drop column if exists provider_name;
    alter table repro_cycles drop column if exists service_mode;
    alter table repro_mare_checks drop column if exists location_name;
    alter table repro_mare_checks drop column if exists provider_name;
    alter table repro_mare_checks drop column if exists service_mode;
    alter table repro_embryo_transfers drop column if exists location_name;
    alter table repro_embryo_transfers drop column if exists provider_name;
    alter table repro_embryo_transfers drop column if exists service_mode;
  `);
  const mares = await call("/api/workspace/reproduction/mares", { as: member, stable });
  assert.equal(mares.status, 200, JSON.stringify(mares.data));
  assert.equal(mares.data.mares[0].serviceMode, "in_house");
  const cycle = await call("/api/workspace/reproduction/cycles", {
    as: member,
    stable,
    json: { memberHorseId: horseId, seasonYear: 2027, breedingMethod: "cooled_ai", stallionName: "Dash For Cash", serviceMode: "outsourced" },
  });
  assert.equal(cycle.status, 201, JSON.stringify(cycle.data));
  assert.equal(cycle.data.cycle.serviceMode, "in_house");
  const pending = await call("/api/workspace/reproduction/icsi-sessions", { as: member, stable });
  assert.equal(pending.status, 503);
  assert.equal(pending.data.code, "schema_pending");
});
