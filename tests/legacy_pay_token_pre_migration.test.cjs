// Before 202701070001, a stored 64-character token is still the link the barn sees.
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
  database = await installDatabase(supabase, { skip: ["202701070001_legacy_pay_token.sql"] });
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
  return { status: response.status, data };
}
const sb = (path, opts = {}) => call("/api/workspace/billing" + path, opts);

async function guest(path) {
  const response = await fetch(origin + path);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("before the alias migration, a stored long token is still returned and still opens", async () => {
  const client = await sb("/clients", { body: { name: "Pat Client", email: "pat.prealias@example.test" } });
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "training", description: "Day rate", quantity: 1, unitCents: 12500 }] },
  });
  const send = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(send.status, 200, JSON.stringify(send.data));
  assert.match(send.data.invoice.payToken, /^[A-Za-z0-9_-]{22}$/);
  const legacy = "ef".repeat(32);
  await db.query("update billing_invoices set pay_token=$1 where id=$2", [legacy, draft.data.invoice.id]);
  const viewed = await sb(`/invoices/${draft.data.invoice.id}`);
  assert.equal(viewed.status, 200, JSON.stringify(viewed.data));
  assert.equal(viewed.data.invoice.payToken, legacy);
  assert.equal((await guest(`/api/pay/${legacy}`)).status, 200);
  const stored = await db.query("select pay_token from billing_invoices where id=$1", [draft.data.invoice.id]);
  assert.equal(stored.rows[0].pay_token, legacy);
});
