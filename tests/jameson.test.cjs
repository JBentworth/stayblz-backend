// Jameson: per-chat toggle, capture customer messages, admin review, and confirmed progress posts.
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

const owner = "a1111111-1111-4111-8111-111111111111";
const customer = "b2222222-2222-4222-8222-222222222222";
const admin = "c3333333-3333-4333-8333-333333333333";
const outsider = "d4444444-4444-4444-8444-444444444444";
const people = {
  [owner]: ["Olive", "Owner", "member"],
  [customer]: ["Casey", "Customer", "member"],
  [admin]: ["Ada", "Admin", "admin"],
  [outsider]: ["Omar", "Outsider", "member"],
};
const tokens = new Map();
let db, database, server, origin, groupId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last, role]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role=$5 where id=$1", [
      id,
      email,
      first,
      last,
      role === "admin" ? "admin" : "customer",
    ]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role, email }));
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

async function waitForFeedback(count) {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    const listed = await call(admin, "/api/admin/jameson/feedback");
    if (listed.status === 200 && listed.data.items.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("timed out waiting for Jameson feedback");
}

async function call(user, path, { method, body } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + tokens.get(user),
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

test("group owner can turn Jameson on; the thread then reports the blue-pill flag", async () => {
  const created = await call(owner, "/api/messages", { body: { title: "Company Improvements" } });
  assert.equal(created.status, 201);
  groupId = created.data.conversation.id;
  await db.query("update personal_conversations set member_ids = member_ids || $2::uuid, member_names = member_names || $3::jsonb where id=$1", [
    groupId,
    customer,
    JSON.stringify({ [customer]: "Casey Customer" }),
  ]);
  await db.query("update personal_conversations set member_ids = member_ids || $2::uuid, member_names = member_names || $3::jsonb where id=$1", [
    groupId,
    admin,
    JSON.stringify({ [admin]: "Ada Admin" }),
  ]);

  const before = await call(customer, `/api/messages/${groupId}`);
  assert.equal(before.status, 200);
  assert.equal(before.data.conversation.jamesonEnabled, false);
  assert.equal(before.data.conversation.canToggleJameson, false);

  const denied = await call(customer, `/api/messages/${groupId}/jameson`, { body: { enabled: true } });
  assert.equal(denied.status, 403);

  const on = await call(owner, `/api/messages/${groupId}/jameson`, { body: { enabled: true } });
  assert.equal(on.status, 200);
  assert.equal(on.data.jamesonEnabled, true);
  assert.equal(on.data.conversation.jamesonEnabled, true);
  assert.equal(on.data.conversation.canToggleJameson, true);

  const outsiderToggle = await call(outsider, `/api/messages/${groupId}/jameson`, { body: { enabled: false } });
  assert.equal(outsiderToggle.status, 404);
});

test("customer and staff messages are captured; Jameson posts are not; admin can change status and post as Jameson", async () => {
  const sent = await call(customer, `/api/messages/${groupId}/messages`, {
    body: { body: "Please add a darker barn calendar.", clientId: crypto.randomUUID() },
  });
  assert.equal(sent.status, 201);
  await waitForFeedback(1);

  const staff = await call(admin, `/api/messages/${groupId}/messages`, {
    body: { body: "Thanks, we will look.", clientId: crypto.randomUUID() },
  });
  assert.equal(staff.status, 201);
  await waitForFeedback(2);

  const listed = await call(admin, "/api/admin/jameson/feedback");
  assert.equal(listed.status, 200);
  assert.equal(listed.data.items.length, 2);
  const item = listed.data.items.find((row) => row.body === "Please add a darker barn calendar.");
  assert.ok(item);
  assert.equal(item.authorName, "Casey Customer");
  assert.equal(item.body, "Please add a darker barn calendar.");
  assert.equal(listed.data.items.some((row) => row.authorName === "Jameson"), false);
  assert.equal(item.channelTitle, "Company Improvements");
  assert.equal(item.status, "new");
  assert.match(item.messagePath, new RegExp(`/messages/${groupId}\\?m=`));

  const memberList = await call(customer, "/api/admin/jameson/feedback");
  assert.equal(memberList.status, 403);

  const planned = await call(admin, `/api/admin/jameson/feedback/${item.id}`, {
    method: "PATCH",
    body: { status: "planned" },
  });
  assert.equal(planned.status, 200);
  assert.equal(planned.data.item.status, "planned");

  const noConfirm = await call(admin, `/api/admin/jameson/feedback/${item.id}/post-update`, {
    body: { body: "This is now planned.", confirm: false },
  });
  assert.equal(noConfirm.status, 400);

  const posted = await call(admin, `/api/admin/jameson/feedback/${item.id}/post-update`, {
    body: { body: "This is now planned.", confirm: true },
  });
  assert.equal(posted.status, 200);
  assert.equal(posted.data.message.from, "Jameson");
  assert.equal(posted.data.item.postedUpdateBody, "This is now planned.");

  const thread = await call(customer, `/api/messages/${groupId}`);
  const jameson = thread.data.conversation.messages.find((m) => m.from === "Jameson" && m.body === "This is now planned.");
  assert.ok(jameson);
  assert.equal(jameson.replyTo?.id, item.messageId);
  const acks = thread.data.conversation.messages.filter((m) => m.from === "Jameson" && m.replyTo?.id === item.messageId);
  assert.equal(acks.length, 2);
  assert.equal(acks.some((m) => m.body === "Thanks, Casey! I've logged this for the team and will update you here as it moves."), true);

  const afterPost = await call(admin, "/api/admin/jameson/feedback");
  assert.equal(afterPost.data.items.length, 2);
});

test("admin can create the Product Feedback chat with Jameson on", async () => {
  const created = await call(admin, "/api/admin/jameson/product-feedback-channel", { body: {} });
  assert.equal(created.status, 201);
  assert.equal(created.data.title, "Product Feedback");
  assert.equal(created.data.jamesonEnabled, true);
  assert.equal(created.data.memberLimit, 30);
  const again = await call(admin, "/api/admin/jameson/product-feedback-channel", { body: {} });
  assert.equal(again.status, 201);
  assert.equal(again.data.conversationId, created.data.conversationId);

  const thread = await call(admin, `/api/messages/${created.data.conversationId}`);
  assert.equal(thread.status, 200);
  assert.equal(thread.data.conversation.jamesonEnabled, true);
  assert.equal(thread.data.conversation.title, "Product Feedback");
});

test("auto-ack can be turned off, and staff capture can be turned off", async () => {
  process.env.JAMESON_AUTO_ACK = "off";
  process.env.JAMESON_CAPTURE_STAFF = "off";
  const before = await call(admin, "/api/admin/jameson/feedback");
  const count = before.data.items.length;

  const staff = await call(admin, `/api/messages/${groupId}/messages`, {
    body: { body: "Staff note that should stay out.", clientId: crypto.randomUUID() },
  });
  assert.equal(staff.status, 201);

  const quiet = await call(customer, `/api/messages/${groupId}/messages`, {
    body: { body: "Please keep the ack quiet.", clientId: crypto.randomUUID() },
  });
  assert.equal(quiet.status, 201);
  await waitForFeedback(count + 1);
  await new Promise((resolve) => setTimeout(resolve, 150));

  const listed = await call(admin, "/api/admin/jameson/feedback");
  assert.equal(listed.data.items.length, count + 1);
  assert.equal(listed.data.items.some((row) => row.body === "Staff note that should stay out."), false);
  const item = listed.data.items.find((row) => row.body === "Please keep the ack quiet.");
  assert.ok(item);

  const thread = await call(owner, `/api/messages/${groupId}`);
  const ack = thread.data.conversation.messages.find((m) => m.from === "Jameson" && m.replyTo?.id === item.messageId);
  assert.equal(ack, undefined);

  delete process.env.JAMESON_AUTO_ACK;
  delete process.env.JAMESON_CAPTURE_STAFF;
});
