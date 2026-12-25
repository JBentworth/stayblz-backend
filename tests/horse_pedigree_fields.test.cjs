// Horse cards always carry sire, dam, and damSire when those facts are stored.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";
let database;
let server;
let origin;
let token;
let horseId;

async function call(path, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      Authorization: "Bearer " + token,
      ...(options.stable ? { "X-Stayblz-Stable": options.stable } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
  token = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/community/horses", {
    method: "POST",
    body: { name: "Pedigree Mare", breed: "Quarter Horse", sire: "Dash", dam: "Queen", damSire: "Easy Jet" },
  });
  horseId = created.data.horse.id;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("community search, feed, nominations, and race watch include damSire", async () => {
  const listed = await call(`/api/community/people/${owner}/horses`);
  assert.equal(listed.status, 200);
  const hit = listed.data.horses.find((horse) => horse.id === horseId);
  assert.equal(hit.sire, "Dash");
  assert.equal(hit.dam, "Queen");
  assert.equal(hit.damSire, "Easy Jet");

  const posted = await call("/api/community/posts", {
    method: "POST",
    body: { body: "Pedigree Mare update", horseId, visibility: "members" },
  });
  assert.equal(posted.status, 201);
  const feed = await call("/api/community/feed");
  const post = feed.data.posts.find((row) => row.horse?.id === horseId);
  assert.equal(post.horse.sire, "Dash");
  assert.equal(post.horse.dam, "Queen");
  assert.equal(post.horse.damSire, "Easy Jet");

  const nominations = await call(`/api/nominations/horses/${horseId}`);
  assert.equal(nominations.status, 200);
  assert.equal(nominations.data.horse.sire, "Dash");
  assert.equal(nominations.data.horse.dam, "Queen");
  assert.equal(nominations.data.horse.damSire, "Easy Jet");

  const watch = await call("/api/my-racing/race-watch");
  assert.equal(watch.status, 200);
  const watched = watch.data.horses.find((horse) => horse.name === "Pedigree Mare");
  assert.equal(watched.sire, "Dash");
  assert.equal(watched.dam, "Queen");
  assert.equal(watched.damSire, "Easy Jet");
});

test("inventory and virtual lists expose stored sire, dam, and damSire", async () => {
  const barn = await call("/api/workspaces", { method: "POST", body: { name: "Pedigree Barn" } });
  assert.equal(barn.status, 201);
  const stable = barn.data.stable.id;
  const saved = await call("/api/inventory", {
    method: "POST",
    stable,
    body: { horseName: "Barn Mare", breed: "Quarter Horse" },
  });
  assert.equal(saved.status, 201);
  const trainer = await call(`/api/inventory/${saved.data.item.id}/trainer`, {
    method: "PATCH",
    stable,
    body: { sire: "Dash", dam: "Queen", damSire: "Easy Jet" },
  });
  assert.equal(trainer.status, 200);
  assert.equal(trainer.data.item.sire, "Dash");
  assert.equal(trainer.data.item.dam, "Queen");
  assert.equal(trainer.data.item.damSire, "Easy Jet");

  const listed = await call("/api/inventory", { stable });
  const item = listed.data.items.find((row) => row.id === saved.data.item.id);
  assert.equal(item.sire, "Dash");
  assert.equal(item.damSire, "Easy Jet");

  const added = await call("/api/my-racing/virtual", {
    method: "POST",
    body: { source: "community", communityHorseId: horseId },
  });
  // Own horses cannot be added to Virtual Stayblz; track a second owner's horse instead.
  if (added.status === 400) {
    const other = "b2222222-2222-4222-8222-222222222222";
    await database.db.query("insert into auth.users(id, email) values ($1, $2)", [other, "other@example.test"]);
    const otherToken = auth.createSession({ id: other, username: "other@example.test", displayName: "Other", role: "member", email: "other@example.test" });
    const theirs = await fetch(origin + "/api/community/horses", {
      method: "POST",
      headers: { Authorization: "Bearer " + otherToken, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Tracked Mare", breed: "Quarter Horse", sire: "Dash", dam: "Queen", damSire: "Easy Jet", visibility: "members" }),
    });
    const horse = await theirs.json();
    const tracked = await call("/api/my-racing/virtual", { method: "POST", body: { source: "community", communityHorseId: horse.horse.id } });
    assert.equal(tracked.status, 201);
    assert.equal(tracked.data.horse.damSire, "Easy Jet");
    const list = await call("/api/my-racing/virtual");
    const row = list.data.horses.find((item) => item.communityHorseId === horse.horse.id);
    assert.equal(row.sire, "Dash");
    assert.equal(row.dam, "Queen");
    assert.equal(row.damSire, "Easy Jet");
    auth.destroySession(otherToken);
  }
});
