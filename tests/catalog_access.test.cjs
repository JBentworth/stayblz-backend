// Private catalog notes are refused to anyone who is not the owner.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.FEATURE_CATALOG_ANY_HORSE = "on";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";
const other = "b2222222-2222-4222-8222-222222222222";
const coowner = "c3333333-3333-4333-8333-333333333333";
const horse = "d4444444-4444-4444-8444-444444444444";
let database;
let db;
let server;
let origin;
let ownerToken;
let otherToken;
let coownerToken;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4), ($5, $6)", [owner, "owner@example.test", other, "other@example.test", coowner, "coowner@example.test"]);
  await db.query(
    "insert into owner_horses(id, owner_id, name, visibility, description, sex) values ($1, $2, 'Anonymity', 'members', 'Stable note private', 'mare')",
    [horse, owner],
  );
  await db.query(
    "insert into owner_horse_members(horse_id, account_id, status, accepted_at, invited_by) values ($1, $2, 'accepted', now(), $3)",
    [horse, coowner, owner],
  );
  await db.query("insert into stallion_mares(account_id, name, notes) values ($1, 'Secret Mare', 'barn only')", [owner]);
  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  otherToken = auth.createSession({ id: other, username: "other@example.test", displayName: "Other", role: "member", email: "other@example.test" });
  coownerToken = auth.createSession({ id: coowner, username: "coowner@example.test", displayName: "Co-owner", role: "member", email: "coowner@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(ownerToken);
  auth.destroySession(otherToken);
  auth.destroySession(coownerToken);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function get(path, token) {
  const response = await fetch(origin + path, { headers: token ? { Authorization: "Bearer " + token } : {} });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("a visitor gets the public catalog page and no private note", async () => {
  const body = await get("/api/catalog/built?name=Anonymity&sire=Tapit&dam=Stormy%20Sunday&year=2014");
  assert.equal(body.status, 200);
  assert.equal(body.data.built.title, "Anonymity");
  assert.equal(body.data.privateNote, undefined);
});

test("a non-owner is refused private catalog notes", async () => {
  const body = await get(`/api/catalog/built?name=Anonymity&ownerId=${owner}&private=notes`, otherToken);
  assert.equal(body.status, 403);
});

test("the owner can read the private catalog note", async () => {
  const body = await get(`/api/catalog/built?name=Anonymity&ownerId=${owner}&private=notes`, ownerToken);
  assert.equal(body.status, 200);
  assert.equal(body.data.privateNote, "Stable note");
});

test("a co-owner the owner accepted can read the private note", async () => {
  const body = await get(`/api/catalog/built?name=Anonymity&ownerId=${owner}&horseId=${horse}&private=notes`, coownerToken);
  assert.equal(body.status, 200);
  assert.equal(body.data.privateNote, "Stable note");
});

test("naming the horse does not let a stranger read the private note", async () => {
  const body = await get(`/api/catalog/built?name=Anonymity&ownerId=${owner}&horseId=${horse}&private=notes`, otherToken);
  assert.equal(body.status, 403);
  assert.equal(body.data.privateNote, undefined);
});

test("the public catalog page omits the private note", async () => {
  const body = await get(`/api/catalog/built?name=Anonymity&ownerId=${owner}&horseId=${horse}`);
  assert.equal(body.status, 200);
  assert.equal(JSON.stringify(body.data).includes("Stable note"), false);
  assert.equal(JSON.stringify(body.data).includes("privateNote"), false);
});

test("another member's mare inventory omits the stallion owner's mares", async () => {
  const visitor = await get("/api/stallions/mares");
  assert.equal(visitor.status, 401);
  const stranger = await get("/api/stallions/mares", otherToken);
  assert.equal(stranger.status, 200);
  assert.equal(JSON.stringify(stranger.data).includes("Secret Mare"), false);
  const mine = await get("/api/stallions/mares", ownerToken);
  assert.equal(mine.status, 200);
  assert.equal(mine.data.mares.some((mare) => mare.name === "Secret Mare" && mare.notes === "barn only"), true);
});

test("Add to My Horses is refused until the owner grants the member", async () => {
  const refused = await fetch(origin + "/api/my-racing/virtual", {
    method: "POST",
    headers: { Authorization: "Bearer " + otherToken, "Content-Type": "application/json" },
    body: JSON.stringify({ source: "community", communityHorseId: horse }),
  });
  assert.equal(refused.status, 403);
  const profile = await get(`/api/community/horses/${horse}`, otherToken);
  assert.equal(profile.status, 200);
  assert.equal(profile.data.horse.granted, false);
  await db.query(
    "insert into care_providers(horse_id, provider_type, account_id, access, status, accepted_at, created_by) values ($1, 'trainer', $2, 'view', 'active', now(), $3)",
    [horse, other, owner],
  );
  const granted = await get(`/api/community/horses/${horse}`, otherToken);
  assert.equal(granted.data.horse.granted, true);
  const added = await fetch(origin + "/api/my-racing/virtual", {
    method: "POST",
    headers: { Authorization: "Bearer " + otherToken, "Content-Type": "application/json" },
    body: JSON.stringify({ source: "community", communityHorseId: horse }),
  });
  const addedBody = await added.json();
  assert.equal(added.status, 201, JSON.stringify(addedBody));
  assert.equal(addedBody.horse.name, "Anonymity");
});
