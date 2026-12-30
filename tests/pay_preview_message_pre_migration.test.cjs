// Preview messages before 202701010007: default copy, and writes wait for the column.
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

before(async () => {
  database = await installDatabase(supabase, { skip: ["202701010007_pay_preview_message.sql"] });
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

async function guest(path) {
  const response = await fetch(origin + path);
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers, text };
}

test("before the preview-message migration, setup still saves and previews use the default message", async () => {
  const setup = await sb("/setup");
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  assert.equal(setup.data.payPreviewMessage, "Thank you for your business.");

  const again = await sb("/setup", {
    method: "PUT",
    body: {
      legalName: "Bishop Racing LLC",
      businessType: "company",
      email: "office@bishop.test",
      statementName: "BISHOP RACING",
      invoicePrefix: "BR",
      termsDays: 15,
    },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));

  const refused = await sb("/setup", { method: "PATCH", body: { payPreviewMessage: "Custom thanks" } });
  assert.equal(refused.status, 503, JSON.stringify(refused.data));
  assert.equal(refused.data.code, "schema_pending");

  const client = await sb("/clients", { body: { name: "Pat Client", email: "pat.premigration.msg@example.test" } });
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "training", description: "Day rate", quantity: 1, unitCents: 12500 }] },
  });
  const send = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(send.status, 200, JSON.stringify(send.data));
  const preview = await guest(`/api/pay/${send.data.invoice.payToken}/preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.barnName, "Bishop Racing LLC");
  assert.equal(preview.data.message, "Thank you for your business.");
  assert.equal(preview.data.amountDueCents, 12500);
  assert.equal(JSON.stringify(preview.data).includes("Pat Client"), false);
});
