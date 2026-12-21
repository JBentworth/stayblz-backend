// Stayblz Billing, recovery paths (202612120004, 202612140004): a payment that never got an answer is sent again exactly
// as it was sent the first time, and looked up (never sent again) once the processor may have forgotten its key; a refund
// that never got an answer is looked up before it is sent again; a dispute on a stable's payment moves the money from
// the stable's processor account in step with the books, exactly once, a refused move is tried again as a new move, and
// a move that goes through in part is recorded for that part.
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
      if (!a.ok) return a;
      return { ok: true, providerRef: "tdt_" + input.idempotencyKey.slice(0, 12), ...(a.amountCents ? { amountCents: a.amountCents } : {}) };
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

test("a refund that never got an answer is looked up first: found → finished with that, never sent again; not found → sent again with the same key", async () => {
  /** A paid payment, refunded while the processor doesn't answer: the refund stays pending with no reference. */
  async function unansweredRefund(cents) {
    const pay = await payLink(await invoice(cents), { type: "card", token: "tok_visa" });
    assert.equal(pay.status, 200, JSON.stringify(pay.data));
    provider.setPaymentProviderForTests({
      ...testProvider,
      async refund() {
        throw new Error("network down");
      },
    });
    const r = await sb(ben, `/payments/${pay.data.payment.id}/refund`, { body: { reason: "other", key: key() } });
    assert.equal(r.status, 503, JSON.stringify(r.data));
    provider.setPaymentProviderForTests(null);
    const row = await one("select id, status, provider_ref from billing_refunds where payment_id=$1", [pay.data.payment.id]);
    assert.deepEqual({ status: row.status, ref: row.provider_ref }, { status: "pending", ref: null });
    await db.query("update billing_refunds set created_at = now() - interval '11 minutes', check_after = null where id=$1", [row.id]);
    return { refundId: row.id, paymentRef: (await one("select provider_ref from billing_payments where id=$1", [pay.data.payment.id])).provider_ref };
  }
  const found = await unansweredRefund(4400);
  const lost = await unansweredRefund(5500);
  const asked = [];
  const sent = [];
  provider.setPaymentProviderForTests({
    ...testProvider,
    async findRefund(input) {
      asked.push(input);
      return input.idempotencyKey === found.refundId ? { status: "succeeded", providerRef: "tpr_found_" + input.idempotencyKey.slice(0, 8) } : null;
    },
    async refund(input) {
      sent.push(input.idempotencyKey);
      return testProvider.refund(input);
    },
  });
  const report = await runBillingSweep();
  assert.equal(report.refunds, 2);
  assert.deepEqual(asked.map((a) => [a.idempotencyKey, a.paymentRef]).sort(), [[found.refundId, found.paymentRef], [lost.refundId, lost.paymentRef]].sort());
  assert.deepEqual(sent, [lost.refundId], "only the refund the processor never received is sent, with the same key");
  const r1 = await one("select status, provider_ref from billing_refunds where id=$1", [found.refundId]);
  assert.deepEqual({ status: r1.status, ref: r1.provider_ref }, { status: "succeeded", ref: "tpr_found_" + found.refundId.slice(0, 8) });
  assert.equal((await one("select status from billing_refunds where id=$1", [lost.refundId])).status, "succeeded");
});

test("a dispute on a stable's payment: the stable's processor account pays back what the books took, once; a win gives back what the books give back", async () => {
  const ref = await paidPayment(50000);
  const moves = disputeProcessor();
  assert.equal((await hook({ id: "evt_r_1", ...dispute(ref, "dp_r1") })).status, 200);
  assert.equal(moves.length, 1);
  const [t] = await transfers("dp_r1");
  assert.deepEqual(moves[0], { direction: "recover", merchantRef: account, paymentRef: ref, amountCents: 50000, idempotencyKey: t.id }, "the disputed payment; the fee is Stayblz's");
  assert.deepEqual({ status: t.status, amount: t.amount }, { status: "done", amount: 50000 });
  assert.equal(await gap("dp_r1"), 0);

  // The same news again, a later status, and the schedule: nothing moves twice.
  await hook({ id: "evt_r_1", ...dispute(ref, "dp_r1") });
  await hook({ id: "evt_r_2", ...dispute(ref, "dp_r1", { status: "under_review" }) });
  assert.equal((await runBillingSweep()).disputeTransfers, 0);
  assert.equal(moves.length, 1);

  // Won: the books give the money back, so the money goes back to the stable's account.
  await hook({ id: "evt_r_3", ...dispute(ref, "dp_r1", { status: "won", fundsReturned: true }) });
  await hook({ id: "evt_r_4", ...dispute(ref, "dp_r1", { status: "won", fundsReturned: true }) });
  assert.equal(moves.length, 2);
  assert.deepEqual({ direction: moves[1].direction, amountCents: moves[1].amountCents }, { direction: "return", amountCents: 50000 });
  assert.notEqual(moves[1].idempotencyKey, moves[0].idempotencyKey);
  assert.equal(await gap("dp_r1"), 0);
  const events = await rows("select event from billing_events where payment_id=(select payment_id from billing_disputes where provider_ref='dp_r1') and event like 'dispute.re%' order by id");
  assert.deepEqual(events.map((e) => e.event), ["dispute.recovered", "dispute.returned"]);
});

test("a refused move is tried again after an hour as a new move with a new key (admins told once); if the books change first it is replaced, never added to", async () => {
  const ref = await paidPayment(50000);
  let accept = false;
  const moves = disputeProcessor(() => (accept ? { ok: true } : { ok: false, message: "The stable's account doesn't have enough money." }));
  assert.equal((await hook({ id: "evt_n_1", ...dispute(ref, "dp_n1") })).status, 200, "a refused move never fails the webhook");
  let [t] = await transfers("dp_n1");
  assert.deepEqual({ status: t.status, amount: t.amount, attempts: t.attempts }, { status: "declined", amount: 50000, attempts: 1 });
  await billingAlertsSettled();
  const alerts = async () => (await one("select count(*)::int n from chat_alerts where user_id=$1 and chat_title='Dispute money not moved yet'", [gus])).n;
  assert.equal(await alerts(), 1);
  assert.match((await one("select body from chat_alerts where user_id=$1 and chat_title='Dispute money not moved yet'", [fay])).body, /\$500\.00 .*back from the stable's Stayblz test processor account yet \(The stable's account doesn't have enough money\)\. Stayblz tries again every hour\./);

  await runBillingSweep();
  assert.equal(moves.length, 1, "not before the hour is up");
  await db.query("update billing_dispute_transfers set check_after = now() - interval '1 minute' where id=$1", [t.id]);
  await runBillingSweep();
  assert.equal(moves.length, 2);
  assert.notEqual(moves[1].idempotencyKey, t.id, "a new key: a processor answers a key it has seen with its first answer");
  assert.equal(moves[1].amountCents, 50000);
  assert.deepEqual(
    (await transfers("dp_n1")).map((x) => [x.amount, x.status, x.attempts]),
    [
      [50000, "cancelled", 1],
      [50000, "declined", 1],
    ],
  );
  await billingAlertsSettled();
  assert.equal(await alerts(), 1, "told once");

  // Won before it went through: nothing is owed any more, so nothing more is asked for.
  accept = true;
  await hook({ id: "evt_n_2", ...dispute(ref, "dp_n1", { status: "won", fundsReturned: true }) });
  await db.query("update billing_dispute_transfers set check_after = now() - interval '1 minute' where status in ('pending', 'declined')");
  await runBillingSweep();
  assert.equal(moves.length, 2);
  assert.equal(await gap("dp_n1"), 0);
});

test("a dispute from before Stayblz paid the fee keeps its books: the stable's fee is moved with the money, and a returned fee goes back to the stable", async () => {
  const ref = await paidPayment(50000);
  let accept = false;
  const moves = disputeProcessor(() => (accept ? { ok: true } : { ok: false, message: "The stable's account doesn't have enough money." }));
  // As the books were written then: the fee on the stable's side.
  await hook({ id: "evt_l_1", ...dispute(ref, "dp_l1", { feeCents: 0 }) });
  await db.query(
    "insert into billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, dispute_id, test) select 'stable', stable_id, 'dispute_fee', -1500, invoice_id, payment_id, id, test from billing_disputes where provider_ref='dp_l1'",
  );
  await db.query("update billing_disputes set fee_cents = 1500 where provider_ref='dp_l1'");
  assert.equal(await gap("dp_l1"), 51500);
  // The fee isn't booked a second time on Stayblz's side.
  await hook({ id: "evt_l_2", ...dispute(ref, "dp_l1", { status: "under_review" }) });
  const platformFee = await one("select count(*)::int n from billing_ledger l join billing_disputes d on d.id=l.dispute_id where d.provider_ref='dp_l1' and l.holder='platform'");
  assert.equal(platformFee.n, 0);
  assert.equal(moves.at(-1).amountCents, 51500, "a refused move is replaced by one for the whole amount");
  // Won, and this time the processor returns the fee too: all of it is the stable's.
  accept = true;
  await hook({ id: "evt_l_3", ...dispute(ref, "dp_l1", { status: "won", fundsReturned: true, feeReturned: true }) });
  assert.equal(await gap("dp_l1"), 0);
  assert.equal((await one("select coalesce(sum(l.amount_cents),0)::int n from billing_ledger l join billing_disputes d on d.id=l.dispute_id where d.provider_ref='dp_l1' and l.holder='stable'")).n, 0);
});

test("a move that goes through in part is recorded for that part, and the rest is moved straight after as a new move", async () => {
  const ref = await paidPayment(50000);
  // Only $485 of the payment's transfer can still be reversed; the other $15 then comes from the stable's balance.
  const moves = disputeProcessor((_, n) => (n === 1 ? { ok: true, amountCents: 48500 } : { ok: true }));
  assert.equal((await hook({ id: "evt_p_1", ...dispute(ref, "dp_p1") })).status, 200);
  assert.deepEqual(
    moves.map((m) => [m.direction, m.amountCents]),
    [
      ["recover", 50000],
      ["recover", 1500],
    ],
  );
  assert.notEqual(moves[1].idempotencyKey, moves[0].idempotencyKey);
  assert.deepEqual(
    (await transfers("dp_p1")).map((x) => [x.amount, x.status]),
    [
      [48500, "done"],
      [1500, "done"],
    ],
  );
  assert.equal(await gap("dp_p1"), 0);
  const events = await rows("select detail->>'amount' as amount from billing_events where payment_id=(select payment_id from billing_disputes where provider_ref='dp_p1') and event='dispute.recovered' order by id");
  assert.deepEqual(events.map((e) => Number(e.amount)), [48500, 1500]);
});

test("the part that moved is never sent again when the rest is refused; admins hear once until something moves", async () => {
  const ref = await paidPayment(50000);
  await billingAlertsSettled();
  const alerts = async () => (await one("select count(*)::int n from chat_alerts where user_id=$1 and chat_title='Dispute money not moved yet'", [gus])).n;
  const before = await alerts();
  const moves = disputeProcessor((_, n) => (n === 1 ? { ok: true, amountCents: 48500 } : { ok: false, message: "There isn't enough money in the stable's balance yet." }));
  assert.equal((await hook({ id: "evt_q_1", ...dispute(ref, "dp_q1") })).status, 200);
  let all = await transfers("dp_q1");
  assert.deepEqual(
    all.map((x) => [x.amount, x.status]),
    [
      [48500, "done"],
      [1500, "declined"],
    ],
  );
  await billingAlertsSettled();
  assert.equal(await alerts(), before + 1);
  const owed = await one("select count(*)::int n from chat_alerts where user_id=$1 and chat_title='Dispute money not moved yet' and body like '$15.00 for a disputed payment%'", [fay]);
  assert.equal(owed.n, 1, "the admins hear what is still owed");

  // An hour on, refused again: a new move for the $15 only; the $485 that moved is never asked for again.
  await db.query("update billing_dispute_transfers set check_after = now() - interval '1 minute' where id=$1", [all[1].id]);
  await runBillingSweep();
  assert.deepEqual(
    moves.map((m) => m.amountCents),
    [50000, 1500, 1500],
  );
  all = await transfers("dp_q1");
  assert.deepEqual(
    all.map((x) => [x.amount, x.status]),
    [
      [48500, "done"],
      [1500, "cancelled"],
      [1500, "declined"],
    ],
  );
  await billingAlertsSettled();
  assert.equal(await alerts(), before + 1, "not told again while it's the same stuck money");

  // The database never records more than a move asked for, or nothing at all, as moved.
  const open = all[2].id;
  await assert.rejects(db.query("select public.billing_dispute_transfer_finish($1, true, 'tdt_x', null, 1501::bigint)", [open]), /invalid_amount/);
  await assert.rejects(db.query("select public.billing_dispute_transfer_finish($1, true, 'tdt_x', null, 0::bigint)", [open]), /invalid_amount/);
  assert.equal((await transfers("dp_q1"))[2].status, "declined");
  assert.equal(await gap("dp_q1"), 1500);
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
  assert.equal(await gap("dp_c1"), 50000);
  const moves = disputeProcessor();
  const report = await runBillingSweep();
  assert.ok(report.disputeTransfers >= 1);
  assert.deepEqual(
    moves.filter((m) => m.paymentRef === ref).map((m) => [m.direction, m.amountCents]),
    [["recover", 50000]],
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
