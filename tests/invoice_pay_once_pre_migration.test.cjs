// Payments keep working before the pay-once migration. Already-paid answers still use a clear code.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");
const { withFeeAcceptance } = require("./support/feeAccept.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
const { app } = require("../dist/app");
delete process.env.YOUTUBE_API_KEY;
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let db, database, server, origin, stable;

before(async () => {
  database = await installDatabase(supabase, { skip: ["202701070001_invoice_pay_once.sql"] });
  db = database.db;
  await db.exec(fs.readFileSync("migrations/202701070001_invoice_pay_once.down.sql", "utf8"));
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Pre Pay Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  const setup = await sb("/setup", {
    method: "PUT",
    body: {
      legalName: "Pre Pay LLC",
      businessType: "company",
      email: "office@prepay.test",
      statementName: "PRE PAY",
      invoicePrefix: "PP",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Pre Pay LLC",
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
  return { status: response.status, data: await response.json() };
}
const sb = (path, opts = {}) => call("/api/workspace/billing" + path, opts);
const key = () => randomUUID().replace(/-/g, "");

test("before the pay-once migration, a card payment still works and a second pay is refused", async () => {
  const client = await sb("/clients", { body: { name: "Pre Pay Client", email: "pre.pay.client@example.test" } });
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 8000 }] },
  });
  const sent = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const quoted = await withFeeAcceptance(
    async (path, options) => {
      const response = await fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) });
      return { status: response.status, data: await response.json() };
    },
    `/api/pay/${sent.data.invoice.payToken}/quote`,
    { type: "card", token: "tok_visa", key: key() },
  );
  const paid = await fetch(origin + `/api/pay/${sent.data.invoice.payToken}/pay`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(quoted),
  });
  const paidBody = await paid.json();
  assert.equal(paid.status, 200, JSON.stringify(paidBody));
  const again = await fetch(origin + `/api/pay/${sent.data.invoice.payToken}/pay`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "card", token: "tok_visa", key: key() }),
  });
  const againBody = await again.json();
  assert.equal(again.status, 409, JSON.stringify(againBody));
  assert.equal(againBody.code, "invoice_already_paid");
});
