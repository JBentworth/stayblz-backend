// Invoice pay-once: concurrent pay, already paid, ACH in flight, abandoned 3DS, partial payments.
// Real SQL (PGlite). Test processor only. Nothing real is charged.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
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
const { runBillingSweep } = require("../dist/lib/billing/schedule");
const provider = require("../dist/lib/billing/provider");

const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let db, database, server, origin, stable;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Pay Once Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  const setup = await sb("/setup", {
    method: "PUT",
    body: {
      legalName: "Pay Once LLC",
      businessType: "company",
      email: "office@payonce.test",
      statementName: "PAY ONCE",
      invoicePrefix: "PO",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Pay Once LLC",
    },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  await db.query("update billing_settings set bank_settle_minutes = 0, payout_delay_days = 0");
});

after(async () => {
  provider.setPaymentProviderForTests(null);
  delete process.env.FEATURE_GUEST_ACH;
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
const key = () => randomUUID().replace(/-/g, "");

async function openInvoice(cents = 18000, name = "Pay Client") {
  const client = await sb("/clients", { body: { name, email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.test` } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: cents }] },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const sent = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  return sent.data.invoice;
}

async function payLink(token, body) {
  const quoted = await withFeeAcceptance(
    async (path, options) => {
      const response = await fetch(origin + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options.body),
      });
      return { status: response.status, data: await response.json() };
    },
    `/api/pay/${token}/quote`,
    { key: key(), ...body },
  );
  const response = await fetch(origin + `/api/pay/${token}/pay`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(quoted),
  });
  return { status: response.status, data: await response.json() };
}

async function paidCents(invoiceId) {
  return (await db.query("select amount_paid_cents::int as paid, total_cents::int as total, status from billing_invoices where id=$1", [invoiceId])).rows[0];
}

test("two people paying at the same moment: one succeeds, the other is told someone is paying", async () => {
  const inv = await openInvoice(16000, "Race Client");
  const real = provider.paymentProvider();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  provider.setPaymentProviderForTests({
    ...real,
    async charge(input) {
      await gate;
      return real.charge(input);
    },
  });
  const first = payLink(inv.payToken, { type: "card", token: "tok_visa" });
  const started = Date.now();
  while (Date.now() - started < 2000) {
    const pending = (await db.query("select count(*)::int as n from billing_payments where invoice_id=$1 and status='pending'", [inv.id])).rows[0].n;
    if (pending) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const second = await payLink(inv.payToken, { type: "card", token: "tok_mastercard" });
  assert.equal(second.status, 409, JSON.stringify(second.data));
  assert.equal(second.data.code, "payment_in_progress");
  assert.match(second.data.error, /paying this invoice right now/i);
  release();
  const paid = await first;
  provider.setPaymentProviderForTests(null);
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  const row = await paidCents(inv.id);
  assert.equal(row.status, "paid");
  assert.equal(row.paid, row.total);
  assert.equal((await db.query("select count(*)::int as n from billing_payments where invoice_id=$1 and status='succeeded'", [inv.id])).rows[0].n, 1);
});

test("a second person paying after the first is told the invoice is already paid", async () => {
  const inv = await openInvoice(12000, "Second Client");
  const first = await payLink(inv.payToken, { type: "card", token: "tok_visa" });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const second = await payLink(inv.payToken, { type: "card", token: "tok_mastercard" });
  assert.equal(second.status, 409, JSON.stringify(second.data));
  assert.equal(second.data.code, "invoice_already_paid");
  assert.match(second.data.error, /already paid/i);
  const staff = await sb(`/invoices/${inv.id}/payments`, { body: { channel: "offline", offlineKind: "cash", amountCents: 12000, key: key() } });
  assert.equal(staff.status, 409);
  assert.equal(staff.data.code, "invoice_already_paid");
  const row = await paidCents(inv.id);
  assert.equal(row.paid, row.total);
});

test("a second attempt while ACH is processing is refused, and the invoice stays unpaid until it clears", async () => {
  const inv = await openInvoice(14000, "Ach Client");
  const started = await payLink(inv.payToken, { type: "bank", token: "btok_ok" });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(started.data.payment.status, "processing");
  const again = await payLink(inv.payToken, { type: "card", token: "tok_visa" });
  assert.equal(again.status, 409, JSON.stringify(again.data));
  assert.equal(again.data.code, "payment_in_progress");
  const staff = await sb(`/invoices/${inv.id}/payments`, { body: { channel: "keyed", token: "tok_visa", key: key() } });
  assert.equal(staff.status, 409, JSON.stringify(staff.data));
  assert.equal(staff.data.code, "payment_in_progress");
  const recorded = await sb(`/invoices/${inv.id}/payments`, { body: { channel: "offline", offlineKind: "cash", amountCents: 14000, key: key() } });
  assert.equal(recorded.status, 409, JSON.stringify(recorded.data));
  assert.equal(recorded.data.code, "payment_in_progress");
  const open = await paidCents(inv.id);
  assert.equal(open.status, "open");
  assert.equal(open.paid, 0);
  await runBillingSweep();
  const cleared = await paidCents(inv.id);
  assert.equal(cleared.status, "paid");
  assert.equal(cleared.paid, cleared.total);
});

test("an abandoned 3-D Secure attempt does not lock the invoice forever", async () => {
  const inv = await openInvoice(11000, "Check Client");
  const started = await payLink(inv.payToken, { type: "card", token: "tok_3ds" });
  assert.equal(started.status, 202, JSON.stringify(started.data));
  const blocked = await payLink(inv.payToken, { type: "card", token: "tok_visa" });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, "payment_in_progress");
  await db.query("update billing_payments set created_at = now() - interval '31 minutes', settles_at = now() - interval '1 minute' where id=$1", [started.data.payment.id]);
  const report = await runBillingSweep();
  assert.ok(report.reconciled >= 1);
  const paid = await payLink(inv.payToken, { type: "card", token: "tok_visa" });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  const row = await paidCents(inv.id);
  assert.equal(row.status, "paid");
  assert.equal(row.paid, row.total);
});

test("partial recorded payments stay, and the total collected cannot exceed the balance", async () => {
  const inv = await openInvoice(10000, "Partial Client");
  const part = await sb(`/invoices/${inv.id}/payments`, { body: { channel: "offline", offlineKind: "cash", amountCents: 4000, key: key() } });
  assert.equal(part.status, 200, JSON.stringify(part.data));
  assert.equal(part.data.invoice.status, "open");
  assert.equal(part.data.invoice.due, 6000);
  const over = await sb(`/invoices/${inv.id}/payments`, { body: { channel: "offline", offlineKind: "check", amountCents: 6001, key: key() } });
  assert.equal(over.status, 400);
  const rest = await sb(`/invoices/${inv.id}/payments`, { body: { channel: "offline", offlineKind: "check", amountCents: 6000, key: key() } });
  assert.equal(rest.status, 200, JSON.stringify(rest.data));
  const row = await paidCents(inv.id);
  assert.equal(row.status, "paid");
  assert.equal(row.paid, 10000);
});

test("a late processor success cannot push collected money over the balance, and no automatic refund is sent", async () => {
  const inv = await openInvoice(9000, "Late Client");
  const first = await payLink(inv.payToken, { type: "card", token: "tok_visa" });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const lateId = randomUUID();
  await db.query(
    `insert into billing_payments (id, invoice_id, stable_id, channel, method, amount_cents, fee_cents, surcharge_cents, platform_fee_cents, cost_cents, status, provider, test, auto, idempotency_key)
     values ($1, $2, $3, 'card', '{"type":"card"}', 9000, 0, 0, 0, 0, 'failed', 'test', true, false, $4)`,
    [lateId, inv.id, stable, "late-" + key()],
  );
  const finished = await db.query("select public.billing_pay_finish($1, 'succeeded', 'late_ref', null, null, null) as result", [lateId]);
  const result = finished.rows[0].result;
  assert.equal(result.overpay, true);
  const row = await paidCents(inv.id);
  assert.equal(row.paid, row.total);
  assert.equal(row.status, "paid");
  assert.equal((await db.query("select count(*)::int as n from billing_refunds where invoice_id=$1", [inv.id])).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int as n from billing_events where invoice_id=$1 and event='payment.overpay'", [inv.id])).rows[0].n, 1);
});
