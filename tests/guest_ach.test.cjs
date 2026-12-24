// Guest ACH on a pay link. Off unless FEATURE_GUEST_ACH is exactly on. Real SQL (PGlite), test processor.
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
let database, server, origin, stable, payToken, invoiceId;

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("update billing_settings set bank_settle_minutes = 0, payout_delay_days = 0");
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await staff("/api/workspaces", { body: { name: "ACH Barn" } });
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
  const client = await sb("/clients", { body: { name: "Guest ACH", email: "guest.ach@example.test" } });
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 15000 }], allowBank: true },
  });
  const sent = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: {} });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  payToken = sent.data.invoice.payToken;
  invoiceId = sent.data.invoice.id;
});

after(async () => {
  delete process.env.FEATURE_GUEST_ACH;
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function staff(path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { Authorization: "Bearer " + tokens.get(ben), "Content-Type": "application/json", "X-Stayblz-Stable": stable },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}
const sb = (path, opts = {}) => staff("/api/workspace/billing" + path, opts);

async function guest(path, body) {
  const response = await fetch(origin + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("guest ACH stays hidden until FEATURE_GUEST_ACH is exactly on", async () => {
  const view = await guest(`/api/pay/${payToken}`);
  assert.equal(view.status, 200, JSON.stringify(view.data));
  assert.equal(view.data.guestAch, false);
  const hidden = await guest(`/api/pay/${payToken}/bank`, { key: "guest-ach-key-000001" });
  assert.equal(hidden.status, 404);
  const flags = await guest("/api/features");
  assert.equal(flags.data.guestAch, false);
});

test("a guest can start bank pay, retry the same key, and finish after the bank check", async () => {
  process.env.FEATURE_GUEST_ACH = "on";
  const view = await guest(`/api/pay/${payToken}`);
  assert.equal(view.data.guestAch, true);
  const started = await guest(`/api/pay/${payToken}/bank`, { key: "guest-ach-key-000002" });
  assert.equal(started.status, 202, JSON.stringify(started.data));
  assert.equal(started.data.payment.status, "pending");
  assert.equal(started.data.action.type, "confirm");
  assert.ok(started.data.action.clientSecret);
  const again = await guest(`/api/pay/${payToken}/bank`, { key: "guest-ach-key-000002" });
  assert.equal(again.status, 202, JSON.stringify(again.data));
  assert.equal(again.data.payment.id, started.data.payment.id);
  const other = await guest(`/api/pay/${payToken}/bank`, { key: "guest-ach-key-000003" });
  assert.equal(other.status, 409);
  const checked = await guest(`/api/pay/${payToken}/payments/${started.data.payment.id}/check`, { testAction: "approve" });
  assert.equal(checked.status, 200, JSON.stringify(checked.data));
  assert.equal(checked.data.payment.status, "processing");
  const { runBillingSweep } = require("../dist/lib/billing/schedule");
  await runBillingSweep();
  const paid = await guest(`/api/pay/${payToken}`);
  assert.equal(paid.data.invoice.status, "paid");
  assert.equal(paid.data.invoice.id, invoiceId);
});
