// Dam's sire on a member horse. Older clients that leave the field out do not clear it.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";
let database;
let server;
let origin;
let token;

async function call(path, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      Authorization: "Bearer " + token,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
  token = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("a horse can store its dam's sire, and a save that omits it leaves the name", async () => {
  const created = await call("/api/community/horses", {
    method: "POST",
    body: { name: "Royal Mare", breed: "Quarter Horse", sire: "Dash", dam: "Queen", damSire: "Easy Jet" },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.horse.damSire, "Easy Jet");
  assert.equal(created.data.horse.sire, "Dash");
  assert.equal(created.data.horse.dam, "Queen");
  const id = created.data.horse.id;

  const listed = await call(`/api/community/people/${owner}/horses`);
  assert.equal(listed.status, 200);
  assert.equal(listed.data.horses.find((horse) => horse.id === id).damSire, "Easy Jet");

  const kept = await call(`/api/community/horses/${id}`, {
    method: "PATCH",
    body: { name: "Royal Mare", breed: "Quarter Horse", sire: "Dash", dam: "Queen" },
  });
  assert.equal(kept.status, 200);
  assert.equal(kept.data.horse.damSire, "Easy Jet");

  const cleared = await call(`/api/community/horses/${id}`, {
    method: "PATCH",
    body: { name: "Royal Mare", breed: "Quarter Horse", damSire: "" },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.horse.damSire, null);

  const tooLong = await call("/api/community/horses", {
    method: "POST",
    body: { name: "Long Name", breed: "Quarter Horse", damSire: "x".repeat(81) },
  });
  assert.equal(tooLong.status, 400);
});

test("a horse created without a dam's sire returns null", async () => {
  const created = await call("/api/community/horses", {
    method: "POST",
    body: { name: "Plain Colt", breed: "Thoroughbred", sire: "Tapit", dam: "Feathered" },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.horse.damSire, null);
  const read = await call(`/api/community/horses/${created.data.horse.id}`);
  assert.equal(read.data.horse.damSire, null);
  assert.equal(read.data.horse.sire, "Tapit");
});
