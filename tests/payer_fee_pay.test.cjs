// Pay-link quotes and charges while FEATURE_PAYER_FEES is on. Flag-off billing tests stay in billing.test.cjs.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
process.env.FEATURE_PAYER_FEES = "on";
process.env.FEATURE_BANK_LINK = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, stable, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
  await db.query("update accounts set email=$2, first_name='Olive', last_name='Owner' where id=$1", [owner, "owner@example.test"]);
  token = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Olive Owner", role: "member", email: "owner@example.test" });
  stable = (await db.query("insert into member_stables(name, owner_id) values ('Fee Barn', $1) returning id", [owner])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Olive Owner','owner')", [stable, owner]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const setup = await call("/api/workspace/billing/setup", {
    method: "PUT",
    body: {
      legalName: "Fee Barn LLC",
      businessType: "company",
      email: "office@fee.test",
      statementName: "FEE BARN",
      invoicePrefix: "FB",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Fee Barn LLC",
    },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
});

after(async () => {
  auth.destroySession(token);
  delete process.env.FEATURE_PAYER_FEES;
  delete process.env.FEATURE_BANK_LINK;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-stayblz-stable": stable },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

let clientId = null;
async function sentInvoice(cents) {
  if (!clientId) {
    const client = await call("/api/workspace/billing/clients", { method: "POST", body: { name: "Pat Payer", email: "payer@example.test" } });
    assert.equal(client.status, 201, JSON.stringify(client.data));
    clientId = client.data.client.id;
  }
  const draft = await call("/api/workspace/billing/invoices", {
    method: "POST",
    body: { clientId, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: cents }] },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const sent = await call(`/api/workspace/billing/invoices/${draft.data.invoice.id}/send`, { method: "POST", body: {} });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  return sent.data.invoice;
}

test("pay link quotes recommend bank and label the service fee", async () => {
  const flags = await fetch(origin + "/api/features");
  assert.equal((await flags.json()).payerFees, true);
  const invoice = await sentInvoice(200000);
  const view = await fetch(origin + `/api/pay/${invoice.payToken}`);
  const body = await view.json();
  assert.equal(body.payerFees, true);
  assert.equal(body.methods.bank.recommended, true);
  assert.equal(body.methods.bank.label, "Service fee");
  assert.equal(body.methods.bank.totalCents, 202000);
  assert.equal(body.methods.credit.totalCents, 206000);
  assert.equal(body.methods.debit.totalCents, 202000);

  const credit = await fetch(origin + `/api/pay/${invoice.payToken}/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "card", token: "tok_visa" }),
  });
  const creditQuote = await credit.json();
  assert.equal(creditQuote.totalCents, 206000);
  assert.equal(creditQuote.lines[0].label, "Service fee");
  assert.equal(creditQuote.lines[1].label, "Credit card surcharge");

  const debit = await fetch(origin + `/api/pay/${invoice.payToken}/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "card", token: "tok_visa_debit" }),
  });
  assert.equal((await debit.json()).totalCents, 202000);
});

test("a credit quote accepted for a debit card charges the lower debit total", async () => {
  const invoice = await sentInvoice(200000);
  const paid = await fetch(origin + `/api/pay/${invoice.payToken}/pay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "card",
      token: "tok_visa_debit",
      key: "payer-fee-debit-01",
      acceptedTotalCents: 206000,
      acceptedSurchargeCents: 6000,
      feeTermsVersion: "card-surcharge",
    }),
  });
  const body = await paid.json();
  assert.equal(paid.status, 200, JSON.stringify(body));
  assert.equal(body.payment.amount, 202000);
  const row = (await db.query("select service_fee_cents, card_surcharge_cents, surcharge_cents from billing_payments where invoice_id=$1", [invoice.id])).rows[0];
  assert.equal(Number(row.service_fee_cents), 2000);
  assert.equal(Number(row.card_surcharge_cents), 0);
  assert.equal(Number(row.surcharge_cents), 2000);
});

test("the server refuses a total above the recomputed fee", async () => {
  const invoice = await sentInvoice(200000);
  const paid = await fetch(origin + `/api/pay/${invoice.payToken}/pay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "card",
      token: "tok_visa",
      key: "payer-fee-credit-01",
      acceptedTotalCents: 200000,
      acceptedSurchargeCents: 0,
      feeTermsVersion: "card-surcharge",
    }),
  });
  assert.equal(paid.status, 400);
  assert.equal((await paid.json()).code, "fee_acceptance_required");
});
