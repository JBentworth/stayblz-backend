// Barn Office payouts: Available never exceeds the processor, pending keeps Stripe's date, payouts are
// checked before they start, and each payment/payout carries a reconciling fee breakdown.
const { test, before, after, afterEach } = require("node:test");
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
const { billingAlertsSettled } = require("../dist/lib/billing/alerts");
const provider = require("../dist/lib/billing/provider");
const { testProvider } = require("../dist/lib/billing/testProcessor");
const { clearPayoutBalanceCache } = require("../dist/lib/billing/payoutBalance");
const { quoteBarnPayment } = require("../dist/lib/billing/platformFee");

const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let db, database, server, origin, stable;
let stripeBalance = { availableCents: 0, pendingCents: 0, availableOn: null, pending: [], firstPayoutWaiting: true };
let stripeDown = false;
let stripeDenied = false;
let payoutsStarted = 0;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Supreme Q Racing" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("update billing_settings set bank_settle_minutes = 0, payout_delay_days = 0");
  const setup = await sb("/setup", {
    method: "PUT",
    body: { legalName: "Supreme Q Racing LLC", businessType: "company", email: "office@sqr.test", statementName: "SUPREME Q", invoicePrefix: "SQR", termsDays: 15, acceptTerms: true, payoutToken: "btok_ok", payoutHolder: "Supreme Q Racing LLC" },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
});
afterEach(() => {
  provider.setPaymentProviderForTests(null);
  clearPayoutBalanceCache();
  stripeDown = false;
  stripeDenied = false;
  payoutsStarted = 0;
});
after(async () => {
  provider.setPaymentProviderForTests(null);
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { Authorization: "Bearer " + tokens.get(ben), "Content-Type": "application/json", ...(stable ? { "X-Stayblz-Stable": stable } : {}) },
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
const key = () => randomUUID().replace(/-/g, "");
const sb = (path, opts = {}) => call("/api/workspace/billing" + path, opts);

function fakeProcessor() {
  provider.setPaymentProviderForTests({
    ...testProvider,
    async readBalance() {
      if (stripeDenied) {
        const error = new Error("permission refused");
        error.statusCode = 403;
        error.type = "StripePermissionError";
        throw error;
      }
      if (stripeDown) throw new Error("stripe down");
      return stripeBalance;
    },
    async payout(input) {
      payoutsStarted += 1;
      return testProvider.payout(input);
    },
  });
}

async function paidInvoice(amountCents = 1000) {
  const client = await sb("/clients", { body: { name: "Payout Client " + key().slice(0, 6) } });
  const draft = await sb("/invoices", { body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: amountCents }] } });
  const sent = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: {} });
  const quoted = await withFeeAcceptance((path, options) => call(path, options), `/api/pay/${sent.data.invoice.payToken}/quote`, { type: "card", token: "tok_visa", key: key() });
  const paid = await call(`/api/pay/${sent.data.invoice.payToken}/pay`, { body: quoted });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  await billingAlertsSettled();
  return { invoice: sent.data.invoice, payment: paid.data.payment };
}

test("Available follows Stripe, not the ledger, and a pending Saturday payment is not offered for payout", async () => {
  const quote = quoteBarnPayment({ invoiceCents: 1000, channel: "card", funding: "credit", passCardFees: true });
  fakeProcessor();
  stripeBalance = {
    availableCents: 0,
    pendingCents: quote.totalCents - quote.applicationFeeCents,
    availableOn: "2027-01-02",
    pending: [{ amountCents: quote.totalCents, netCents: quote.totalCents - quote.applicationFeeCents, availableOn: "2027-01-02" }],
    firstPayoutWaiting: true,
  };
  const paid = await paidInvoice(1000);
  assert.equal(paid.payment.amount, quote.totalCents);
  const page = await sb("/payouts");
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.balance.available, 0);
  assert.equal(page.data.balance.pending, paid.payment.net);
  assert.equal(page.data.balance.availableOn, "2027-01-02");
  assert.equal(page.data.balance.firstPayoutWaiting, true);
  assert.equal(page.data.balance.processorBalanceKnown, true);
  assert.equal(page.data.balance.gross, paid.payment.amount, "existing gross stays");
  assert.equal(page.data.balance.fees, paid.payment.fee, "existing fees stays");
  const breakdown = page.data.balance.breakdown;
  assert.equal(breakdown.invoiceAmount, 1000);
  assert.equal(breakdown.cardFeePaid, quote.cardFeeCents);
  assert.equal(breakdown.stayblzFee, quote.platformFeeCents);
  assert.equal(breakdown.processingFee, quote.stripeFeeCents);
  assert.equal(breakdown.barnKeeps, quote.totalCents - quote.applicationFeeCents);
  assert.equal(breakdown.splitKnown, true);
  assert.equal(breakdown.invoiceAmount + breakdown.cardFeePaid, paid.payment.amount);
  assert.equal(breakdown.processingFee + breakdown.stayblzFee, paid.payment.fee);
  const row = page.data.payments.find((p) => p.id === paid.payment.id);
  assert.equal(row.payoutStatus, "pending");
  assert.equal(row.availableOn, "2027-01-02");
  assert.equal(typeof row.createdAt, "string");
  assert.equal(page.data.balance.processorBalanceFallback, false);
  const invoice = await sb(`/invoices/${paid.invoice.id}`);
  assert.equal(invoice.data.invoice.total, 1000, "the invoice stays paid at the invoice amount");
  assert.equal(invoice.data.invoice.payments[0].breakdown.cardFeePaid, quote.cardFeeCents);
  const nested = invoice.data.invoice.payments[0];
  for (const field of ["id", "invoiceId", "amount", "fee", "net", "refunded", "cardFee", "platformFee", "invoiceAmount", "receipt", "status", "method", "channel", "createdAt"]) {
    assert.notEqual(nested[field], undefined, `invoice payment keeps ${field}`);
  }
  assert.equal(nested.amount, paid.payment.amount);
  assert.equal(nested.fee, paid.payment.fee);
  assert.equal(nested.invoiceAmount, 1000);
  const listed = (await sb("/payments")).data.payments.find((p) => p.id === paid.payment.id);
  for (const field of ["id", "invoiceNumber", "client", "amount", "fee", "net", "feeCents", "netCents", "cardFee", "platformFee", "invoiceAmount", "receipt", "status"]) {
    assert.notEqual(listed[field], undefined, `payments list keeps ${field}`);
  }
  assert.equal(listed.amount, paid.payment.amount);
  assert.equal(listed.feeCents, paid.payment.fee);
  const before = await db.query("select count(*)::int n from billing_payouts where stable_id=$1", [stable]);
  const refused = await sb("/payouts", { body: { key: key() } });
  assert.equal(refused.status, 409, JSON.stringify(refused.data));
  assert.equal(refused.data.code, "insufficient_balance");
  assert.match(refused.data.error, /2027-01-02/);
  assert.match(refused.data.error, /7 days/);
  assert.equal(payoutsStarted, 0, "Stripe is not asked to pay out");
  const after = await db.query("select count(*)::int n from billing_payouts where stable_id=$1", [stable]);
  assert.equal(after.rows[0].n, before.rows[0].n, "no failed payout is recorded");
  const overview = await sb("/overview");
  assert.equal(overview.data.balance.available, 0);
  assert.equal(overview.data.balance.gross, paid.payment.amount);
  assert.equal(overview.data.balance.fees, paid.payment.fee);
  assert.equal(overview.data.balance.refunds, 0);
  assert.equal(overview.data.balance.paidOut, 0);
  assert.equal(typeof overview.data.balance.test, "boolean");
  const alert = (await db.query("select body from chat_alerts where user_id=$1 and chat_title='Invoice paid' order by created_at desc limit 1", [ben])).rows[0];
  assert.match(alert.body, /2027-01-02/);
  assert.match(alert.body, /7 days/);
});

test("when Stripe cannot be read, Available is 0 and a payout is not started", async () => {
  fakeProcessor();
  stripeDown = true;
  const page = await sb("/payouts");
  assert.equal(page.data.balance.available, 0);
  assert.equal(page.data.balance.processorBalanceKnown, false);
  assert.equal(page.data.balance.processorBalanceFallback, false);
  assert.equal(page.data.balance.availableOn, null);
  const refused = await sb("/payouts", { body: { key: key() } });
  assert.equal(refused.status, 503);
  assert.equal(refused.data.code, "payout_balance_unavailable");
  assert.equal(payoutsStarted, 0);
});

test("a payout covers the oldest remaining payment, and a replay does not pay twice", async () => {
  const paid = await paidInvoice(2000);
  fakeProcessor();
  const before = await sb("/payouts");
  stripeBalance = {
    availableCents: before.data.balance.pending + before.data.balance.available,
    pendingCents: 0,
    availableOn: null,
    pending: [],
    firstPayoutWaiting: true,
  };
  clearPayoutBalanceCache();
  const page = await sb("/payouts");
  assert.ok(page.data.balance.available >= paid.payment.net);
  const k = key();
  const out = await sb("/payouts", { body: { key: k } });
  assert.equal(out.status, 200, JSON.stringify(out.data));
  assert.equal(out.data.payout.status, "paid");
  const again = await sb("/payouts", { body: { key: k } });
  assert.equal(again.data.payout.status, "paid");
  const replayNull = await sb("/payouts", { body: { amountCents: null, key: k } });
  assert.equal(replayNull.status, 200, JSON.stringify(replayNull.data));
  assert.equal(replayNull.data.payout.id, out.data.payout.id);
  assert.equal(replayNull.data.payout.status, "paid");
  assert.equal((await db.query("select count(*)::int n from billing_payouts where idempotency_key=$1", [k])).rows[0].n, 1);
  const detail = await sb(`/payouts/${out.data.payout.id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.payout.coveredKnown, true);
  assert.ok(detail.data.payout.payments.some((row) => row.paymentId === paid.payment.id));
  assert.equal(detail.data.payout.netDeposit, out.data.payout.amount_cents ?? out.data.payout.amount);
  const payment = await sb(`/payments/${paid.payment.id}`);
  assert.equal(payment.data.payment.payoutStatus, "paid_out");
});

test("an older payment without a stored fee split uses one combined fee line", async () => {
  const paid = await paidInvoice(1500);
  await db.query("update billing_payments set platform_fee_cents = 0, surcharge_cents = 0 where id=$1", [paid.payment.id]);
  fakeProcessor();
  stripeBalance = { availableCents: 0, pendingCents: 0, availableOn: null, pending: [], firstPayoutWaiting: false };
  const payment = await sb(`/payments/${paid.payment.id}`);
  assert.equal(payment.data.payment.breakdown.splitKnown, false);
  assert.equal(payment.data.payment.breakdown.combinedFee, paid.payment.fee);
  assert.equal(payment.data.payment.breakdown.processingFee, null);
  assert.equal(payment.data.payment.breakdown.stayblzFee, null);
  assert.equal(payment.data.payment.breakdown.barnKeeps, paid.payment.amount - paid.payment.fee);
});

test("firstPayoutWaiting is not set when the first live payment is older than the usual wait", async () => {
  const paid = await paidInvoice(1100);
  await db.query("update billing_payments set created_at = now() - interval '20 days' where id=$1", [paid.payment.id]);
  fakeProcessor();
  stripeBalance = {
    availableCents: paid.payment.net,
    pendingCents: 0,
    availableOn: null,
    pending: [],
    firstPayoutWaiting: true,
  };
  clearPayoutBalanceCache();
  const page = await sb("/payouts");
  assert.equal(page.data.balance.firstPayoutWaiting, false);
});

test("a permission refusal falls back to the ledger and does not lock payouts", async () => {
  const paid = await paidInvoice(1000);
  fakeProcessor();
  stripeDenied = true;
  clearPayoutBalanceCache();
  const page = await sb("/payouts");
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.balance.processorBalanceKnown, false);
  assert.equal(page.data.balance.processorBalanceFallback, true);
  assert.ok(page.data.balance.available >= paid.payment.net, "ledger Available is used when Stripe refuses the read");
  assert.ok(page.data.balance.breakdown);
  const out = await sb("/payouts", { body: { amountCents: paid.payment.net, key: key() } });
  assert.equal(out.status, 200, JSON.stringify(out.data));
  assert.equal(out.data.payout.status, "paid");
});

test("a cash-only invoice does not need a Stripe balance read", async () => {
  let reads = 0;
  provider.setPaymentProviderForTests({
    ...testProvider,
    async readBalance() {
      reads += 1;
      return stripeBalance;
    },
  });
  const client = await sb("/clients", { body: { name: "Cash Client " + key().slice(0, 6) } });
  const draft = await sb("/invoices", { body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 2500 }] } });
  const sent = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: {} });
  const cash = await sb(`/invoices/${sent.data.invoice.id}/payments`, { body: { channel: "offline", offlineKind: "cash", reference: "", amountCents: 2500, key: key() } });
  assert.equal(cash.status, 200, JSON.stringify(cash.data));
  reads = 0;
  const invoice = await sb(`/invoices/${sent.data.invoice.id}`);
  assert.equal(invoice.status, 200, JSON.stringify(invoice.data));
  assert.equal(reads, 0);
  assert.equal(invoice.data.invoice.payments[0].amount, 2500);
});
