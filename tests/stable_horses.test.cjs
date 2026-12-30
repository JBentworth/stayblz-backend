// Stable Inventory: "client's horse" label and one photo per horse (boss, 2026-11-29). R2 is a fake here: nothing
// contacts Cloudflare, and every key must stay under stayblz/ (Suprah shares the real buckets).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const R2_ENV = {
  R2_ACCESS_KEY_ID: "test-access-key-id-0000000000000",
  R2_SECRET_ACCESS_KEY: "test-secret-0000000000000000000000000000000000000000000000000000",
  R2_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  R2_BUCKET_PRIVATE: "shared-private",
  R2_BUCKET_PUBLIC: "shared-public",
};
Object.assign(process.env, R2_ENV);
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { setR2ClientForTests } = require("../dist/lib/r2Storage");

const owner = "51111111-1111-4111-8111-111111111111";
const member = "52222222-2222-4222-8222-222222222222";
const outsider = "53333333-3333-4333-8333-333333333333";
const tokens = {};
let database, db, server, origin, stable;

const objects = new Map();
setR2ClientForTests({
  send: async (command) => {
    const kind = command.constructor.name;
    const { Bucket, Key, Body, ContentType } = command.input;
    assert.ok(Key.startsWith("stayblz/"), "every R2 key stays in the Stayblz folder: " + Key);
    const id = `${Bucket}/${Key}`;
    if (kind === "PutObjectCommand") return void objects.set(id, { body: Buffer.from(Body), type: ContentType });
    if (kind === "GetObjectCommand") {
      const found = objects.get(id);
      if (!found) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
      return { ContentType: found.type, ContentLength: found.body.length, Body: { transformToByteArray: async () => new Uint8Array(found.body) } };
    }
    if (kind === "DeleteObjectCommand") return void objects.delete(id);
    throw new Error("unexpected " + kind);
  },
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fake jpeg body")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png")]);

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [member, "Milo"], [outsider, "Otto"]]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  setR2ClientForTests(null);
  Object.keys(R2_ENV).forEach((k) => delete process.env[k]);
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

test("set up: a stable with an owner and a plain member", async () => {
  const r = await call("/api/workspaces", { as: owner, json: { name: "Sunrise Barn" } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  stable = r.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
});

test("a stable horse can be marked as a client's horse, with the client's name", async () => {
  const own = await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Home Bred", clientName: "Ignored" } });
  assert.equal(own.status, 201, JSON.stringify(own.data));
  assert.equal(own.data.item.ownership, "stable");
  assert.equal(own.data.item.clientName, "", "the stable's own horse never keeps a client name");
  assert.equal(own.data.item.photoVersion, null);

  const client = await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Boarder", ownership: "client", clientName: "  Dana Smith  " } });
  assert.equal(client.status, 201);
  assert.equal(client.data.item.ownership, "client");
  assert.equal(client.data.item.clientName, "Dana Smith");

  // Switching back to the stable's own horse drops the client name.
  const back = await call(`/api/inventory/${client.data.item.id}`, { as: owner, stable, method: "PATCH", json: { breed: "Thoroughbred", horseName: "Boarder", ownership: "stable", clientName: "Dana Smith" } });
  assert.equal(back.status, 200);
  assert.deepEqual([back.data.item.ownership, back.data.item.clientName], ["stable", ""]);

  assert.equal((await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Bad", ownership: "partner" } })).status, 400);
  assert.equal((await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Bad", ownership: "client", clientName: 42 } })).status, 400);
  // Spaces only = no name yet (not an error).
  const blank = await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Unnamed Client", ownership: "client", clientName: "   " } });
  assert.equal(blank.status, 201);
  assert.deepEqual([blank.data.item.ownership, blank.data.item.clientName], ["client", ""]);
  assert.equal((await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Long", ownership: "client", clientName: "x".repeat(121) } })).status, 400);
  // Plain members can't change records.
  assert.equal((await call("/api/inventory", { as: member, stable, json: { breed: "Thoroughbred", horseName: "Nope", ownership: "client" } })).status, 403);
  // Both show in the list with their labels.
  const list = await call("/api/inventory", { as: member, stable });
  assert.deepEqual(list.data.items.map((i) => [i.horseName, i.ownership]), [["Home Bred", "stable"], ["Boarder", "stable"], ["Unnamed Client", "client"]]);
});

test("stable horse photos: managers upload, members see, others can't, edits keep it, replace and remove clean up", async () => {
  const horse = (await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Photo Star", ownership: "client", clientName: "Dana Smith" } })).data.item;

  // Only real photos, within the size limit, and only from the owner or a manager.
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  assert.equal((await call(`/api/inventory/${horse.id}/photo`, { as: owner, stable, body: svg, type: "image/svg+xml" })).status, 415);
  assert.equal((await call(`/api/inventory/${horse.id}/photo`, { as: owner, stable, body: Buffer.from("not a jpeg"), type: "image/jpeg" })).status, 415);
  const huge = Buffer.concat([JPEG, Buffer.alloc(6 * 1024 * 1024)]);
  assert.equal((await call(`/api/inventory/${horse.id}/photo`, { as: owner, stable, body: huge, type: "image/jpeg" })).status, 413);
  assert.equal((await call(`/api/inventory/${horse.id}/photo`, { as: member, stable, body: JPEG, type: "image/jpeg" })).status, 403);
  assert.equal((await call(`/api/inventory/${horse.id}/photo`, { as: outsider, stable, body: JPEG, type: "image/jpeg" })).status, 403);
  assert.equal(objects.size, 0, "nothing was stored");

  const up = await call(`/api/inventory/${horse.id}/photo`, { as: owner, stable, body: JPEG, type: "image/jpeg" });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  const v1 = up.data.item.photoVersion;
  assert.match(v1, /^[0-9a-f-]{36}$/);
  assert.equal(up.data.item.photo, undefined, "the storage path never goes to the browser");
  assert.deepEqual([...objects.keys()], [`shared-private/stayblz/community/stable-horses/${stable}/${horse.id}/${v1}`]);

  // Any member of the stable can see it (no stable header needed: it's an <img>); nobody else can.
  const seen = await call(`/api/inventory-photos/${horse.id}/${v1}`, { as: member });
  assert.equal(seen.status, 200);
  assert.deepEqual(seen.buffer, JPEG);
  assert.equal(seen.headers.get("content-type"), "image/jpeg");
  assert.match(seen.headers.get("cache-control"), /private/);
  assert.equal((await call(`/api/inventory-photos/${horse.id}/${v1}`, { as: outsider })).status, 404);
  assert.equal((await call(`/api/inventory-photos/${horse.id}/${v1}`)).status, 401);
  assert.equal((await call(`/api/inventory-photos/${horse.id}/not-a-uuid`, { as: member })).status, 404);

  // Editing the details keeps the photo and the client label.
  const edited = await call(`/api/inventory/${horse.id}`, { as: owner, stable, method: "PATCH", json: { breed: "Thoroughbred", horseName: "Photo Star II", ownership: "client", clientName: "Dana Smith" } });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.item.photoVersion, v1);
  assert.equal(edited.data.item.horseName, "Photo Star II");
  // The tracker shows it too.
  assert.equal((await call(`/api/horses/${horse.id}`, { as: member, stable })).data.horse.photoVersion, v1);

  // Replacing deletes the old file; its address stops working.
  const second = await call(`/api/inventory/${horse.id}/photo`, { as: owner, stable, body: PNG, type: "image/png" });
  const v2 = second.data.item.photoVersion;
  assert.notEqual(v2, v1);
  assert.deepEqual([...objects.keys()], [`shared-private/stayblz/community/stable-horses/${stable}/${horse.id}/${v2}`]);
  assert.equal((await call(`/api/inventory-photos/${horse.id}/${v1}`, { as: member })).status, 404);
  assert.equal((await call(`/api/inventory-photos/${horse.id}/${v2}`, { as: member })).headers.get("content-type"), "image/png");

  // Members can't remove it; the owner can.
  assert.equal((await call(`/api/inventory/${horse.id}/photo/remove`, { as: member, stable, json: {} })).status, 403);
  const removed = await call(`/api/inventory/${horse.id}/photo/remove`, { as: owner, stable, json: {} });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.item.photoVersion, null);
  assert.equal(removed.data.item.clientName, "Dana Smith");
  assert.equal(objects.size, 0);
  assert.equal((await call(`/api/inventory-photos/${horse.id}/${v2}`, { as: member })).status, 404);
});

// User, 2026-12-01: the client can be just a name, or someone on the team (a Stayblz account that's a member).
test("a client horse can be linked to a team member: the server checks the team and keeps their current name", async () => {
  const linked = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Thoroughbred", horseName: "Milo's Mare", ownership: "client", clientUserId: member.toUpperCase(), clientName: "Someone Else" },
  });
  assert.equal(linked.status, 201, JSON.stringify(linked.data));
  assert.equal(linked.data.item.clientUserId, member, "saved as the member's own id");
  assert.equal(linked.data.item.clientName, "Milo Test", "the name comes from the team, not the browser");
  const id = linked.data.item.id;

  // Only people on this team, and only real ids.
  const outside = await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Otto's", ownership: "client", clientUserId: outsider } });
  assert.equal(outside.status, 400);
  assert.equal(outside.data.code, "client_not_on_team");
  assert.equal((await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Bad", ownership: "client", clientUserId: "milo" } })).status, 400);
  assert.equal((await call("/api/inventory", { as: owner, stable, json: { breed: "Thoroughbred", horseName: "Bad", ownership: "client", clientUserId: 7 } })).status, 400);
  // Plain members still can't save.
  assert.equal((await call(`/api/inventory/${id}`, { as: member, stable, method: "PATCH", json: { breed: "Thoroughbred", horseName: "Mine", ownership: "client", clientUserId: member } })).status, 403);

  // Everyone on the team sees the link, in the list, one horse and the tracker.
  const seen = (await call("/api/inventory", { as: member, stable })).data.items.find((i) => i.id === id);
  assert.deepEqual([seen.clientUserId, seen.clientName], [member, "Milo Test"]);
  assert.equal((await call(`/api/inventory/${id}`, { as: member, stable })).data.item.clientUserId, member);
  assert.equal((await call(`/api/horses/${id}`, { as: member, stable })).data.horse.clientUserId, member);

  // A name change on the team shows on the horse.
  await db.query("update stable_memberships set display_name='Milo Renamed' where stable_id=$1 and user_id=$2", [stable, member]);
  assert.equal((await call(`/api/inventory/${id}`, { as: owner, stable })).data.item.clientName, "Milo Renamed");

  // Typing a name instead drops the link; so does making it the stable's own horse.
  const typed = await call(`/api/inventory/${id}`, { as: owner, stable, method: "PATCH", json: { breed: "Thoroughbred", horseName: "Milo's Mare", ownership: "client", clientUserId: null, clientName: "Dana Smith" } });
  assert.deepEqual([typed.data.item.clientUserId, typed.data.item.clientName], [null, "Dana Smith"]);
  await call(`/api/inventory/${id}`, { as: owner, stable, method: "PATCH", json: { breed: "Thoroughbred", horseName: "Milo's Mare", ownership: "client", clientUserId: member } });
  const own = await call(`/api/inventory/${id}`, { as: owner, stable, method: "PATCH", json: { breed: "Thoroughbred", horseName: "Milo's Mare", ownership: "stable", clientUserId: member } });
  assert.deepEqual([own.data.item.ownership, own.data.item.clientUserId, own.data.item.clientName], ["stable", null, ""]);

  // Someone who leaves the team: the horse keeps the name saved with it, no longer linked.
  await call(`/api/inventory/${id}`, { as: owner, stable, method: "PATCH", json: { breed: "Thoroughbred", horseName: "Milo's Mare", ownership: "client", clientUserId: member } });
  await db.query("delete from stable_memberships where stable_id=$1 and user_id=$2", [stable, member]);
  const left = (await call("/api/inventory", { as: owner, stable })).data.items.find((i) => i.id === id);
  assert.deepEqual([left.ownership, left.clientUserId, left.clientName], ["client", null, "Milo Renamed"]);
});

// Live HorseEditor (stayblz-frontend fbc6b967): a Barn Office client save spreads the form values, so a blank
// age or saddlecloth goes out as "". Those optional blanks must not block the save.
test("a Barn Office client horse saves with blank age and saddlecloth, and edits keep the client", async () => {
  const clientId = (await db.query(
    "insert into billing_clients(stable_id, name, created_by) values ($1, 'Kayson Turner', $2) returning id",
    [stable, owner],
  )).rows[0].id;
  const otherStable = (await call("/api/workspaces", { as: owner, json: { name: "Other Barn" } })).data.stable.id;
  const foreignClient = (await db.query(
    "insert into billing_clients(stable_id, name, created_by) values ($1, 'Other Client', $2) returning id",
    [otherStable, owner],
  )).rows[0].id;

  const liveForm = {
    horseName: "Bakers Kait",
    breed: "Thoroughbred",
    age: "",
    sex: "Mare",
    status: "Active",
    ownership: "client",
    clientName: "Kayson Turner",
    clientUserId: null,
    billingClientId: clientId,
    stable: "Supreme Q Racing",
    valueUsd: 0,
    acquiredAt: "2026-12-29",
    saddlecloth: "",
  };
  const created = await call("/api/inventory", { as: owner, stable, json: liveForm });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.item.horseName, "Bakers Kait");
  assert.equal(created.data.item.age, 0);
  assert.equal(created.data.item.saddlecloth, 0);
  assert.equal(created.data.item.ownership, "client");
  assert.equal(created.data.item.clientName, "Kayson Turner");
  assert.equal(created.data.item.billingClientId, clientId);
  assert.equal(created.data.item.clientUserId, null);

  const edited = await call(`/api/inventory/${created.data.item.id}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { ...liveForm, horseName: "Bakers Kait II", age: null, saddlecloth: null, valueUsd: "" },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.item.horseName, "Bakers Kait II");
  assert.equal(edited.data.item.age, 0);
  assert.equal(edited.data.item.saddlecloth, 0);
  assert.equal(edited.data.item.valueUsd, 0);
  assert.equal(edited.data.item.billingClientId, clientId);
  assert.equal(edited.data.item.clientName, "Kayson Turner");

  // Live Edit horse (Dec 29): breed TB, blank age and saddlecloth, Barn Office client, PATCH /api/inventory/:id.
  const editClient = (await db.query(
    "insert into billing_clients(stable_id, name, created_by) values ($1, 'Colton Vantassel', $2) returning id",
    [stable, owner],
  )).rows[0].id;
  const existing = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "TB", horseName: "Colton Vantassel", ownership: "client", clientName: "Colton Vantassel", billingClientId: editClient, age: 0, saddlecloth: 0 },
  });
  assert.equal(existing.status, 201, JSON.stringify(existing.data));
  const liveEdit = {
    horseName: "Colton Vantassel",
    breed: "TB",
    age: "",
    sex: "Not recorded",
    status: "Resting",
    ownership: "client",
    clientName: "Colton Vantassel",
    clientUserId: null,
    billingClientId: editClient,
    stable: "Stable",
    valueUsd: 0,
    acquiredAt: "2026-12-26",
    saddlecloth: "",
  };
  const patched = await call(`/api/inventory/${existing.data.item.id}`, { as: owner, stable, method: "PATCH", json: liveEdit });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.item.horseName, "Colton Vantassel");
  assert.equal(patched.data.item.breed, "TB");
  assert.equal(patched.data.item.age, 0);
  assert.equal(patched.data.item.sex, "Not recorded");
  assert.equal(patched.data.item.status, "Resting");
  assert.equal(patched.data.item.saddlecloth, 0);
  assert.equal(patched.data.item.stable, "Stable");
  assert.equal(patched.data.item.acquiredAt, "2026-12-26");
  assert.equal(patched.data.item.billingClientId, editClient);
  assert.equal(patched.data.item.clientName, "Colton Vantassel");

  const missingName = await call("/api/inventory", { as: owner, stable, json: { ...liveForm, horseName: "  " } });
  assert.equal(missingName.status, 400);
  assert.match(missingName.data.error, /horse name/i);
  const badAge = await call("/api/inventory", { as: owner, stable, json: { ...liveForm, age: 51 } });
  assert.equal(badAge.status, 400);
  assert.match(badAge.data.error, /age/i);
  const badCloth = await call(`/api/inventory/${created.data.item.id}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { ...liveForm, saddlecloth: 100 },
  });
  assert.equal(badCloth.status, 400);
  assert.match(badCloth.data.error, /saddlecloth/i);

  const foreign = await call("/api/inventory", { as: owner, stable, json: { ...liveForm, billingClientId: foreignClient } });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.data.code, "client_not_found");
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  assert.equal((await call("/api/inventory", { as: member, stable, json: liveForm })).status, 403);
});
