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
