// Jameson feedback webhook: posts once when a row is created, retries once, and never fails the chat send.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.AUTH_SITE_URL = "https://stayblz-app.com";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";
const customer = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let db, database, server, origin, groupId;
let hook, hookUrl, received, failuresLeft;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, first, last] of [
    [owner, "Olive", "Owner"],
    [customer, "Casey", "Customer"],
  ]) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='customer' where id=$1", [
      id,
      email,
      first,
      last,
    ]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: "member", email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;

  received = [];
  failuresLeft = 0;
  hook = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        method: req.method,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        res.writeHead(500);
        res.end("no");
        return;
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((resolve) => hook.listen(0, "127.0.0.1", resolve));
  hookUrl = "http://127.0.0.1:" + hook.address().port + "/jameson";
});

after(async () => {
  delete process.env.JAMESON_WEBHOOK_URL;
  delete process.env.JAMESON_WEBHOOK_SECRET;
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => hook.close(resolve));
  await database.close();
});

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

async function waitFor(predicate, ms = 2000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("timed out waiting for the webhook");
}

test("a new feedback row posts the webhook with the first name only", async () => {
  const created = await call(owner, "/api/messages", { body: { title: "Company Improvements" } });
  assert.equal(created.status, 201);
  groupId = created.data.conversation.id;
  await db.query(
    "update personal_conversations set member_ids = member_ids || $2::uuid, member_names = member_names || $3::jsonb where id=$1",
    [groupId, customer, JSON.stringify({ [customer]: "Casey Customer" })],
  );
  const on = await call(owner, `/api/messages/${groupId}/jameson`, { body: { enabled: true } });
  assert.equal(on.status, 200);

  process.env.JAMESON_WEBHOOK_URL = hookUrl;
  process.env.JAMESON_WEBHOOK_SECRET = "test-webhook-secret";
  const sent = await call(customer, `/api/messages/${groupId}/messages`, {
    body: { body: "Please add a darker barn calendar.", clientId: crypto.randomUUID() },
  });
  assert.equal(sent.status, 201);
  await waitFor(() => received.length === 1);

  const callout = received[0];
  assert.equal(callout.method, "POST");
  assert.equal(callout.authorization, "Bearer test-webhook-secret");
  assert.match(callout.contentType, /application\/json/);
  assert.equal(callout.body.event, "jameson.feedback.created");
  assert.equal(callout.body.chat_id, groupId);
  assert.equal(callout.body.chat_name, "Company Improvements");
  assert.equal(callout.body.customer_first_name, "Casey");
  assert.equal(callout.body.message, "Please add a darker barn calendar.");
  assert.match(callout.body.feedback_id, /^[0-9a-f-]{36}$/);
  assert.match(callout.body.message_url, new RegExp(`^https://stayblz-app.com/messages/${groupId}\\?m=`));
  assert.equal(JSON.stringify(callout.body).includes("Customer"), false);
  assert.equal(JSON.stringify(callout.body).includes("@"), false);
});

test("a failed webhook is retried once and does not fail the chat send", async () => {
  received.length = 0;
  failuresLeft = 1;
  const sent = await call(customer, `/api/messages/${groupId}/messages`, {
    body: { body: "The calendar still looks washed out.", clientId: crypto.randomUUID() },
  });
  assert.equal(sent.status, 201);
  await waitFor(() => received.length === 2);
  assert.equal(received[1].body.message, "The calendar still looks washed out.");
});

test("unset webhook settings send nothing and the message still saves", async () => {
  received.length = 0;
  delete process.env.JAMESON_WEBHOOK_URL;
  delete process.env.JAMESON_WEBHOOK_SECRET;
  const sent = await call(customer, `/api/messages/${groupId}/messages`, {
    body: { body: "Please keep the calendar readable.", clientId: crypto.randomUUID() },
  });
  assert.equal(sent.status, 201);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(received.length, 0);
  const rows = await db.query("select count(*)::int as n from jameson_feedback where conversation_id=$1", [groupId]);
  assert.equal(rows.rows[0].n, 3);
});
