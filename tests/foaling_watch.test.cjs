// Foaling Watch collar numbers, mare photos, and daily bag check-ins.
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
const outsider = "73333333-3333-4333-8333-333333333333";
const tokens = {};
const stored = new Map();
let database, db, server, origin, stable, horseId, mareId, photoUrl;

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("foaling-watch")]);
const JPEG_DATA = "data:image/jpeg;base64," + JPEG.toString("base64");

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

function dayOffset(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

test("staff can save a collar number, mare photo, and Foaling Watch flag", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Watch Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Watch Mae", ownership: "stable" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.item.id;
  const mare = await call("/api/workspace/reproduction/mares", {
    as: member,
    stable,
    json: { memberHorseId: horseId, collarNumber: "12", foalingWatchActive: true },
  });
  assert.equal(mare.status, 201, JSON.stringify(mare.data));
  mareId = mare.data.mare.id;
  assert.equal(mare.data.mare.collarNumber, "12");
  assert.equal(mare.data.mare.foalingWatchActive, true);
  assert.equal(mare.data.mare.marePhotoUrl, null);

  const uploaded = await call("/api/workspace/reproduction/foaling-watch/upload-photo", {
    as: member,
    stable,
    type: "image/jpeg",
    body: JPEG,
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
  photoUrl = uploaded.data.url;
  assert.match(photoUrl, /^\/api\/workspace\/reproduction\/foaling-watch\/photos\/[0-9a-f-]{36}\.jpg$/);

  const photo = await call(`/api/workspace/reproduction/mares/${horseId}/photo`, {
    as: member,
    stable,
    json: { marePhotoUrl: photoUrl, collarNumber: "12A" },
  });
  assert.equal(photo.status, 200, JSON.stringify(photo.data));
  assert.equal(photo.data.mare.collarNumber, "12A");
  assert.equal(photo.data.mare.marePhotoUrl, photoUrl);

  const streamed = await call(photoUrl, { as: member, stable });
  assert.equal(streamed.status, 200);
  assert.equal(streamed.headers.get("cache-control"), "private, no-store");
  assert.equal((await call(photoUrl)).status, 401);

  const listed = await call("/api/workspace/reproduction/mares", { as: member, stable });
  const row = listed.data.mares.find((item) => item.memberHorseId === horseId);
  assert.equal(row.collarNumber, "12A");
  assert.equal(row.marePhotoUrl, photoUrl);
  assert.equal(row.foalingWatchActive, true);
});

test("a due mare appears on Foaling Watch and a missing check-in is flagged", async () => {
  const preg = await call("/api/workspace/reproduction/pregnancies", {
    as: member,
    stable,
    json: { carryingHorseId: horseId, conceptionDate: "2026-02-01", stallionName: "Dash For Cash", expectedFoalingDate: dayOffset(2) },
  });
  assert.equal(preg.status, 201, JSON.stringify(preg.data));

  const board = await call("/api/workspace/reproduction/foaling-watch?windowDays=14", { as: member, stable });
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(board.data.summary.totalOnWatch, 1);
  assert.equal(board.data.summary.missingToday, 1);
  assert.equal(board.data.mares[0].horseName, "Watch Mae");
  assert.equal(board.data.mares[0].collarNumber, "12A");
  assert.equal(board.data.mares[0].checkedInToday, false);
  assert.equal(board.data.mares[0].alertLevel, "missing_checkin");
  assert.equal(board.data.mares[0].pregnancy.daysUntilFoaling, 2);

  const overview = await call("/api/workspace/reproduction/overview", { as: owner, stable });
  assert.equal(overview.status, 200);
  assert.equal(overview.data.foalingWatch.totalOnWatch, 1);
  assert.equal(overview.data.foalingWatch.missingToday, 1);
});

test("a daily bag check-in stores photos and raises BRING INSIDE when still outside", async () => {
  const checkin = await call("/api/workspace/reproduction/foaling-watch/checkins", {
    as: member,
    stable,
    json: {
      memberHorseId: horseId,
      bagPhotoBase64: JPEG_DATA,
      udderStage: "waxing_dripping",
      locationStatus: "outside_pasture",
      milkDripping: true,
      notes: "Waxed this morning",
    },
  });
  assert.equal(checkin.status, 201, JSON.stringify(checkin.data));
  assert.equal(checkin.data.checkin.udderStage, "waxing_dripping");
  assert.equal(checkin.data.checkin.urgencyLevel, "bring_inside");
  assert.equal(checkin.data.checkin.checkedInByName, "Milo Test");
  assert.match(checkin.data.checkin.bagPhotoUrl, /^\/api\/workspace\/reproduction\/foaling-watch\/photos\//);

  const board = await call("/api/workspace/reproduction/foaling-watch", { as: member, stable });
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(board.data.summary.checkedInToday, 1);
  assert.equal(board.data.summary.urgentBringInside, 1);
  assert.equal(board.data.mares[0].checkedInToday, true);
  assert.equal(board.data.mares[0].alertLevel, "bring_inside");
  assert.equal(board.data.mares[0].latestCheckin.notes, "Waxed this morning");
  assert.equal(board.data.mares[0].recentCheckins.length, 1);

  const history = await call(`/api/workspace/reproduction/mares/${mareId}/foaling-checkins`, { as: member, stable });
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.checkins.length, 1);
  assert.equal(history.data.checkins[0].id, checkin.data.checkin.id);

  const bag = await call(checkin.data.checkin.bagPhotoUrl, { as: member, stable });
  assert.equal(bag.status, 200);
});

test("an outsider cannot read another barn's Foaling Watch board", async () => {
  assert.equal((await call("/api/workspace/reproduction/foaling-watch", { as: outsider, stable })).status, 403);
  const other = await call("/api/workspaces", { as: outsider, json: { name: "Other Watch Barn" } });
  assert.equal(other.status, 201, JSON.stringify(other.data));
  const otherBoard = await call("/api/workspace/reproduction/foaling-watch", { as: outsider, stable: other.data.stable.id });
  assert.equal(otherBoard.status, 200, JSON.stringify(otherBoard.data));
  assert.equal(otherBoard.data.mares.length, 0);
});
