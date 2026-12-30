// New pay-link API against a database that does not have 202701010006 yet.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let db, database, server, origin, stable;
const FACEBOOK = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";

before(async () => {
  database = await installDatabase(supabase, { skip: ["202701010006_short_pay_links.sql", "202701070001_legacy_pay_token.sql"] });
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Preview Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  const setup = await sb("/setup", {
    method: "PUT",
    body: {
      legalName: "Bishop Racing LLC",
      businessType: "company",
      email: "office@bishop.test",
      statementName: "BISHOP RACING",
      invoicePrefix: "BR",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Bishop Racing LLC",
    },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
});

after(async () => {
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
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers, text };
}
const sb = (path, opts = {}) => call("/api/workspace/billing" + path, opts);

async function guest(path, headers = {}) {
  const response = await fetch(origin + path, { headers, redirect: "manual" });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers, text };
}

test("before the migration, Save and send and New pay link keep working 64-character tokens", async () => {
  const client = await sb("/clients", { body: { name: "Pat Client", email: "pat.premigration@example.test" } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "training", description: "Day rate", quantity: 1, unitCents: 12500 }] },
  });
  const send = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(send.status, 200, JSON.stringify(send.data));
  assert.match(send.data.invoice.payToken, /^[0-9a-f]{64}$/);
  const view = await guest(`/api/pay/${send.data.invoice.payToken}`);
  assert.equal(view.status, 200);
  assert.equal(view.data.invoice.from.name, "Bishop Racing LLC");

  const preview = await guest(`/api/pay/${send.data.invoice.payToken}/preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.barnName, "Bishop Racing LLC");
  assert.equal(preview.data.invoiceNumber, send.data.invoice.number);
  assert.equal(preview.data.amountDueCents, 12500);
  assert.equal(preview.data.status, "open");
  assert.equal(preview.data.message, "Thank you for your business.");
  assert.equal(JSON.stringify(preview.data).includes("Pat Client"), false);
  assert.equal(JSON.stringify(preview.data).includes("Day rate"), false);

  const crawler = await guest(`/api/share/pay/${send.data.invoice.payToken}`, { "user-agent": FACEBOOK });
  assert.equal(crawler.status, 200);
  assert.match(crawler.text, /property="og:title" content="Invoice from Bishop Racing LLC"/);
  assert.doesNotMatch(crawler.text, /Pat Client|Day rate|12500/);

  const fresh = await sb(`/invoices/${draft.data.invoice.id}/link`, { body: {} });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
  assert.match(fresh.data.payToken, /^[0-9a-f]{64}$/);
  assert.equal((await guest(`/api/pay/${fresh.data.payToken}`)).status, 200);
  assert.equal((await guest(`/api/pay/${send.data.invoice.payToken}`)).status, 404);
});
