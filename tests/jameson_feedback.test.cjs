// Jameson: per-group on/off, message capture, and admin review.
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

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const staff = "c3333333-3333-4333-8333-333333333333";
const tokens = new Map();
let db, database, server, origin, group, direct;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, first, role, platformRole] of [
    [ann, "Ann", "member", "customer"],
    [ben, "Ben", "member", "customer"],
    [staff, "Staff", "admin", "admin"],
  ]) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role=$5 where id=$1", [
      id,
      email,
      first,
      "Tester",
      platformRole,
    ]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} Tester`, role, email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + tokens.get(user),
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

async function waitFor(fn, tries = 20) {
  for (let i = 0; i < tries; i++) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return fn();
}

test("Jameson stays off until the group creator turns it on, then copies messages for admin review", async () => {
  let r = await call(ann, "/api/messages", { body: { title: "Product Feedback" } });
  assert.equal(r.status, 201);
  group = r.data.conversation.id;
  r = await call(ann, `/api/messages/${group}/members`, { body: { ids: [ben] } });
  assert.equal(r.data.added, 1);

  r = await call(ann, `/api/messages/${group}`);
  assert.equal(r.data.conversation.jameson.enabled, false);
  assert.equal(r.data.conversation.jameson.canToggle, true);
  r = await call(ben, `/api/messages/${group}`);
  assert.equal(r.data.conversation.jameson.canToggle, false);

  r = await call(ben, `/api/messages/${group}/jameson`, { body: { enabled: true } });
  assert.equal(r.status, 403);

  r = await call(ann, `/api/messages/${group}/jameson`, { body: { enabled: true } });
  assert.equal(r.status, 200);
  assert.equal(r.data.jameson.enabled, true);

  r = await call(ben, `/api/messages/${group}`);
  assert.equal(r.data.conversation.jameson.enabled, true);

  r = await call(ben, `/api/messages/${group}/messages`, {
    body: { body: "The invoice list is hard to scan on a phone.", clientId: crypto.randomUUID() },
  });
  assert.equal(r.status, 201);
  const captured = await waitFor(async () => {
    const listed = await call(staff, "/api/admin/jameson/feedback");
    return listed.data?.items?.find((item) => item.body.includes("invoice list"));
  });
  assert.ok(captured);
  assert.equal(captured.conversationTitle, "Product Feedback");
  assert.equal(captured.senderName, "Ben Tester");

  r = await call(ann, "/api/admin/jameson/feedback");
  assert.equal(r.status, 403);

  r = await call(staff, "/api/admin/jameson/channels");
  assert.equal(r.status, 200);
  assert.equal(r.data.channels.some((c) => c.conversationId === group && c.enabled), true);

  r = await call(staff, "/api/admin/jameson/channels", {
    body: { kind: "personal", conversationId: group, enabled: false },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.channel.enabled, false);

  r = await call(ben, `/api/messages/${group}/messages`, {
    body: { body: "This should not be collected.", clientId: crypto.randomUUID() },
  });
  assert.equal(r.status, 201);
  await new Promise((resolve) => setTimeout(resolve, 80));
  r = await call(staff, "/api/admin/jameson/feedback");
  assert.equal(r.data.items.some((item) => item.body.includes("should not be collected")), false);
});

test("Jameson does not turn on in a one-to-one chat", async () => {
  let r = await call(ann, `/api/messages/people/${ben}/chat`, { body: {} });
  direct = r.data.conversation.id;
  r = await call(ann, `/api/messages/${direct}/jameson`, { body: { enabled: true } });
  assert.equal(r.status, 400);
  r = await call(ann, `/api/messages/${direct}`);
  assert.equal(r.data.conversation.jameson.enabled, false);
  assert.equal(r.data.conversation.jameson.canToggle, false);
});
