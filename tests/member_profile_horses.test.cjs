// Member profiles show owned horses and personal Virtual Stable horses.
// Unset privacy defaults to members (visible to signed-in members). Explicit private stays private.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const steve = "b18ad2f9-9581-4b46-9760-c3be3a7377a7";
const jason = "fee2bc5f-3d44-4e28-a92f-635c3e97876a";
const viewer = "a1111111-1111-4111-8111-111111111111";
const people = {
  [steve]: ["Steve", "Berry", "steve@example.test"],
  [jason]: ["Jason", "Berry", "jason@example.test"],
  [viewer]: ["Ann", "Archer", "ann@example.test"],
};
const tokens = new Map();
let db, database, server, origin;
let jasonFedra, jasonKiss;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last, email]] of Object.entries(people)) {
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: "member", email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;

  jasonFedra = (
    await db.query(
      "insert into owner_horses(owner_id,name,breed,sex,foaled_year,sire,dam,trainer,visibility) values($1,'Fedra','Quarter Horse','mare',2022,'Hes Relentless','A Snowy Cartel','Raul Rosas','inherit') returning id",
      [jason],
    )
  ).rows[0].id;
  jasonKiss = (
    await db.query(
      "insert into owner_horses(owner_id,name,breed,sex,foaled_year,sire,dam,trainer,visibility) values($1,'Kiss N Rose','Quarter Horse','filly',2024,'Kiss My Hocks','Remember Mia Rose','Lindolfo Diaz','members') returning id",
      [jason],
    )
  ).rows[0].id;
  await db.query(
    "insert into virtual_horses(user_id,added_by,source,community_horse_id,name,breed,sex,foaled_year,sire,dam,trainer,notes) values ($1,$1,'community',$2,'Fedra','Quarter Horse','mare',2022,'Hes Relentless','A Snowy Cartel','Raul Rosas','private barn note')",
    [steve, jasonFedra],
  );
  await db.query(
    "insert into virtual_horses(user_id,added_by,source,community_horse_id,name,breed,sex,foaled_year,sire,dam,trainer,notes) values ($1,$1,'community',$2,'Kiss N Rose','Quarter Horse','filly',2024,'Kiss My Hocks','Remember Mia Rose','Lindolfo Diaz','do not publish')",
    [steve, jasonKiss],
  );
  await db.query(
    "insert into virtual_horses(user_id,added_by,source,name,breed,sex,foaled_year,sire,dam,trainer,notes) values ($1,$1,'manual','Stars And Strides','Thoroughbred','gelding',2022,'American Pharoah','Holiday Blues','William I Mott','secret watch note')",
    [steve],
  );
});

after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { Authorization: "Bearer " + tokens.get(user), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("unset profile and horse visibility default to members, the public signed-in setting", async () => {
  const settings = await call(steve, "/api/community/me");
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  assert.equal(settings.data.settings.inventoryVisibility, "members");

  const created = await call(viewer, "/api/community/horses", {
    body: { name: "Default Public", breed: "Thoroughbred" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.horse.visibility, "inherit");

  const listed = await call(steve, `/api/community/people/${viewer}/horses`);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const horse = listed.data.horses.find((row) => row.id === created.data.horse.id);
  assert.ok(horse, "unset inherit horse is visible to another member");
  assert.equal(horse.source, "owner");

  const profile = await call(steve, `/api/community/people/${viewer}`);
  assert.equal(profile.status, 200);
  assert.equal(profile.data.person.inventoryOpen, true);
  assert.equal(profile.data.person.horses, 1);

  const asPublic = await call(viewer, "/api/community/me/settings", {
    method: "PATCH",
    body: { inventoryVisibility: "public" },
  });
  assert.equal(asPublic.status, 200, JSON.stringify(asPublic.data));
  assert.equal(asPublic.data.settings.inventoryVisibility, "members");
});

test("a member with only Virtual Stable horses shows those horses and the matching profile count", async () => {
  const profile = await call(viewer, `/api/community/people/${steve}`);
  assert.equal(profile.status, 200, JSON.stringify(profile.data));
  assert.equal(profile.data.person.horses, 3);
  assert.equal(profile.data.person.inventoryOpen, true);

  const listed = await call(viewer, `/api/community/people/${steve}/horses`);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const names = listed.data.horses.map((horse) => horse.name).sort();
  assert.deepEqual(names, ["Fedra", "Kiss N Rose", "Stars And Strides"]);
  assert.equal(listed.data.horses.length, 3);

  const fedra = listed.data.horses.find((horse) => horse.name === "Fedra");
  assert.equal(fedra.id, jasonFedra);
  assert.equal(fedra.breed, "Quarter Horse");
  assert.equal(fedra.sex, "mare");
  assert.equal(fedra.foaledYear, 2022);
  assert.equal(fedra.sire, "Hes Relentless");
  assert.equal(fedra.dam, "A Snowy Cartel");
  assert.equal(fedra.trainer, "Raul Rosas");
  assert.equal(fedra.virtual, true);

  const stars = listed.data.horses.find((horse) => horse.name === "Stars And Strides");
  assert.equal(stars.breed, "Thoroughbred");
  assert.equal(stars.sex, "gelding");
  assert.equal(stars.foaledYear, 2022);
  assert.equal(stars.sire, "American Pharoah");
  assert.equal(stars.dam, "Holiday Blues");
  assert.equal(stars.trainer, "William I Mott");
  assert.equal(stars.source, "manual");
  assert.equal(stars.virtual, true);

  const payload = JSON.stringify(listed.data);
  assert.doesNotMatch(payload, /private barn note|do not publish|secret watch note|steve@example\.test|jason@example\.test/);
  for (const horse of listed.data.horses) {
    assert.equal(horse.notes, undefined);
    assert.equal(horse.email, undefined);
  }
});

test("Virtual Stable horses that match an owned horse by link or normalized name are shown once", async () => {
  await db.query(
    "insert into virtual_horses(user_id,added_by,source,community_horse_id,name,breed) values ($1,$1,'community',$2,'Fedra','Quarter Horse')",
    [jason, jasonFedra],
  );
  await db.query(
    "insert into virtual_horses(user_id,added_by,source,name,breed) values ($1,$1,'manual','Kiss N Rose','Quarter Horse')",
    [jason],
  );
  await db.query(
    "insert into virtual_horses(user_id,added_by,source,name,breed) values ($1,$1,'manual','  kiss n rose  ','Quarter Horse')",
    [jason],
  );

  const listed = await call(viewer, `/api/community/people/${jason}/horses`);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const names = listed.data.horses.map((horse) => horse.name);
  assert.equal(names.filter((name) => name === "Fedra").length, 1);
  assert.equal(names.filter((name) => /kiss n rose/i.test(name)).length, 1);
  assert.equal(listed.data.horses.length, 2);

  const profile = await call(viewer, `/api/community/people/${jason}`);
  assert.equal(profile.status, 200);
  assert.equal(profile.data.person.horses, 2);
});

test("an explicit private inventory still hides owned and Virtual Stable horses", async () => {
  const saved = await call(steve, "/api/community/me/settings", {
    method: "PATCH",
    body: { inventoryVisibility: "private" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.settings.inventoryVisibility, "private");

  const listed = await call(viewer, `/api/community/people/${steve}/horses`);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.deepEqual(listed.data.horses, []);
  assert.equal(listed.data.restricted, true);

  const profile = await call(viewer, `/api/community/people/${steve}`);
  assert.equal(profile.status, 200);
  assert.equal(profile.data.person.horses, 0);
  assert.equal(profile.data.person.inventoryOpen, false);

  const own = await call(steve, `/api/community/people/${steve}/horses`);
  assert.equal(own.status, 200);
  assert.equal(own.data.horses.length, 3);
});
