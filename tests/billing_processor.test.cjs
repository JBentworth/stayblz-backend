// Stayblz Billing, ready for a real processor (202612030001): the payer's bank check (3-D Secure), processor webhooks,
// disputes, refunds and payouts that fail later, a stable's processor account, and going live (test money never
// counts as real money). Real SQL (PGlite with every migration) through the real API; nothing external.
const { test, before, after } = require("node:test");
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
delete process.env.YOUTUBE_API_KEY;
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { runBillingSweep } = require("../dist/lib/billing/schedule");
const { billingAlertsSettled } = require("../dist/lib/billing/alerts");
const provider = require("../dist/lib/billing/provider");
const { signTestWebhook, TEST_SIGNATURE_HEADER, testProvider } = require("../dist/lib/billing/testProcessor");

const ann = "a1111111-1111-4111-8111-111111111111", // subscriber
  ben = "b2222222-2222-4222-8222-222222222222", // stable owner
  eve = "e5555555-5555-4555-8555-555555555555", // client with an account
  fay = "f6666666-6666-4666-8666-666666666666", // admin
  gus = "a7777777-7777-4777-8777-777777777777", // superadmin
  hal = "a8888888-8888-4888-8888-888888888888"; // subscriber whose bank checks every payment
const people = {
  [ann]: ["Ann", "Archer", "member"],
  [ben]: ["Ben", "Bishop", "member"],
  [eve]: ["Eve", "Evans", "member"],
  [fay]: ["Fay", "Fox", "admin"],
  [gus]: ["Gus", "Grant", "superadmin"],
  [hal]: ["Hal", "Hunt", "member"],
};
const tokens = new Map();
let db, database, server, origin, stable;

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
});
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
const count = async (sql, args = []) => (await db.query(sql, args)).rows[0].n;
async function addCard(user, token = "tok_visa") {
  const r = await call(user, "/api/billing/methods", { body: { type: "card", token, holderName: "Test Person", expMonth: 12, expYear: 2034 } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.method.id;
}
async function invoice(cents = 50000, name = "Client " + key().slice(0, 6)) {
  const c = await sb(ben, "/clients", { body: { name, email: "" } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  const draft = await sb(ben, "/invoices", { body: { clientId: c.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: cents }] } });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const sent = await sb(ben, `/invoices/${draft.data.invoice.id}/send`, { body: {} });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  return sent.data.invoice;
}
const payLink = (inv, body) => call(null, `/api/pay/${inv.payToken}/pay`, { body: { key: key(), ...body } });
const balance = async () => (await sb(ben, "/payouts")).data.balance;
/** Sends a signed test webhook (the same pattern as a real processor: HMAC over "timestamp.body"). */
function hook(event, { secret = WEBHOOK_SECRET, at, path = "/api/billing/webhook/test", signature } = {}) {
  const raw = JSON.stringify(event);
  return call(null, path, { raw, headers: { [TEST_SIGNATURE_HEADER]: signature ?? signTestWebhook(raw, secret, at) } });
}
const ledger = (paymentId) => db.query("select entry, amount_cents::int as amount from billing_ledger where payment_id=$1 order by id", [paymentId]).then((r) => r.rows);

/* ====================================================================================================== */

test("the browser learns which card fields to show, never a secret; saving cards makes one processor customer", async () => {
  const pub = await call(null, "/api/pay/processor");
  assert.equal(pub.status, 200);
  assert.deepEqual(pub.data.processor, { provider: "test", live: false, label: "Stayblz test processor", publishableKey: null, payoutBankInStayblz: true });
  const setup = await call(ann, "/api/billing/methods/setup", { body: { type: "card" } });
  assert.equal(setup.status, 200);
  assert.equal(setup.data.clientSecret, null);
  assert.equal((await call(null, "/api/billing/methods/setup", { body: { type: "card" } })).status, 401);
  await addCard(ann, "tok_visa");
  await addCard(ann, "tok_mastercard");
  assert.equal(await count("select count(*)::int n from billing_provider_customers where account_id=$1 and provider='test' and test", [ann]), 1);
  const methods = await db.query("select provider, test from billing_methods where account_id=$1", [ann]);
  assert.ok(methods.rows.every((m) => m.provider === "test" && m.test === true));
  // Details come from the processor: a token it doesn't know is refused, whatever the browser claims.
  const fake = await call(ann, "/api/billing/methods", { body: { type: "card", token: "pm_made_up", brand: "visa", last4: "4242", expMonth: 12, expYear: 2034 } });
  assert.equal(fake.status, 400);
});

test("bank check (3-D Secure): the subscription waits, the same click is the same payment, approving finishes it", async () => {
  const card = await addCard(hal, "tok_3ds");
  const k = key();
  const first = await call(hal, "/api/billing/subscriptions", { body: { planId: "tv_monthly", methodId: card, key: k } });
  assert.equal(first.status, 202, JSON.stringify(first.data));
  assert.equal(first.data.action.type, "confirm");
  assert.match(first.data.action.clientSecret, /_secret_test$/);
  assert.equal(first.data.payment.status, "pending");
  assert.equal(first.data.payment.needsAction, true);
  assert.equal(first.data.subscription.status, "incomplete");
  const paymentId = first.data.payment.id;
  assert.equal(first.data.action.paymentId, paymentId);
  // The method's processor reference never reaches the browser.
  assert.ok(!JSON.stringify(first.data.payment).includes("tok_3ds"));

  const subId = first.data.subscription.id;
  const again = await call(hal, `/api/billing/subscriptions/${subId}/pay`, { body: { methodId: card, key: key() } });
  assert.equal(again.status, 409, "one payment in flight per bill");
  assert.equal(again.data.code, "payment_in_progress");

  assert.equal((await call(ann, `/api/billing/payments/${paymentId}/check`, { body: { testAction: "approve" } })).status, 404, "only your own payments");
  const waiting = await call(hal, `/api/billing/payments/${paymentId}/check`, { body: {} });
  assert.equal(waiting.status, 202, "still waiting without an answer from the bank");
  const done = await call(hal, `/api/billing/payments/${paymentId}/check`, { body: { testAction: "approve" } });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(done.data.payment.status, "succeeded");
  assert.equal(done.data.payment.needsAction, false);
  const overview = (await call(hal, "/api/billing/overview")).data;
  assert.equal(overview.subscriptions[0].status, "active");
  assert.ok(overview.features.includes("tv.watch"));
  // Checking again changes nothing.
  assert.equal((await call(hal, `/api/billing/payments/${paymentId}/check`, { body: { testAction: "fail" } })).data.payment.status, "succeeded");
  assert.equal(await count("select count(*)::int n from billing_ledger where payment_id=$1", [paymentId]), 1);
});

test("a renewal can't do a bank check (nobody is there): it fails, is retried, and the person is told to pay it themselves", async () => {
  const sub = (await db.query("select id from billing_subscriptions where account_id=$1 and status='active'", [hal])).rows[0].id;
  assert.equal((await call(gus, `/api/admin/billing/subscriptions/${sub}/advance`, { body: {} })).status, 200);
  await runBillingSweep();
  const renewal = (await db.query("select i.attempts, p.status, p.failure_code from billing_invoices i join billing_payments p on p.invoice_id=i.id where i.subscription_id=$1 and i.status='open'", [sub])).rows[0];
  assert.equal(renewal.status, "failed");
  assert.equal(renewal.failure_code, "authentication_required");
  assert.equal(renewal.attempts, 1);
  await billingAlertsSettled();
  const alert = (await db.query("select body from chat_alerts where user_id=$1 and chat_title='Payment didn''t go through' order by created_at desc limit 1", [hal])).rows[0];
  assert.match(alert.body, /confirm it: pay it yourself/);
});

test("bank check on a pay link: a failed check charges nothing; one never finished is called off after 30 minutes", async () => {
  const inv = await invoice(30000);
  const other = await invoice(10000);
  const started = await payLink(inv, { type: "card", token: "tok_3ds" });
  assert.equal(started.status, 202, JSON.stringify(started.data));
  const id = started.data.payment.id;
  assert.equal((await call(null, `/api/pay/${other.payToken}/payments/${id}/check`, { body: { testAction: "approve" } })).status, 404, "only a payment on this link");
  const failed = await call(null, `/api/pay/${inv.payToken}/payments/${id}/check`, { body: { testAction: "fail" } });
  assert.equal(failed.status, 402);
  assert.equal(failed.data.code, "authentication_failed");
  assert.equal(failed.data.invoice.status, "open");
  assert.equal(await count("select count(*)::int n from billing_ledger where invoice_id=$1", [inv.id]), 0);

  const abandoned = await payLink(inv, { type: "card", token: "tok_3ds" });
  assert.equal(abandoned.status, 202);
  await db.query("update billing_payments set created_at = now() - interval '31 minutes', settles_at = now() - interval '1 minute' where id=$1", [abandoned.data.payment.id]);
  const report = await runBillingSweep();
  assert.ok(report.reconciled >= 1);
  const row = (await db.query("select status, failure_code, needs_action from billing_payments where id=$1", [abandoned.data.payment.id])).rows[0];
  assert.deepEqual(row, { status: "failed", failure_code: "authentication_timeout", needs_action: false });
  // The bill can be paid again straight away.
  const paid = await payLink(inv, { type: "card", token: "tok_visa" });
  assert.equal(paid.status, 200);
  assert.equal(paid.data.invoice.status, "paid");
});

test("webhooks: only genuine, recent events count, each is handled once, in any order", async () => {
  const inv = await invoice(40000);
  const pay = await payLink(inv, { type: "bank", token: "btok_ok" });
  assert.equal(pay.data.payment.status, "processing");
  const ref = (await db.query("select provider_ref from billing_payments where id=$1", [pay.data.payment.id])).rows[0].provider_ref;
  const event = { id: "evt_pay_1", kind: "payment", paymentId: pay.data.payment.id, providerRef: ref, outcome: { status: "succeeded", providerRef: ref } };

  assert.equal((await hook(event, { signature: "t=1,v1=00" })).status, 400, "bad signature");
  assert.equal((await hook(event, { secret: "whsec_someone_else_000000000" })).status, 400, "another secret");
  assert.equal((await hook(event, { at: Math.floor(Date.now() / 1000) - 600 })).status, 400, "too old (replayed)");
  assert.equal((await hook(event, { path: "/api/billing/webhook/stripe" })).status, 404, "not the processor in use");
  assert.equal(await count("select count(*)::int n from billing_provider_events"), 0, "nothing recorded from fakes");

  const ok = await hook(event);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await db.query("select status from billing_invoices where id=$1", [inv.id])).rows[0].status, "paid");
  assert.deepEqual((await ledger(pay.data.payment.id)).map((l) => l.entry), ["payment", "fee", "fee_income"]);
  const dup = await hook(event);
  assert.equal(dup.data.duplicate, true);
  // The same news under another event id, and the sweep's own check, change nothing.
  assert.equal((await hook({ ...event, id: "evt_pay_2" })).status, 200);
  await runBillingSweep();
  assert.equal((await ledger(pay.data.payment.id)).length, 3);
  // News about something Stayblz doesn't have: answered (so the processor stops), not applied.
  const unknown = await hook({ id: "evt_pay_3", kind: "payment", paymentId: null, providerRef: "tpc_unknown", outcome: { status: "succeeded", providerRef: "tpc_unknown" } });
  assert.equal(unknown.status, 200);
  assert.equal((await db.query("select status, note from billing_provider_events where event_id='evt_pay_3'")).rows[0].status, "ignored");
  assert.equal((await hook({ id: "evt_other", kind: "ignored", type: "customer.created" })).status, 200);
  // Admins can see the webhook log.
  const health = await call(fay, "/api/admin/billing/processor");
  assert.equal(health.status, 200);
  assert.equal(health.data.modeMatches, true);
  assert.equal(health.data.webhookPath, "/api/billing/webhook/test");
  assert.ok(health.data.events.length >= 3);
  assert.equal((await call(ann, "/api/admin/billing/processor")).status, 403);
});

test("disputes: the money leaves the stable's balance once (Stayblz pays the fee), refunds are refused, a win brings the money back", async () => {
  const inv = await invoice(50000);
  const pay = await payLink(inv, { type: "card", token: "tok_visa" });
  assert.equal(pay.status, 200);
  const ref = (await db.query("select provider_ref from billing_payments where id=$1", [pay.data.payment.id])).rows[0].provider_ref;
  const before = (await balance()).available;
  const opened = { id: "evt_dp_1", kind: "dispute", paymentRef: ref, disputeRef: "dp_1", status: "needs_response", reason: "fraudulent", amountCents: 50000, feeCents: 1500, respondBy: "2026-12-20T00:00:00Z", fundsWithdrawn: true, fundsReturned: false, feeReturned: false };
  assert.equal((await hook(opened)).status, 200);
  assert.equal((await balance()).available, before - 50000);
  await hook(opened);
  await hook({ ...opened, id: "evt_dp_2", status: "under_review" });
  assert.equal((await balance()).available, before - 50000, "taken once");
  assert.equal(await count("select coalesce(sum(amount_cents),0)::int n from billing_ledger where holder='platform' and entry='dispute_fee'"), -1500, "the fee is Stayblz's, once");
  const listed = (await sb(ben, "/payments")).data.payments.find((p) => p.id === pay.data.payment.id);
  assert.equal(listed.dispute.status, "under_review");
  assert.equal(listed.dispute.fee, 0, "the stable sees what the dispute cost it");
  const refund = await sb(ben, `/payments/${pay.data.payment.id}/refund`, { body: { reason: "other", key: key() } });
  assert.equal(refund.status, 409);
  assert.equal(refund.data.code, "payment_disputed");
  assert.equal((await db.query("select public.stable_delete_blocked($1) b", [stable])).rows[0].b, "dispute_open");
  await billingAlertsSettled();
  assert.equal(await count("select count(*)::int n from chat_alerts where user_id=$1 and chat_title='A payment was disputed'", [ben]), 1);
  assert.equal(await count("select count(*)::int n from chat_alerts where user_id=$1 and chat_title='A payment was disputed' and body like '%Stayblz pays the dispute fee.'", [ben]), 1);

  const won = { ...opened, id: "evt_dp_3", status: "won", fundsReturned: true };
  assert.equal((await hook(won)).status, 200);
  await hook({ ...won, id: "evt_dp_4" });
  assert.equal((await balance()).available, before, "the money is back once");
  assert.equal(await count("select coalesce(sum(amount_cents),0)::int n from billing_ledger where holder='platform' and entry='dispute_fee'"), -1500, "a win doesn't return the fee unless the processor does");
  assert.equal((await db.query("select public.stable_delete_blocked($1) b", [stable])).rows[0].b, "balance_not_zero");
  // A finished dispute doesn't reopen.
  await hook({ ...opened, id: "evt_dp_5" });
  assert.equal((await db.query("select status from billing_disputes where provider_ref='dp_1'")).rows[0].status, "won");

  // Stayblz's own sale: the loss is Stayblz's and admins hear about it.
  const sale = (await db.query("select provider_ref from billing_payments where account_id=$1 and status='succeeded' and stable_id is null limit 1", [hal])).rows[0].provider_ref;
  await hook({ ...opened, id: "evt_dp_6", paymentRef: sale, disputeRef: "dp_2", amountCents: 1200, feeCents: 1500 });
  assert.equal(await count("select coalesce(sum(amount_cents),0)::int n from billing_ledger where holder='platform' and entry='dispute'"), -1200);
  assert.equal(await count("select coalesce(sum(amount_cents),0)::int n from billing_ledger where holder='platform' and entry='dispute_fee'"), -3000);
  await billingAlertsSettled();
  assert.equal(await count("select count(*)::int n from chat_alerts where user_id=$1 and chat_title='A payment was disputed'", [gus]), 1);
  assert.equal((await call(fay, "/api/admin/billing/disputes")).data.disputes.find((d) => d.stableId).invoiceId, null, "a stable's dispute stays with the stable");
  // What that does to the person's plan, and to buying again, is in billing_rules.test.cjs. Here: put it right again.
  await hook({ ...opened, id: "evt_dp_7", paymentRef: sale, disputeRef: "dp_2", amountCents: 1200, feeCents: 1500, status: "won", fundsReturned: true });
  const plan = (await db.query("select id, status from billing_subscriptions where account_id=$1 order by created_at desc limit 1", [hal])).rows[0];
  if (plan.status === "active") assert.equal((await call(hal, `/api/billing/subscriptions/${plan.id}/resume`, { body: {} })).status, 200);
  else assert.equal((await call(hal, "/api/billing/subscriptions", { body: { planId: "tv_monthly", methodId: await addCard(hal), key: key() } })).status, 201);
});

test("refunds and payouts that fail later come back to the balance once", async () => {
  const inv = await invoice(20000);
  const pay = await payLink(inv, { type: "card", token: "tok_visa" });
  const refund = await sb(ben, `/payments/${pay.data.payment.id}/refund`, { body: { reason: "service_issue", key: key() } });
  assert.equal(refund.status, 200, JSON.stringify(refund.data));
  const ref = (await db.query("select provider_ref from billing_refunds where payment_id=$1", [pay.data.payment.id])).rows[0].provider_ref;
  const afterRefund = (await balance()).available;
  const bounced = { id: "evt_rf_1", kind: "refund", providerRef: ref, ok: false, message: "The card was closed." };
  assert.equal((await hook(bounced)).status, 200);
  await hook({ ...bounced, id: "evt_rf_2" });
  assert.equal((await balance()).available, afterRefund + 20000);
  const p = (await db.query("select amount_refunded_cents::int r from billing_payments where id=$1", [pay.data.payment.id])).rows[0];
  assert.equal(p.r, 0, "the payment shows as not refunded again");
  await billingAlertsSettled();
  assert.equal(await count("select count(*)::int n from chat_alerts where user_id=$1 and chat_title='A refund came back'", [ben]), 1);

  const out = await sb(ben, "/payouts", { body: { amountCents: 10000, key: key() } });
  assert.equal(out.data.payout.status, "paid");
  const afterPayout = (await balance()).available;
  const returned = { id: "evt_po_1", kind: "payout", providerRef: out.data.payout.provider_ref, status: "failed", message: "Account closed" };
  await hook(returned);
  await hook({ ...returned, id: "evt_po_2" });
  assert.equal((await balance()).available, afterPayout + 10000);
});

test("a refund the processor finishes later stays pending, then the sweep finishes it", async () => {
  const inv = await invoice(15000);
  const pay = await payLink(inv, { type: "card", token: "tok_visa" });
  provider.setPaymentProviderForTests({
    ...testProvider,
    async refund(input) {
      return { status: "pending", providerRef: "tpr_later_" + input.idempotencyKey.slice(0, 8) };
    },
    async retrieveRefund(providerRef) {
      return { status: "succeeded", providerRef };
    },
  });
  try {
    const r = await sb(ben, `/payments/${pay.data.payment.id}/refund`, { body: { reason: "other", key: key() } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.refund.status, "pending");
    assert.equal((await sb(ben, `/payments/${pay.data.payment.id}/refund`, { body: { reason: "other", key: key() } })).status, 409, "nothing left while it's pending");
    await db.query("update billing_refunds set created_at = now() - interval '11 minutes', check_after = null where payment_id=$1", [pay.data.payment.id]);
    const report = await runBillingSweep();
    assert.equal(report.refunds, 1);
    assert.equal((await db.query("select status from billing_refunds where payment_id=$1", [pay.data.payment.id])).rows[0].status, "succeeded");
  } finally {
    provider.setPaymentProviderForTests(null);
  }
});

test("the processor pauses a stable's account: its card payments stop (cash still records), then start again", async () => {
  const account = (await db.query("select account_ref from billing_merchants where stable_id=$1", [stable])).rows[0].account_ref;
  assert.match(account, /^tacct_/);
  assert.ok(!("account_ref" in (await sb(ben, "/setup")).data.merchant), "processor ids stay on the server");
  const paused = { id: "evt_m_1", kind: "merchant", accountRef: account, state: { chargesEnabled: false, payoutsEnabled: false, requirements: ["Confirm the owner's identity"], payout: null } };
  assert.equal((await hook(paused)).status, 200);
  const inv = await invoice(12000);
  assert.equal((await call(null, `/api/pay/${inv.payToken}`)).data.canPayOnline, false, "the payer is told before trying");
  const refused = await payLink(inv, { type: "card", token: "tok_visa" });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "stable_cannot_take_payments");
  const cash = await sb(ben, `/invoices/${inv.id}/payments`, { body: { channel: "offline", offlineKind: "cash", reference: "", amountCents: 2000, key: key() } });
  assert.equal(cash.status, 200, JSON.stringify(cash.data));
  assert.equal((await sb(ben, "/payouts", { body: { key: key() } })).data.code, "payouts_not_enabled");
  assert.deepEqual((await sb(ben, "/setup")).data.merchant.requirements, ["Confirm the owner's identity"]);
  await hook({ ...paused, id: "evt_m_2", state: { chargesEnabled: true, payoutsEnabled: true, requirements: [], payout: null } });
  assert.equal((await call(null, `/api/pay/${inv.payToken}`)).data.canPayOnline, true);
  assert.equal((await payLink(inv, { type: "card", token: "tok_visa" })).status, 200);
  await billingAlertsSettled();
  assert.equal(await count("select count(*)::int n from chat_alerts where user_id=$1 and chat_title in ('Payments are paused','Payments are switched on')", [ben]), 2);
});

test("going live: the interlock, test money stops counting, test plans end, stables set up again; never back to test", async () => {
  const settings = (await call(gus, "/api/admin/billing/summary")).data.settings;
  const put = (user, body) => call(user, "/api/admin/billing/settings", { method: "PUT", body: { ...settings, ...body } });
  assert.equal((await put(gus, { mode: "live" })).data.code, "no_live_provider", "the test processor can't go live");

  // The interlock: billing's mode and the processor's mode must agree, both ways.
  const inv = await invoice(25000);
  await db.query("update billing_settings set mode='live'");
  const mismatch = await payLink(inv, { type: "card", token: "tok_visa" });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.data.code, "billing_mode_mismatch");
  await db.query("update billing_settings set mode='test'");

  let readyOn = null;
  // A pretend real-money processor (everything else as the test processor).
  const fake = {
    ...testProvider,
    name: "fakepay",
    live: true,
    label: "Fakepay",
    payoutBankInStayblz: false,
    publicConfig: () => ({ provider: "fakepay", live: true, label: "Fakepay", publishableKey: "pk_live_fake", payoutBankInStayblz: false }),
    async saveMethod(input) {
      return testProvider.saveMethod({ ...input, hint: { expMonth: 12, expYear: 2034 } });
    },
    async createMerchant(input) {
      return { ref: "facct_" + input.stableId.slice(0, 8), state: { chargesEnabled: false, payoutsEnabled: false, requirements: ["Add a bank account"], payout: null } };
    },
    async onboardingLink() {
      return "https://processor.example/onboarding/abc";
    },
    async merchantStatus() {
      return { chargesEnabled: true, payoutsEnabled: true, requirements: [], payout: { bankName: "Fake Bank", last4: "6789" } };
    },
    async payout(input) {
      return { ok: true, providerRef: "fpo_" + input.idempotencyKey.slice(0, 12), arrivesOn: null };
    },
    // Like a real processor: it says itself when the stable can have the money ("not yet" until readyOn is set).
    async availableOn() {
      return readyOn;
    },
  };
  // Nothing may be half-way when the switch flips.
  const halfway = await payLink(inv, { type: "card", token: "tok_3ds" });
  assert.equal(halfway.status, 202);
  const other = await invoice(9000);
  provider.setPaymentProviderForTests(fake);
  try {
    assert.equal((await payLink(other, { type: "card", token: "tok_visa" })).data.code, "billing_mode_mismatch", "live keys + test mode: refused");
    assert.equal((await put(fay, { mode: "live" })).status, 403, "superadmin only");
    assert.equal((await put(gus, { mode: "live" })).data.code, "money_in_flight");
    provider.setPaymentProviderForTests(null);
    await call(null, `/api/pay/${inv.payToken}/payments/${halfway.data.payment.id}/check`, { body: { testAction: "fail" } });
    provider.setPaymentProviderForTests(fake);

    // Each bill says for itself whether it is a test one (the website prints "Test" and "No real money moved" from it),
    // the same on every page that shows it.
    const marks = async (i) => {
      const views = [await sb(ben, `/invoices/${i.id}`), await call(null, `/api/pay/${i.payToken}`)];
      for (const v of views) assert.equal(v.status, 200, JSON.stringify(v.data));
      return views.map((v) => v.data.invoice.test);
    };
    provider.setPaymentProviderForTests(null);
    const testPaid = await invoice(7000);
    assert.equal((await call(eve, `/api/pay/${testPaid.payToken}/pay`, { body: { key: key(), type: "card", token: "tok_visa" } })).status, 200);
    const cash = await invoice(6000);
    assert.equal((await sb(ben, `/invoices/${cash.id}/payments`, { body: { key: key(), channel: "offline", offlineKind: "cash", amountCents: 6000 } })).status, 200);
    for (const i of [testPaid, cash, inv]) assert.deepEqual(await marks(i), [true, true], "everything is a test while billing is in test mode");
    provider.setPaymentProviderForTests(fake);

    const testBalance = (await balance()).available;
    assert.ok(testBalance > 0);
    const live = await put(gus, { mode: "live" });
    assert.equal(live.status, 200, JSON.stringify(live.data));
    assert.ok(live.data.mode.plansEnded >= 1);
    assert.ok(live.data.mode.cardsRemoved >= 1);
    assert.equal(live.data.mode.stablesToSetUp, 1);

    // A bill paid with a test card stays a test one for good. One paid in cash, or not paid yet (its failed test attempt
    // doesn't count), is real from now on.
    assert.deepEqual(await marks(testPaid), [true, true]);
    assert.equal((await call(eve, `/api/billing/invoices/${testPaid.id}`)).data.invoice.test, true, "the payer's own page agrees");
    assert.deepEqual(await marks(cash), [false, false]);
    assert.deepEqual(await marks(inv), [false, false]);

    // Test money no longer counts: nothing to pay out, test plans ended, test cards gone.
    assert.equal((await balance()).available, 0);
    assert.equal((await db.query("select cancel_reason from billing_subscriptions where account_id=$1 order by created_at desc limit 1", [hal])).rows[0].cancel_reason, "test_mode_ended");
    const halView = (await call(hal, "/api/billing/overview")).data;
    assert.equal(halView.methods.length, 0);
    assert.ok(!halView.features.includes("tv.watch"));
    assert.equal(halView.processor.live, true);
    // The stable must finish the real processor's onboarding before card payments; cash still records.
    assert.equal((await payLink(inv, { type: "card", token: "tok_visa" })).data.code, "stable_cannot_take_payments");
    assert.equal((await sb(ben, "/payouts", { body: { key: key() } })).data.code, "payouts_not_enabled");
    const setup = (await sb(ben, "/setup")).data;
    assert.equal(setup.merchant.status, "pending");
    assert.equal(setup.processor.payoutBankInStayblz, false);
    assert.equal((await sb(eve, "/setup/onboarding", { body: {} })).status, 403);
    assert.equal((await sb(ben, "/setup/onboarding", { body: {} })).data.url, "https://processor.example/onboarding/abc");
    const refreshed = await sb(ben, "/setup/refresh", { body: {} });
    assert.equal(refreshed.data.chargesEnabled, true);

    const real = await payLink(inv, { type: "card", token: "tok_visa" });
    assert.equal(real.status, 200, JSON.stringify(real.data));
    const row = (await db.query("select provider, test from billing_payments where id=$1", [real.data.payment.id])).rows[0];
    assert.deepEqual(row, { provider: "fakepay", test: false });
    assert.equal(real.data.invoice.test, false, "a real receipt never says test");
    assert.deepEqual(await marks(inv), [false, false]);
    // Only real money in the balance, and only for payout once the processor says so.
    const net = 25000 - (await count("select fee_cents::int n from billing_payments where id=$1", [real.data.payment.id]));
    await billingAlertsSettled();
    let b = await balance();
    assert.deepEqual([b.available, b.pending, b.noDayYet, b.upcoming], [0, net, net, []], "the processor hasn't said when");
    assert.equal((await sb(ben, "/payouts", { body: { key: key() } })).data.code, "payout_too_small", "nothing to pay out yet");
    const askAgain = () => db.query("update billing_payments set available_check_after = now() where id=$1", [real.data.payment.id]);
    readyOn = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 3)).toISOString();
    assert.equal((await runBillingSweep()).payoutDates, 0, "asked a moment ago");
    await askAgain();
    assert.equal((await runBillingSweep()).payoutDates, 1);
    b = await balance();
    assert.deepEqual([b.available, b.pending, b.noDayYet, b.upcoming], [0, net, 0, [{ on: readyOn.slice(0, 10), amount: net }]], "the day is known");
    assert.equal((await sb(ben, "/payouts", { body: { amountCents: net, key: key() } })).data.code, "insufficient_balance", "not before that day");
    await db.query("update billing_payments set available_from = now() - interval '1 minute' where id=$1", [real.data.payment.id]);
    assert.equal((await balance()).available, net);
    const out = await sb(ben, "/payouts", { body: { key: key() } });
    assert.equal(out.data.payout.status, "paid");

    // Never back to test once real money moved.
    assert.equal((await put(gus, { mode: "test" })).data.code, "live_keys_in_use");
    provider.setPaymentProviderForTests(null);
    assert.equal((await put(gus, { mode: "test" })).data.code, "live_money_exists");
    assert.equal((await call(fay, "/api/admin/billing/processor")).data.modeMatches, false);
  } finally {
    provider.setPaymentProviderForTests(null);
  }
});
