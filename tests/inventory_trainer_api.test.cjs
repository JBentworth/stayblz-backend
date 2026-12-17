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

const owner = "61111111-1111-4111-8111-111111111111";
const member = "62222222-2222-4222-8222-222222222222";
const outsider = "63333333-3333-4333-8333-333333333333";
const tokens = {};
let database, db, server, origin, stable, horseId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [member, "Milo"], [outsider, "Otto"]]) {
    const email = name.toLowerCase() + "@barn.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { as: owner, json: { name: "Trainer Barn" } });
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  const horse = await call("/api/inventory", { as: owner, stable, json: { breed: "Quarter Horse", horseName: "Ada", ownership: "client", clientName: "Ada Owens" } });
  horseId = horse.data.item.id;
});

after(async () => {
  Object.values(tokens).forEach((token) => auth.destroySession(token));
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

test("a manager saves trainer details; a member can read them; another barn cannot", async () => {
  const saved = await call(`/api/inventory/${horseId}/trainer`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { stall: "B4", status: "In training", phone: "505-555-0100", trainerNotes: "Private note", email: "ada@example.test" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.item.trainer.stall, "B4");
  assert.equal(saved.data.item.trainer.trainerNotes, "Private note");
  assert.equal(saved.data.sent, undefined);
  assert.equal(saved.data.emailed, undefined);

  const seen = await call(`/api/inventory/${horseId}`, { as: member, stable });
  assert.equal(seen.status, 200);
  assert.equal(seen.data.item.trainer.phone, "505-555-0100");
  assert.equal(seen.data.linked, null);

  assert.equal((await call(`/api/inventory/${horseId}/trainer`, { as: member, stable, method: "PATCH", json: { stall: "Z" } })).status, 403);
  assert.equal((await call(`/api/inventory/${horseId}`, { as: outsider, stable })).status, 403);
  assert.equal((await call(`/api/inventory/${horseId}`)).status, 401);

  const edited = await call(`/api/inventory/${horseId}`, {
    as: owner,
    stable,
    method: "PATCH",
    json: { breed: "Quarter Horse", horseName: "Ada Mae", ownership: "client", clientName: "Ada Owens" },
  });
  assert.equal(edited.data.item.horseName, "Ada Mae");
  assert.equal(edited.data.item.trainer.stall, "B4", "editing the horse keeps the trainer details");
  assert.equal((await call(`/api/inventory/${horseId}/trainer`, { as: owner, stable, method: "PATCH", json: { status: "Verified owner" } })).status, 400);
});
