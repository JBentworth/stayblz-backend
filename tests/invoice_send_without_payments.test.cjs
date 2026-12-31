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
let database, server, origin, token, stable;

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  token = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Cash Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "X-Stayblz-Stable": stable,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("a draft can be sent before payment settings are saved", async () => {
  const client = await call("/api/workspace/billing/clients", { body: { name: "Pat Client", email: "pat.client@example.test" } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const draft = await call("/api/workspace/billing/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "board", description: "December board", quantity: 1, unitCents: 2500 }] },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const send = await call(`/api/workspace/billing/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(send.status, 200, JSON.stringify(send.data));
  assert.equal(send.data.invoice.status, "open");
  assert.match(String(send.data.invoice.number), /^INV-\d{4}$/);
  assert.equal(send.data.invoice.allowCard ?? send.data.invoice.allow_card, false);
});
