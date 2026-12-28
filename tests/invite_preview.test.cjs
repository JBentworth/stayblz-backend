// Member invite preview (GET /api/public/invite-preview). Real SQL (PGlite) through the real API.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const cat = "c3333333-3333-4333-8333-333333333333";
const dan = "d4444444-4444-4444-8444-444444444444";
const nobody = "f6666666-6666-4666-8666-666666666666";
let db, database, server, origin;

async function get(query) {
  const res = await fetch(origin + "/api/public/invite-preview" + query);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, text };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  const people = [
    [ann, "Ann", "Archer", "trainer", "active"],
    [ben, "Ben", "Bishop", "", "suspended"],
    [cat, "", "", "", "active"],
    [dan, "Dan", "Diaz", "owner", "closed"],
  ];
  for (const [id, first, last, role, status] of people) {
    const email = (first || id.slice(0, 4)).toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query(
      "update accounts set email=$2, first_name=$3, last_name=$4, racing_role=$5, status=$6 where id=$1",
      [id, email, first, last, role, status],
    );
  }
  for (const name of ["Daybreak", "Nightfall", "Sunrise", "Moonrise", "Starlight"]) {
    await db.query("insert into owner_horses(owner_id,name) values ($1,$2)", [ann, name]);
  }
  await db.query("insert into owner_horses(owner_id,name,visibility) values ($1,'Hidden Gem','private')", [ann]);
  await db.query("insert into owner_horses(owner_id,name,visibility) values ($1,'Followers Only','followers')", [ann]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await database.close?.();
});

test("valid active account returns the display name, role label, and up to 4 member-visible horses", async () => {
  const { status, data } = await get("?ref=" + ann);
  assert.equal(status, 200);
  assert.equal(data.valid, true);
  assert.equal(data.displayName, "Ann Archer");
  assert.equal(data.roleLabel, "Trainer");
  assert.ok(Array.isArray(data.horses));
  assert.equal(data.horses.length, 4);
  const names = data.horses.map((h) => h.name);
  assert.ok(!names.includes("Hidden Gem"));
  assert.ok(!names.includes("Followers Only"));
  for (const horse of data.horses) assert.deepEqual(Object.keys(horse).sort(), ["id", "name"]);
  assert.deepEqual(Object.keys(data).sort(), ["displayName", "horses", "roleLabel", "valid"]);
});

test("a blank name falls back to a generic member label", async () => {
  const { status, data } = await get("?ref=" + cat);
  assert.equal(status, 200);
  assert.equal(data.valid, true);
  assert.equal(data.displayName, "A Stayblz member");
  assert.equal(data.roleLabel, null);
  assert.deepEqual(data.horses, []);
});

test("missing, malformed, unknown, suspended, and closed refs all answer { valid: false } with HTTP 200", async () => {
  for (const query of ["", "?ref=", "?ref=invalid", "?ref=123", "?ref=" + nobody, "?ref=" + ben, "?ref=" + dan, "?ref=" + ann + "' or 1=1"]) {
    const { status, data } = await get(query);
    assert.equal(status, 200, query);
    assert.deepEqual(data, { valid: false }, query);
  }
});

test("never returns email, phone, or private account fields", async () => {
  for (const id of [ann, cat, ben, dan]) {
    const { text } = await get("?ref=" + id);
    assert.doesNotMatch(text, /@|example\.test|email|phone|status|billing|platform_role|referral/i, text);
  }
});

test("an inventory set to private hides every inherited horse", async () => {
  await db.query(
    "insert into community_profiles(user_id,inventory_visibility) values ($1,'private') on conflict (user_id) do update set inventory_visibility='private'",
    [ann],
  );
  const { data } = await get("?ref=" + ann);
  assert.equal(data.valid, true);
  assert.deepEqual(data.horses, []);
});
