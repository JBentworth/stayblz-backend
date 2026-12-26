// Client Foaling Tracker shares: barn CRUD, mare isolation, flags, revoke, and camera stripping.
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
const luis = "72222222-2222-4222-8222-222222222222";
const other = "73333333-3333-4333-8333-333333333333";
const tokens = {};
let database, db, server, origin, stable, otherStable;
let luisMareId, barnMareId, otherMareId, luisHorseId, shareId, shareToken;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [
    [owner, "Olive"],
    [luis, "Luis"],
    [other, "Otto"],
  ]) {
    const email = name.toLowerCase() + "@example.test";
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

async function addMare(stableId, as, horseName, clientName) {
  const horse = await call("/api/inventory", {
    as,
    stable: stableId,
    json: { breed: "Quarter Horse", horseName, ownership: clientName ? "client" : "stable", clientName: clientName || undefined },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  const mare = await call("/api/workspace/reproduction/mares", {
    as,
    stable: stableId,
    json: { memberHorseId: horse.data.item.id, reproductiveStatus: "in_foal" },
  });
  assert.equal(mare.status, 201, JSON.stringify(mare.data));
  return { horseId: horse.data.item.id, mareId: mare.data.mare.id };
}

test("barn staff can share only this stable's mares with a signed-in client", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Share Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  const luisMare = await addMare(stable, owner, "Luis Mare", "Luis");
  const barnMare = await addMare(stable, owner, "Barn Mare");
  luisMareId = luisMare.mareId;
  luisHorseId = luisMare.horseId;
  barnMareId = barnMare.mareId;

  const otherBarn = await call("/api/workspaces", { as: other, json: { name: "Other Barn" } });
  assert.equal(otherBarn.status, 201, JSON.stringify(otherBarn.data));
  otherStable = otherBarn.data.stable.id;
  const foreign = await addMare(otherStable, other, "Otto Mare", "Otto");
  otherMareId = foreign.mareId;

  assert.equal((await call("/api/workspaces", { as: luis })).status, 200);
  const lookup = await call("/api/workspace/reproduction/client-shares/lookup-members?q=Luis", { as: owner, stable });
  assert.equal(lookup.status, 200, JSON.stringify(lookup.data));
  assert.ok((lookup.data.members ?? []).some((row) => row.clientUserId === luis || row.id === luis));

  const rejected = await call("/api/workspace/reproduction/client-shares", {
    as: owner,
    stable,
    json: { clientUserId: luis, clientName: "Luis", mareIds: [luisMareId, otherMareId] },
  });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.data));

  const pregnancy = await call("/api/workspace/reproduction/pregnancies", {
    as: owner,
    stable,
    json: { carryingHorseId: luisHorseId, stallionName: "Dash Ta Fame", conceptionDate: "2026-03-01" },
  });
  assert.equal(pregnancy.status, 201, JSON.stringify(pregnancy.data));
  await db.query(
    "insert into repro_reminders(stable_id,member_horse_id,reminder_type,title,due_at,notes) values ($1,$2,'foal_watch','1st pre-foaling shot', now() + interval '2 days', 'barn only note')",
    [stable, luisHorseId],
  );

  const share = await call("/api/workspace/reproduction/client-shares", {
    as: owner,
    stable,
    json: {
      clientUserId: luis,
      clientName: "Luis",
      clientEmail: "luis@example.test",
      mareIds: [luisMareId],
      includePhotoCheckins: true,
      includeShotReminders: true,
      includeCameraSnapshots: false,
      sendInviteNotice: true,
    },
  });
  assert.equal(share.status, 201, JSON.stringify(share.data));
  shareId = share.data.share.id;
  shareToken = share.data.share.shareToken;
  assert.equal(share.data.share.mares.length, 1);
  assert.equal(share.data.share.mares[0].id, luisMareId);
  assert.equal(share.data.share.clientProfile.clientUserId, luis);

  const listed = await call("/api/workspace/reproduction/client-shares", { as: owner, stable });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.shares.length, 1);

  const updated = await call(`/api/workspace/reproduction/client-shares/${shareId}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { includeShotReminders: true, note: "Watch Daisy this week", mareIds: [luisMareId] },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.share.note, "Watch Daisy this week");
});

test("optional check-in and camera tables stay hidden unless the share flags allow them", async () => {
  await db.exec(`
    alter table repro_mares add column if not exists collar_number text;
    alter table repro_mares add column if not exists mare_photo_url text;
    alter table repro_mares add column if not exists foaling_watch_active boolean not null default false;
    create table if not exists repro_foaling_checkins (
      id uuid primary key default gen_random_uuid(),
      stable_id uuid not null,
      repro_mare_id uuid not null,
      mare_photo_url text,
      bag_photo_url text,
      udder_stage text,
      notes text,
      checked_in_at timestamptz not null default now()
    );
    create table if not exists repro_foaling_cameras (
      id uuid primary key default gen_random_uuid(),
      stable_id uuid not null,
      mare_id uuid,
      member_horse_id uuid,
      watch_state text,
      latest_frame_url text,
      stream_url text,
      snapshot_url text,
      camera_username text,
      camera_password text
    );
    create table if not exists repro_camera_ai_events (
      id uuid primary key default gen_random_uuid(),
      stable_id uuid not null,
      camera_id uuid,
      mare_id uuid,
      member_horse_id uuid,
      ai_watch_state text,
      latest_frame_url text,
      snapshot_url text,
      created_at timestamptz not null default now()
    );
  `);
  await db.query("update repro_mares set collar_number='12', mare_photo_url='https://cdn.example.test/mare.jpg', foaling_watch_active=true where id=$1", [luisMareId]);
  await db.query(
    "insert into repro_foaling_checkins(stable_id,repro_mare_id,mare_photo_url,bag_photo_url,udder_stage,notes) values ($1,$2,'https://cdn.example.test/mare.jpg','https://cdn.example.test/bag.jpg','waxing_dripping','Bag waxed overnight')",
    [stable, luisMareId],
  );
  const camera = await db.query(
    "insert into repro_foaling_cameras(stable_id,mare_id,member_horse_id,watch_state,latest_frame_url,stream_url,snapshot_url,camera_username,camera_password) values ($1,$2,$3,'watching','https://cdn.example.test/frame.jpg','rtsp://camera.example.test/live','https://camera.example.test/secret.jpg','cam-user','cam-pass') returning id",
    [stable, luisMareId, luisHorseId],
  );
  await db.query(
    "insert into repro_camera_ai_events(stable_id,camera_id,mare_id,ai_watch_state,latest_frame_url,snapshot_url) values ($1,$2,$3,'imminent','https://cdn.example.test/frame.jpg','https://camera.example.test/secret.jpg')",
    [stable, camera.rows[0].id, luisMareId],
  );

  const hidden = await call("/api/reproduction/shared-foaling-tracker", { as: luis });
  assert.equal(hidden.status, 200, JSON.stringify(hidden.data));
  const hiddenMare = hidden.data.stables[0].mares.find((row) => row.mareId === luisMareId);
  assert.ok(hiddenMare);
  assert.equal(hiddenMare.horseName, "Luis Mare");
  assert.equal(hiddenMare.collarNumber, "12");
  assert.equal(hiddenMare.marePhotoUrl, "https://cdn.example.test/mare.jpg");
  assert.equal(hiddenMare.stallionName, "Dash Ta Fame");
  assert.ok(Array.isArray(hiddenMare.reminders));
  assert.equal(hiddenMare.reminders[0].notes, undefined);
  assert.equal(hiddenMare.photoCheckins[0].bagPhotoUrl, "https://cdn.example.test/bag.jpg");
  assert.equal(hiddenMare.camera, undefined);
  assert.equal(JSON.stringify(hidden.data).includes("rtsp://"), false);
  assert.equal(JSON.stringify(hidden.data).includes("cam-pass"), false);
  assert.equal(JSON.stringify(hidden.data).includes("snapshot_url"), false);
  assert.equal(hidden.data.stables[0].mares.some((row) => row.mareId === barnMareId), false);

  const camerasOn = await call(`/api/workspace/reproduction/client-shares/${shareId}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { includeCameraSnapshots: true },
  });
  assert.equal(camerasOn.status, 200, JSON.stringify(camerasOn.data));
  const shown = await call("/api/reproduction/shared-foaling-tracker", { as: luis });
  const shownMare = shown.data.stables[0].mares.find((row) => row.mareId === luisMareId);
  assert.equal(shownMare.camera.watchState, "imminent");
  assert.equal(shownMare.camera.latestFrameUrl, "https://cdn.example.test/frame.jpg");
  assert.equal(JSON.stringify(shown.data).includes("rtsp://"), false);
  assert.equal(JSON.stringify(shown.data).includes("https://camera.example.test/secret.jpg"), false);
  assert.equal(JSON.stringify(shown.data).includes("cam-pass"), false);

  const flagsOff = await call(`/api/workspace/reproduction/client-shares/${shareId}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { includePhotoCheckins: false, includeShotReminders: false, includeCameraSnapshots: false },
  });
  assert.equal(flagsOff.status, 200, JSON.stringify(flagsOff.data));
  const stripped = await call("/api/reproduction/shared-foaling-tracker", { as: luis });
  const strippedMare = stripped.data.stables[0].mares.find((row) => row.mareId === luisMareId);
  assert.equal(strippedMare.photoCheckins, undefined);
  assert.equal(strippedMare.reminders, undefined);
  assert.equal(strippedMare.camera, undefined);

  const tokenRead = await call(`/api/reproduction/shared-foaling-tracker/token/${shareToken}`);
  assert.equal(tokenRead.status, 200, JSON.stringify(tokenRead.data));
  assert.equal(tokenRead.data.stables[0].mares.length, 1);
  assert.equal(tokenRead.data.stables[0].mares[0].mareId, luisMareId);
});

test("another signed-in user sees no shared mares, and revoke closes the tracker", async () => {
  const outsider = await call("/api/reproduction/shared-foaling-tracker", { as: other });
  assert.equal(outsider.status, 200, JSON.stringify(outsider.data));
  assert.deepEqual(outsider.data.stables, []);

  const revoked = await call(`/api/workspace/reproduction/client-shares/${shareId}`, { as: owner, stable, method: "DELETE" });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  assert.equal(revoked.data.share.active, false);

  const after = await call("/api/reproduction/shared-foaling-tracker", { as: luis });
  assert.equal(after.status, 200, JSON.stringify(after.data));
  assert.deepEqual(after.data.stables, []);
  assert.equal((await call(`/api/reproduction/shared-foaling-tracker/token/${shareToken}`)).status, 404);
});
