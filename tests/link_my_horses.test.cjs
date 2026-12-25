// Link personal My horses into the active stable inventory without re-entering them.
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
const math = require("../dist/lib/linkMyHorses");

const owner = "61111111-1111-4111-8111-111111111111";
const member = "62222222-2222-4222-8222-222222222222";
const outsider = "63333333-3333-4333-8333-333333333333";
const tokens = {};
let database, db, server, origin, stable;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [member, "Milo"], [outsider, "Otto"]]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set first_name=$2, last_name=$3, email=$4 where id=$1", [id, name, "Test", email]);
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
  let data = null;
  try {
    data = JSON.parse(await res.text());
  } catch {}
  return { status: res.status, data };
}

async function addHorse(as, fields) {
  const created = await call("/api/community/horses", {
    as,
    json: { name: "Bold Ruler", breed: "Thoroughbred", foaledYear: 2014, status: "racing", visibility: "members", ...fields },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return created.data.horse;
}

test("personal horse cards keep My horses status and inventory JSON matches barn shape", () => {
  const card = math.personalHorseCard(
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      owner_id: owner,
      name: "Stormy Sunday",
      breed: "Thoroughbred",
      sex: "mare",
      foaled_year: 2014,
      color: "Chestnut",
      sire: "Tapit",
      dam: "Storm Cat",
      dam_sire: "Storm Bird",
      status: "breeding",
      created_at: "2026-01-01T00:00:00Z",
    },
    null,
  );
  assert.equal(card.status, "breeding");
  assert.equal(card.sex, "mare");
  assert.equal(card.foalYear, 2014);
  assert.equal(card.damSire, "Storm Bird");
  assert.equal(card.alreadyLinked, false);
  const inventory = math.inventoryFromPersonalHorse(
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      owner_id: owner,
      name: "Stormy Sunday",
      breed: "Thoroughbred",
      sex: "mare",
      foaled_year: 2014,
      color: "Chestnut",
      sire: "Tapit",
      dam: "Storm Cat",
      dam_sire: "Storm Bird",
      status: "breeding",
      created_at: "2026-01-01T00:00:00Z",
    },
    "stable",
  );
  assert.equal(inventory.horseName, "Stormy Sunday");
  assert.equal(inventory.ownership, "stable");
  assert.equal(inventory.category, "breeding");
  assert.equal(inventory.sire, "Tapit");
  assert.equal(inventory.foalYear, 2014);
});

test("set up a stable, personal horses, and a co-owned mare", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Link Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
});

test("GET /api/inventory/my-horses lists owned and co-owned horses with link flags", async () => {
  const mare = await addHorse(owner, {
    name: "Stormy Sunday",
    sex: "mare",
    color: "Chestnut",
    sire: "Tapit",
    dam: "Storm Cat",
    damSire: "Storm Bird",
    status: "breeding",
    foaledYear: 2014,
  });
  const racer = await addHorse(owner, { name: "Fast Colt", sex: "colt", status: "racing", foaledYear: 2023 });
  const shared = await addHorse(outsider, { name: "Shared Mare", sex: "mare", status: "resting", foaledYear: 2016 });
  await db.query(
    "insert into owner_horse_members(horse_id, account_id, status, accepted_at) values ($1, $2, 'accepted', now())",
    [shared.id, owner],
  );

  const listed = await call("/api/inventory/my-horses", { as: owner, stable });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const names = listed.data.horses.map((horse) => horse.name).sort();
  assert.deepEqual(names, ["Fast Colt", "Shared Mare", "Stormy Sunday"]);
  const row = listed.data.horses.find((horse) => horse.ownerHorseId === mare.id);
  assert.equal(row.sex, "mare");
  assert.equal(row.breed, "Thoroughbred");
  assert.equal(row.color, "Chestnut");
  assert.equal(row.foalYear, 2014);
  assert.equal(row.status, "breeding");
  assert.equal(row.sire, "Tapit");
  assert.equal(row.dam, "Storm Cat");
  assert.equal(row.damSire, "Storm Bird");
  assert.equal(row.alreadyLinked, false);
  assert.equal(row.linkedMemberHorseId, null);
  assert.equal(listed.data.horses.find((horse) => horse.ownerHorseId === racer.id).status, "racing");

  const asMember = await call("/api/inventory/my-horses", { as: member, stable });
  assert.equal(asMember.status, 200, JSON.stringify(asMember.data));
  assert.equal(asMember.data.horses.length, 0);

  assert.equal((await call("/api/inventory/my-horses", { as: owner })).status, 403);
  assert.equal((await call("/api/inventory/my-horses", { as: outsider, stable })).status, 403);
});

test("POST /api/inventory/link-my-horses bulk-links, defaults ownership to stable, and skips duplicates", async () => {
  const listed = await call("/api/inventory/my-horses", { as: owner, stable });
  const mare = listed.data.horses.find((horse) => horse.name === "Stormy Sunday");
  const racer = listed.data.horses.find((horse) => horse.name === "Fast Colt");
  const shared = listed.data.horses.find((horse) => horse.name === "Shared Mare");

  const denied = await call("/api/inventory/link-my-horses", {
    as: member,
    stable,
    json: { ownerHorseIds: [mare.ownerHorseId] },
  });
  assert.equal(denied.status, 403);

  const empty = await call("/api/inventory/link-my-horses", { as: owner, stable, json: { ownerHorseIds: [] } });
  assert.equal(empty.status, 400);

  const stranger = await addHorse(outsider, { name: "Not Mine", sex: "gelding", status: "training" });
  const stolen = await call("/api/inventory/link-my-horses", {
    as: owner,
    stable,
    json: { ownerHorseIds: [mare.ownerHorseId, stranger.id] },
  });
  assert.equal(stolen.status, 403);
  assert.equal(stolen.data.code, "horse_not_owned");

  const linked = await call("/api/inventory/link-my-horses", {
    as: owner,
    stable,
    json: { ownerHorseIds: [mare.ownerHorseId, racer.ownerHorseId, shared.ownerHorseId] },
  });
  assert.equal(linked.status, 201, JSON.stringify(linked.data));
  assert.equal(linked.data.linkedCount, 3);
  assert.equal(linked.data.skippedCount, 0);
  assert.equal(linked.data.linked.length, 3);

  const again = await call("/api/inventory/link-my-horses", {
    as: owner,
    stable,
    json: { ownerHorseIds: [mare.ownerHorseId, racer.ownerHorseId] },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.linkedCount, 0);
  assert.equal(again.data.skippedCount, 2);

  const rows = await db.query("select owner_horse_id, inventory from member_horses where stable_id=$1 and owner_horse_id is not null", [stable]);
  assert.equal(rows.rows.length, 3);
  for (const row of rows.rows) {
    assert.equal(row.inventory.ownership, "stable");
    assert.equal(row.inventory.clientName, "");
  }
  const mareRow = rows.rows.find((row) => row.owner_horse_id === mare.ownerHorseId);
  assert.equal(mareRow.inventory.horseName, "Stormy Sunday");
  assert.equal(mareRow.inventory.sex, "mare");
  assert.equal(mareRow.inventory.category, "breeding");
  assert.equal(mareRow.inventory.sire, "Tapit");
  assert.equal(mareRow.inventory.damSire, "Storm Bird");
  assert.equal(mareRow.inventory.foalYear, 2014);
  assert.equal(mareRow.inventory.color, "Chestnut");

  const after = await call("/api/inventory/my-horses", { as: owner, stable });
  const linkedMare = after.data.horses.find((horse) => horse.ownerHorseId === mare.ownerHorseId);
  assert.equal(linkedMare.alreadyLinked, true);
  assert.equal(linkedMare.linkedMemberHorseId, mareRow ? linked.data.linked.find((item) => item.ownerHorseId === mare.ownerHorseId).memberHorseId : null);
});

test("GET /api/inventory hydrates linked personal fields and does not mark stable-owned links as sent by owner", async () => {
  const list = await call("/api/inventory", { as: owner, stable });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  const mare = list.data.items.find((item) => item.horseName === "Stormy Sunday");
  assert.ok(mare, JSON.stringify(list.data.items));
  assert.equal(mare.sex, "mare");
  assert.equal(mare.breed, "Thoroughbred");
  assert.equal(mare.color, "Chestnut");
  assert.equal(mare.foalYear, 2014);
  assert.equal(mare.category, "breeding");
  assert.equal(mare.sire, "Tapit");
  assert.equal(mare.dam, "Storm Cat");
  assert.equal(mare.damSire, "Storm Bird");
  assert.equal(mare.ownership, "stable");
  assert.equal(mare.sentByOwner, false);
  assert.ok(mare.ownerHorseId);

  await db.query("update owner_horses set sire=$2, status=$3, color=$4 where id=$1", [mare.ownerHorseId, "Curlin", "retired", "Bay"]);
  const fresh = await call("/api/inventory", { as: owner, stable });
  const updated = fresh.data.items.find((item) => item.horseName === "Stormy Sunday");
  assert.equal(updated.sire, "Curlin");
  assert.equal(updated.category, "retired");
  assert.equal(updated.color, "Bay");

  const clientHorse = await addHorse(owner, { name: "Client Mare", sex: "mare", status: "breeding", foaledYear: 2015 });
  const asClient = await call("/api/inventory/link-my-horses", {
    as: owner,
    stable,
    json: { ownerHorseIds: [clientHorse.id], ownership: "client" },
  });
  assert.equal(asClient.status, 201, JSON.stringify(asClient.data));
  const withClient = await call("/api/inventory", { as: owner, stable });
  const clientRow = withClient.data.items.find((item) => item.horseName === "Client Mare");
  assert.equal(clientRow.ownership, "client");
  assert.equal(clientRow.sentByOwner, true);
  assert.equal(clientRow.category, "breeding");
});
