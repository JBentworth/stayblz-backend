// Barn invoice list paging. Default stays 100 newest. limit + before walk older pages. Real SQL (PGlite).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let database, server, origin, stable;

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Page Barn" } });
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
  const client = await sb("/clients", { body: { name: "Page Client" } });
  for (let i = 0; i < 3; i++) {
    const draft = await sb("/invoices", {
      body: { clientId: client.data.client.id, lines: [{ category: "other", description: `Page ${i}`, quantity: 1, unitCents: 1000 + i }] },
    });
    assert.equal(draft.status, 201, JSON.stringify(draft.data));
  }
});

after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { Authorization: "Bearer " + tokens.get(ben), "Content-Type": "application/json", "X-Stayblz-Stable": stable },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}
const sb = (path, opts = {}) => call("/api/workspace/billing" + path, opts);

test("invoice list still returns invoices, and limit plus before pages without dropping the old shape", async () => {
  const all = await sb("/invoices");
  assert.equal(all.status, 200, JSON.stringify(all.data));
  assert.ok(Array.isArray(all.data.invoices));
  assert.equal(all.data.invoices.length, 3);
  assert.equal(all.data.hasMore, false);
  assert.equal(all.data.limit, 100);
  const first = await sb("/invoices?limit=1");
  assert.equal(first.data.invoices.length, 1);
  assert.equal(first.data.hasMore, true);
  assert.ok(first.data.nextBefore);
  const second = await sb(`/invoices?limit=1&before=${encodeURIComponent(first.data.nextBefore)}`);
  assert.equal(second.data.invoices.length, 1);
  assert.notEqual(second.data.invoices[0].id, first.data.invoices[0].id);
  const third = await sb(`/invoices?limit=1&before=${encodeURIComponent(second.data.nextBefore)}`);
  assert.equal(third.data.invoices.length, 1);
  assert.equal(third.data.hasMore, false);
});
