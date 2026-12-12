// Stayblz Billing, recovery paths (202612090001): a payment that never got an answer is sent again exactly as it was
// sent the first time, and looked up (never sent again) once the processor may have forgotten its key; a dispute on a
// stable's payment moves the money from the stable's processor account in step with the books, exactly once.
// Real SQL (PGlite with every migration) through the real API; nothing external.
const { test, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
const WEBHOOK_SECRET = "whsec_test_only_0123456789abcdef";
process.env.BILLING_TEST_WEBHOOK_SECRET = WEBHOOK_SECRET;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { runBillingSweep, RESEND_WINDOW_MS } = require("../dist/lib/billing/schedule");
const { billingAlertsSettled } = require("../dist/lib/billing/alerts");
const provider = require("../dist/lib/billing/provider");
const { signTestWebhook, TEST_SIGNATURE_HEADER, testProvider } = require("../dist/lib/billing/testProcessor");

const ann = "a1111111-1111-4111-8111-111111111111", // subscriber
  ben = "b2222222-2222-4222-8222-222222222222", // stable owner
  fay = "f6666666-6666-4666-8666-666666666666", // admin
  gus = "a7777777-7777-4777-8777-777777777777"; // superadmin
const people = {
  [ann]: ["Ann", "Archer", "member"],
  [ben]: ["Ben", "Bishop", "member"],
  [fay]: ["Fay", "Fox", "admin"],
  [gus]: ["Gus", "Grant", "superadmin"],
};
const tokens = new Map();
let db, database, server, origin, stable, account;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last, role]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role=$5 where id=$1", [id, email, first, last, role === "member" ? "customer" : role]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role, email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call(ben, "/api/workspaces", { body: { name: "Bishop Racing" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("update billing_settings set bank_settle_minutes = 0, payout_delay_days = 0");
  const r = await sb(ben, "/setup", {
    method: "PUT",
    body: { legalName: "Bishop Racing LLC", businessType: "company", email: "office@bishop.test", statementName: "BISHOP RACING", invoicePrefix: "BR", termsDays: 15, acceptTerms: true, payoutToken: "btok_ok", payoutHolder: "Bishop Racing LLC" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  account = (await db.query("select account_ref from billing_merchants where stable_id=$1", [stable])).rows[0].account_ref;
});
afterEach(() => provider.setPaymentProviderForTests(null));
after(async () => {
  provider.setPaymentProviderForTests(null);
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method, team, raw, headers = {} } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body !== undefined || raw !== undefined ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
      ...(team ? { "X-Stayblz-Stable": team } : {}),
      ...headers,
    },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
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
const sb = (user, path, opts = {}) => call(user, "/api/workspace/billing" + path, { ...opts, team: stable });
const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
async function invoice(cents) {
  const c = await sb(ben, "/clients", { body: { name: "Client " + key().slice(0, 6), email: "" } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  const draft = await sb(ben, "/invoices", { body: { clientId: c.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: cents }] } });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const sent = await sb(ben, `/invoices/${draft.data.invoice.id}/send`, { body: {} });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  return sent.data.invoice;
}
const payLink = (inv, body) => call(null, `/api/pay/${inv.payToken}/pay`, { body: { key: key(), ...body } });
function hook(event) {
  const raw = JSON.stringify(event);
  return call(null, "/api/billing/webhook/test", { raw, headers: { [TEST_SIGNATURE_HEADER]: signTestWebhook(raw, WEBHOOK_SECRET) } });
}
/** A paid pay-link card payment on a new invoice: its processor reference. */
async function paidPayment(cents) {
  const inv = await invoice(cents);
  const pay = await payLink(inv, { type: "card", token: "tok_visa" });
  assert.equal(pay.status, 200, JSON.stringify(pay.data));
  return (await one("select provider_ref from billing_payments where id=$1", [pay.data.payment.id])).provider_ref;
}
/** A pay-link payment whose first charge never got an answer (the processor call threw): pending, no reference. */
async function unansweredPayment(cents) {
  const inv = await invoice(cents);
  provider.setPaymentProviderForTests({
    ...testProvider,
    async charge() {
      throw new Error("network down");
    },
  });
  const r = await payLink(inv, { type: "card", token: "tok_visa" });
  assert.equal(r.status, 503, JSON.stringify(r.data));
  provider.setPaymentProviderForTests(null);
  const p = await one("select id, status, provider_ref from billing_payments where invoice_id=$1", [inv.id]);
  assert.deepEqual({ status: p.status, ref: p.provider_ref }, { status: "pending", ref: null });
  return { inv, paymentId: p.id };
}
const age = (paymentId, interval) => db.query(`update billing_payments set created_at = now() - interval '${interval}', settles_at = null where id=$1`, [paymentId]);
const dispute = (paymentRef, disputeRef, extra = {}) => ({
  kind: "dispute",
  paymentRef,
  disputeRef,
  status: "needs_response",
  reason: "fraudulent",
  amountCents: 50000,
  feeCents: 1500,
  respondBy: "2026-12-30T00:00:00Z",
  fundsWithdrawn: true,
  fundsReturned: false,
  feeReturned: false,
  ...extra,
});
/** The test processor, plus moving dispute money; `answer` decides each move (default: done). */
function disputeProcessor(answer = () => ({ ok: true })) {
  const moves = [];
  provider.setPaymentProviderForTests({
    ...testProvider,
    async moveDisputeFunds(input) {
      moves.push(input);
      const a = await answer(input, moves.length);
      return a.ok ? { ok: true, providerRef: "tdt_" + input.idempotencyKey.slice(0, 12) } : a;
    },
  });
  return moves;
}
const transfers = (disputeRef) =>
  rows(
    "select t.id, t.direction, t.amount_cents::int as amount, t.status, t.attempts from billing_dispute_transfers t join billing_disputes d on d.id=t.dispute_id where d.provider_ref=$1 order by t.created_at",
    [disputeRef],
  );
const gap = async (disputeRef) => (await one("select public.billing_dispute_transfer_gap(id)::int as n from billing_disputes where provider_ref=$1", [disputeRef])).n;

/* ====================================================================================================== */

test("a payment that never got an answer is sent again exactly as the first time (a pay link stays on-session)", async () => {
  const inv = await invoice(7700);
  const sent = [];
  provider.setPaymentProviderForTests({
    ...testProvider,
    async charge(request) {
      sent.push({ key: request.idempotencyKey, offSession: request.offSession });
      if (sent.length === 1) throw new Error("network down");
      return testProvider.charge(request);
    },
  });
  assert.equal((await payLink(inv, { type: "card", token: "tok_visa" })).status, 503);
  const paymentId = (await one("select id from billing_payments where invoice_id=$1", [inv.id])).id;
  await age(paymentId, "5 minutes");
  const report = await runBillingSweep();
  assert.equal(report.reconciled, 1);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0], "same key, same off-session flag: the processor replays the first answer instead of refusing");
  assert.equal(sent[0].offSession, false, "the payer was at the screen");
  assert.equal((await one("select status from billing_invoices where id=$1", [inv.id])).status, "paid");
});

test(`past ${RESEND_WINDOW_MS / 3_600_000} hours it is looked up, never sent again: found → finished with the processor's answer`, async () => {
  const { inv, paymentId } = await unansweredPayment(8800);
  await age(paymentId, "13 hours");
  let charges = 0;
  const asked = [];
  provider.setPaymentProviderForTests({
    ...testProvider,
    async charge() {
      charges++;
      throw new Error("must not be sent again");
    },
    async findCharge(input) {
      asked.push(input);
      return { status: "succeeded", providerRef: "tpc_found_" + input.paymentId.slice(0, 8) };
    },
  });
  const report = await runBillingSweep();
  assert.equal(report.reconciled, 1);
  assert.equal(charges, 0);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].paymentId, paymentId);
  assert.equal(asked[0].customerRef, null, "a pay link has no processor customer");
  assert.ok(!Number.isNaN(Date.parse(asked[0].createdAt)));
  assert.equal((await one("select status from billing_invoices where id=$1", [inv.id])).status, "paid");
  assert.equal((await one("select provider_ref from billing_payments where id=$1", [paymentId])).provider_ref, "tpc_found_" + paymentId.slice(0, 8));
  assert.equal((await one("select count(*)::int n from billing_ledger where payment_id=$1 and entry='payment'", [paymentId])).n, 1);
});

test("looked up and not found: the processor never got it, so it fails with nothing charged and the bill can be paid", async () => {
  const { inv, paymentId } = await unansweredPayment(9900);
  await age(paymentId, "13 hours");
  provider.setPaymentProviderForTests({
    ...testProvider,
    async charge() {
      throw new Error("must not be sent again");
    },
    async findCharge() {
      return null;
    },
  });
  await runBillingSweep();
  const p = await one("select status, provider_ref, failure_code, failure_message from billing_payments where id=$1", [paymentId]);
  assert.deepEqual(
    { status: p.status, ref: p.provider_ref, code: p.failure_code },
    { status: "failed", ref: null, code: "processing_error" },
  );
  assert.match(p.failure_message, /nothing was charged/);
  assert.equal((await one("select count(*)::int n from billing_ledger where payment_id=$1", [paymentId])).n, 0);
  provider.setPaymentProviderForTests(null);
  assert.equal((await payLink(inv, { type: "card", token: "tok_visa" })).status, 200, "one payment in flight no more");
});

test("a processor that never forgets a key (no findCharge, like the test processor) is simply asked again", async () => {
  const { inv, paymentId } = await unansweredPayment(6600);
  await age(paymentId, "13 hours");
  const keys = [];
  provider.setPaymentProviderForTests({
    ...testProvider,
    async charge(request) {
      keys.push(request.idempotencyKey);
      return testProvider.charge(request);
    },
  });
  await runBillingSweep();
  assert.deepEqual(keys, [paymentId]);
  assert.equal((await one("select status from billing_invoices where id=$1", [inv.id])).status, "paid");
});

test("a dispute on a stable's payment: the stable's processor account pays back what the books took, once; a win gives back what the books give back", async () => {
  const ref = await paidPayment(50000);
  const moves = disputeProcessor();
  assert.equal((await hook({ id: "evt_r_1", ...dispute(ref, "dp_r1") })).status, 200);
  assert.equal(moves.length, 1);
  const [t] = await transfers("dp_r1");
  assert.deepEqual(moves[0], { direction: "recover", merchantRef: account, paymentRef: ref, amountCents: 51500, idempotencyKey: t.id }, "the money and the fee");
  assert.deepEqual({ status: t.status, amount: t.amount }, { status: "done", amount: 51500 });
  assert.equal(await gap("dp_r1"), 0);

  // The same news again, a later status, and the schedule: nothing moves twice.
  await hook({ id: "evt_r_1", ...dispute(ref, "dp_r1") });
  await hook({ id: "evt_r_2", ...dispute(ref, "dp_r1", { status: "under_review" }) });
  assert.equal((await runBillingSweep()).disputeTransfers, 0);
  assert.equal(moves.length, 1);

  // Won: the books give the money back (the fee stays with the stable), so the money goes back to the stable's account.
  await hook({ id: "evt_r_3", ...dispute(ref, "dp_r1", { status: "won", fundsReturned: true }) });
  await hook({ id: "evt_r_4", ...dispute(ref, "dp_r1", { status: "won", fundsReturned: true }) });
  assert.equal(moves.length, 2);
  assert.deepEqual({ direction: moves[1].direction, amountCents: moves[1].amountCents }, { direction: "return", amountCents: 50000 });
  assert.notEqual(moves[1].idempotencyKey, moves[0].idempotencyKey);
  assert.equal(await gap("dp_r1"), 0);
  const events = await rows("select event from billing_events where payment_id=(select payment_id from billing_disputes where provider_ref='dp_r1') and event like 'dispute.re%' order by id");
  assert.deepEqual(events.map((e) => e.event), ["dispute.recovered", "dispute.returned"]);
});

test("a refused move is tried again after an hour (admins told once); if the books change first it is replaced, never added to", async () => {
  const ref = await paidPayment(50000);
  let accept = false;
  const moves = disputeProcessor(() => (accept ? { ok: true } : { ok: false, message: "The stable's account doesn't have enough money." }));
  assert.equal((await hook({ id: "evt_n_1", ...dispute(ref, "dp_n1") })).status, 200, "a refused move never fails the webhook");
  let [t] = await transfers("dp_n1");
  assert.deepEqual({ status: t.status, amount: t.amount, attempts: t.attempts }, { status: "declined", amount: 51500, attempts: 1 });
  await billingAlertsSettled();
  const alerts = async () => (await one("select count(*)::int n from chat_alerts where user_id=$1 and chat_title='Dispute money not moved yet'", [gus])).n;
  assert.equal(await alerts(), 1);
  assert.match((await one("select body from chat_alerts where user_id=$1 and chat_title='Dispute money not moved yet'", [fay])).body, /\$515\.00 .*back from the stable's Stayblz test processor account yet \(The stable's account doesn't have enough money\)\. Stayblz tries again every hour\./);

  await runBillingSweep();
  assert.equal(moves.length, 1, "not before the hour is up");
  await db.query("update billing_dispute_transfers set check_after = now() - interval '1 minute' where id=$1", [t.id]);
  await runBillingSweep();
  assert.equal(moves.length, 2);
  assert.equal(moves[1].idempotencyKey, t.id, "the same move, the same key");
  [t] = await transfers("dp_n1");
  assert.deepEqual({ status: t.status, attempts: t.attempts }, { status: "declined", attempts: 2 });
  await billingAlertsSettled();
  assert.equal(await alerts(), 1, "told once");

  // Won before it went through: only the fee is still owed, so the refused move is replaced by a smaller one at once.
  accept = true;
  await hook({ id: "evt_n_2", ...dispute(ref, "dp_n1", { status: "won", fundsReturned: true }) });
  assert.equal(moves.length, 3);
  assert.deepEqual({ direction: moves[2].direction, amountCents: moves[2].amountCents }, { direction: "recover", amountCents: 1500 });
  const all = await transfers("dp_n1");
  assert.deepEqual(
    all.map((x) => [x.direction, x.amount, x.status]),
    [
      ["recover", 51500, "cancelled"],
      ["recover", 1500, "done"],
    ],
  );
  assert.equal(await gap("dp_n1"), 0);
});

test("no answer from the processor: the webhook still succeeds, the move stays pending, the schedule resends it with the same key", async () => {
  const ref = await paidPayment(50000);
  const moves = disputeProcessor((input, n) => {
    if (n === 1) throw new Error("network down");
    return { ok: true };
  });
  assert.equal((await hook({ id: "evt_u_1", ...dispute(ref, "dp_u1") })).status, 200);
  let [t] = await transfers("dp_u1");
  assert.deepEqual({ status: t.status, attempts: t.attempts }, { status: "pending", attempts: 1 });
  assert.equal((await one("select status from billing_provider_events where event_id='evt_u_1'")).status, "processed");

  await runBillingSweep();
  assert.equal(moves.length, 1, "not while it may still be on its way");
  await db.query("update billing_dispute_transfers set check_after = now() - interval '1 minute' where id=$1", [t.id]);
  const report = await runBillingSweep();
  assert.equal(report.disputeTransfers, 1);
  assert.equal(moves.length, 2);
  assert.equal(moves[1].idempotencyKey, moves[0].idempotencyKey);
  [t] = await transfers("dp_u1");
  assert.equal(t.status, "done");

  // An answer that comes after all: a move that is finished never changes again.
  const again = await db.query("select public.billing_dispute_transfer_finish($1, false, null, 'late') r", [t.id]);
  assert.equal(again.rows[0].r.already, true);
  assert.equal((await transfers("dp_u1"))[0].status, "done");
});

test("the schedule catches up a dispute the webhook couldn't finish (e.g. the processor wasn't connected yet)", async () => {
  const ref = await paidPayment(50000);
  // The webhook arrives while the processor in use doesn't move dispute money: the books change, nothing moves.
  assert.equal((await hook({ id: "evt_c_1", ...dispute(ref, "dp_c1") })).status, 200);
  assert.equal((await transfers("dp_c1")).length, 0);
  assert.equal(await gap("dp_c1"), 51500);
  const moves = disputeProcessor();
  const report = await runBillingSweep();
  assert.ok(report.disputeTransfers >= 1);
  assert.deepEqual(
    moves.filter((m) => m.paymentRef === ref).map((m) => [m.direction, m.amountCents]),
    [["recover", 51500]],
  );
  assert.equal(await gap("dp_c1"), 0);
});

test("nothing moves for Stayblz's own sales, or once the stable's account is another processor's or mode's", async () => {
  const moves = disputeProcessor();
  // Stayblz's own sale (a plan): the loss is Stayblz's, there is no stable account.
  const card = await call(ann, "/api/billing/methods", { body: { type: "card", token: "tok_visa", holderName: "Ann Archer", expMonth: 12, expYear: 2034 } });
  assert.equal(card.status, 201, JSON.stringify(card.data));
  const sub = await call(ann, "/api/billing/subscriptions", { body: { planId: "tv_monthly", methodId: card.data.method.id, key: key() } });
  assert.equal(sub.status, 201, JSON.stringify(sub.data));
  const sale = (await one("select provider_ref from billing_payments where id=$1", [sub.data.payment.id])).provider_ref;
  assert.equal((await hook({ id: "evt_o_1", ...dispute(sale, "dp_o1", { amountCents: 999 }) })).status, 200);
  assert.equal((await transfers("dp_o1")).length, 0);

  // The stable set up again with another processor (e.g. after going live): its old test dispute never touches it.
  const ref = await paidPayment(50000);
  await db.query("update billing_merchants set provider='fakepay', test=false where stable_id=$1", [stable]);
  try {
    assert.equal((await hook({ id: "evt_o_2", ...dispute(ref, "dp_o2") })).status, 200);
    await runBillingSweep();
    assert.equal((await transfers("dp_o2")).length, 0);
  } finally {
    await db.query("update billing_merchants set provider='test', test=true where stable_id=$1", [stable]);
  }
  assert.equal(moves.filter((m) => m.paymentRef === sale || m.paymentRef === ref).length, 0);
});
