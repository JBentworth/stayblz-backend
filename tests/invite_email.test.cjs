// Barn invite email. Real SQL (PGlite) through the real API. Resend is stubbed; nothing leaves the test.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const mail = require("../dist/lib/transactionalEmail");

const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let database, server, origin, stable;
const sent = [];

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Invite Mail Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
});

after(async () => {
  mail.useTransactionalEmailFetch(null);
  delete process.env.EMAIL_PROVIDER;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.TRANSACTIONAL_EMAIL_LIVE;
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + tokens.get(ben),
      "Content-Type": "application/json",
      "X-Stayblz-Stable": stable,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const textBody = await response.text();
  let data = null;
  try {
    data = JSON.parse(textBody);
  } catch {
    data = textBody;
  }
  return { status: response.status, data };
}
const sb = (path, opts = {}) => call("/api/workspace/billing" + path, opts);

function enableMail() {
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Stayblz <no-reply@stayblz-app.com>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  sent.length = 0;
  mail.useTransactionalEmailFetch(async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return { ok: true, status: 200, json: async () => ({ id: "email_1" }) };
  });
}

test("saving a client never emails; invite with channel email sends through Resend", async () => {
  enableMail();
  const created = await sb("/clients", { body: { name: "Pat Client", email: "pat.invite@example.test" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(sent.length, 0, "saving a client does not email");
  const linked = await sb(`/clients/${created.data.client.id}/invite`, { body: { channel: "link" } });
  assert.equal(linked.status, 201, JSON.stringify(linked.data));
  assert.equal(linked.data.delivered, false);
  assert.equal(sent.length, 0, "a link invite sends nothing");
  const emailed = await sb(`/clients/${created.data.client.id}/invite`, { body: { channel: "email" } });
  assert.equal(emailed.status, 200, JSON.stringify(emailed.data));
  assert.equal(emailed.data.delivered, true);
  assert.match(emailed.data.deliveryNote, /emailed/i);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.to, ["pat.invite@example.test"]);
  assert.match(sent[0].body.html, /Open the invite/);
  assert.match(sent[0].body.text, /https:\/\/stayblz-app\.com\/invite\/client\/[0-9a-f]{64}/);
});

test("an invite email with no client address returns the link and sends nothing", async () => {
  enableMail();
  const created = await sb("/clients", { body: { name: "No Mail Client", email: "" } });
  const emailed = await sb(`/clients/${created.data.client.id}/invite`, { body: { channel: "email" } });
  assert.equal(emailed.status, 201, JSON.stringify(emailed.data));
  assert.equal(emailed.data.delivered, false);
  assert.match(emailed.data.deliveryNote, /no email/i);
  assert.equal(sent.length, 0);
  assert.match(emailed.data.inviteUrl, /^https:\/\/stayblz-app\.com\/invite\/client\/[0-9a-f]{64}$/);
});
