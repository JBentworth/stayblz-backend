// Stayblz Billing, the payment rules of 2026-12-19 (202612290001_billing_payment_rules.sql): pausing payments, holding one
// stable, refunds within the balance, what a dispute does to a plan and to buying again, the balance check before a bank
// payment, bank accounts that bounced, bank payments on pay links, and who may see or change what.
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
const { runBillingSweep } = require("../dist/lib/billing/schedule");
const { billingAlertsSettled } = require("../dist/lib/billing/alerts");
const { billingSettings, featureAccess } = require("../dist/lib/billing/engine");
const { knownError } = require("../dist/lib/billing/errors");
const provider = require("../dist/lib/billing/provider");
const { signTestWebhook, TEST_SIGNATURE_HEADER, testProvider } = require("../dist/lib/billing/testProcessor");

const ann = "a1111111-1111-4111-8111-111111111111", // subscriber and seller
  ben = "b2222222-2222-4222-8222-222222222222", // stable owner
  eve = "e5555555-5555-4555-8555-555555555555", // client with an account
  fay = "f6666666-6666-4666-8666-666666666666", // admin
  gus = "a7777777-7777-4777-8777-777777777777", // superadmin
  hal = "a8888888-8888-4888-8888-888888888888"; // another subscriber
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
  // The real API finds a function's arguments by name; the test database by position. Both must fit.
  const inOrder = supabase.rpc;
  supabase.rpc = async (name, args = {}) => {
    const fn = (await db.query("select coalesce(proargnames, '{}') as names from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and proname=$1", [name])).rows;
    if (name.startsWith("billing_")) assert.ok(fn.some((f) => f.names.slice(0, Object.keys(args).length).join() === Object.keys(args).join()), `${name}(${Object.keys(args)}) doesn't match ${JSON.stringify(fn)}`);
    return inOrder(name, args);
  };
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
afterEach(() => provider.setPaymentProviderForTests(null));
after(async () => {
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
const admin = (user, path, opts = {}) => call(user, "/api/admin/billing" + path, opts);
const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
const count = async (sql, args = []) => (await one(sql, args)).n;
async function addCard(user, token = "tok_visa") {
  const r = await call(user, "/api/billing/methods", { body: { type: "card", token, holderName: "Test Person", expMonth: 12, expYear: 2034 } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.method.id;
}
async function addBank(user, token = "btok_ok") {
  const r = await call(user, "/api/billing/methods", { body: { type: "bank", token, holderName: "Test Person" } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.method.id;
}
async function invoice(cents, { email = "", ...extra } = {}) {
  const c = await sb(ben, "/clients", { body: { name: "Client " + key().slice(0, 6), email } });
  // (one client per email: use it again)
  const clientId = c.status === 201 ? c.data.client.id : (await one("select id from billing_clients where lower(email)=lower($1)", [email])).id;
  const draft = await sb(ben, "/invoices", { body: { clientId, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: cents }], ...extra } });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const sent = await sb(ben, `/invoices/${draft.data.invoice.id}/send`, { body: {} });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  return sent.data.invoice;
}
const payLink = (inv, body, user = null) => call(user, `/api/pay/${inv.payToken}/pay`, { body: { key: key(), ...body } });
const balance = async () => (await sb(ben, "/payouts")).data.balance;
function hook(event) {
  const raw = JSON.stringify(event);
  return call(null, "/api/billing/webhook/test", { raw, headers: { [TEST_SIGNATURE_HEADER]: signTestWebhook(raw, WEBHOOK_SECRET) } });
}
let events = 0;
/** A dispute event on a payment (a new event id each time). */
async function dispute(paymentId, disputeRef, extra = {}) {
  const { provider_ref: paymentRef, amount_cents: amountCents } = await one("select provider_ref, amount_cents::int from billing_payments where id=$1", [paymentId]);
  const r = await hook({ id: `evt_rule_${++events}`, kind: "dispute", paymentRef, disputeRef, status: "needs_response", reason: "fraudulent", amountCents, feeCents: 1500, respondBy: "2027-01-20T00:00:00Z", fundsWithdrawn: true, fundsReturned: false, feeReturned: false, ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await billingAlertsSettled();
}
const alertsTo = async (user, title) => (await db.query("select body from chat_alerts where user_id=$1 and chat_title=$2 order by created_at", [user, title])).rows.map((r) => r.body);
const features = async (user) => (await call(user, "/api/billing/overview")).data.features;
const plan = (user) => one("select id, status, cancel_at_period_end, cancel_reason, current_period_end from billing_subscriptions where account_id=$1 order by created_at desc limit 1", [user]);
const subscribeTv = (user, methodId) => call(user, "/api/billing/subscriptions", { body: { planId: "tv_monthly", methodId, key: key() } });

/* ====================================================================================================== */

test("every refusal the database can give has its own words, and no code hides inside another", async () => {
  for (const code of ["billing_paused", "stable_on_hold", "payouts_held", "buying_blocked", "method_blocked", "refund_over_balance", "stable_not_found"]) {
    const e = knownError(code);
    assert.equal(e.code, code);
    assert.ok(e.status >= 400 && e.status < 500 && e.message.length > 20);
  }
  assert.match(knownError("refund_over_balance").message, /next payment/, "no amount given: no made-up number");
});

test("pausing everything: superadmins only; nothing new is charged, cash and refunds work, and no plan ends over it", async () => {
  const card = await addCard(ann);
  const sub = await subscribeTv(ann, card);
  assert.equal(sub.status, 201, JSON.stringify(sub.data));
  const before = await invoice(10000);
  const paidBefore = await payLink(before, { type: "card", token: "tok_visa" });
  assert.equal(paidBefore.status, 200);
  const inv = await invoice(20000);

  assert.equal((await admin(ann, "/pause", { body: { paused: true } })).status, 403);
  assert.equal((await admin(fay, "/pause", { body: { paused: true } })).data.code, "superadmin_only");
  assert.equal((await admin(gus, "/pause", { body: {} })).status, 400, "a switch must be said out loud");
  const on = await admin(gus, "/pause", { body: { paused: true, note: "Checking something with Stripe" } });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal(on.data.changed, true);
  assert.equal((await admin(fay, "/summary")).data.settings.paused, true, "every admin can see it");

  const view = await call(null, `/api/pay/${inv.payToken}`);
  assert.deepEqual([view.data.canPayOnline, view.data.paymentsPaused], [false, true]);
  const refused = await payLink(inv, { type: "card", token: "tok_visa" });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "billing_paused");
  assert.match(refused.data.error, /Nothing was charged/);
  const halCard = await addCard(hal);
  assert.equal((await subscribeTv(hal, halCard)).data.code, "billing_paused");
  assert.equal(await count("select count(*)::int n from billing_subscriptions where account_id=$1", [hal]), 0, "nothing half-made");
  assert.equal((await call(ann, "/api/billing/overview")).data.paymentsPaused, true);
  // Cash still records, and refunds still go out.
  assert.equal((await sb(ben, `/invoices/${inv.id}/payments`, { body: { key: key(), channel: "offline", offlineKind: "cash", amountCents: 5000 } })).status, 200);
  assert.equal((await sb(ben, `/payments/${paidBefore.data.payment.id}/refund`, { body: { reason: "other", amountCents: 1000, key: key() } })).status, 200);

  // A renewal falls due during the pause: not charged, not failed, and the plan keeps working.
  await db.query("update billing_subscriptions set anchor_at = anchor_at - (current_period_end - now()), current_period_end = now() where account_id=$1", [ann]);
  let report = await runBillingSweep();
  assert.deepEqual([report.renewalsOpened, report.collected, report.failed, report.ended], [0, 0, 0, 0]);
  assert.equal((await plan(ann)).status, "active");
  assert.deepEqual(await features(ann), ["tv.watch"]);

  // Back on: the renewal that waited is charged once.
  assert.equal((await admin(gus, "/pause", { body: { paused: false } })).data.paused, false);
  report = await runBillingSweep();
  assert.deepEqual([report.renewalsOpened, report.collected], [1, 1]);
  assert.equal((await plan(ann)).status, "active");
  assert.equal((await payLink(inv, { type: "card", token: "tok_visa" })).status, 200);
  const log = (await db.query("select event, actor_id from billing_events where event in ('billing.paused','billing.resumed') order by id")).rows;
  assert.deepEqual(log, [{ event: "billing.paused", actor_id: gus }, { event: "billing.resumed", actor_id: gus }]);
});

test("a renewal opened just before a pause isn't collected for a plan its owner then cancels", async () => {
  const card = await addCard(hal);
  assert.equal((await subscribeTv(hal, card)).status, 201);
  const sub = await plan(hal);
  await db.query("update billing_subscriptions set anchor_at = anchor_at - (current_period_end - now()), current_period_end = now() where id=$1", [sub.id]);
  await db.query("select public.billing_cycle(50)");
  const open = await one("select id from billing_invoices where subscription_id=$1 and status='open'", [sub.id]);
  assert.ok(open);
  await admin(gus, "/pause", { body: { paused: true } });
  assert.equal((await call(hal, `/api/billing/subscriptions/${sub.id}/cancel`, { body: {} })).status, 200);
  await runBillingSweep();
  assert.equal((await plan(hal)).status, "canceled", "what was cancelled still ends during a pause");
  await admin(gus, "/pause", { body: { paused: false } });
  await runBillingSweep();
  const inv = await one("select status, amount_paid_cents::int as paid from billing_invoices where id=$1", [open.id]);
  assert.deepEqual(inv, { status: "void", paid: 0 });
});

test("a cancelled plan waits for a renewal payment that is under way: once paid, the person has that period", async () => {
  const bank = await addBank(hal);
  const sub = await subscribeTv(hal, bank);
  assert.equal(sub.status, 201, JSON.stringify(sub.data));
  await runBillingSweep(); // the first bank payment clears
  const before = await plan(hal);
  assert.equal(before.status, "active");
  await db.query("update billing_subscriptions set anchor_at = anchor_at - (current_period_end - now()), current_period_end = now() where id=$1", [before.id]);
  await db.query("update billing_settings set bank_settle_minutes = 60");
  try {
    await runBillingSweep(); // the renewal's bank payment starts
    assert.equal(await count("select count(*)::int n from billing_payments p join billing_invoices i on i.id=p.invoice_id where i.subscription_id=$1 and p.status='processing'", [before.id]), 1);
    assert.equal((await call(hal, `/api/billing/subscriptions/${before.id}/cancel`, { body: {} })).status, 200);
    await runBillingSweep();
    assert.equal((await plan(hal)).status, "active", "not ended while the bank is still paying");
    await db.query("update billing_payments set settles_at = now() - interval '1 minute' where status='processing'");
    await runBillingSweep();
  } finally {
    await db.query("update billing_settings set bank_settle_minutes = 0");
  }
  const after = await plan(hal);
  assert.equal(after.status, "active");
  assert.equal(after.cancel_at_period_end, true);
  assert.ok(new Date(after.current_period_end) > new Date(Date.now() + 20 * 86_400_000), "paid through the new period");
});

test("holding one stable: superadmins only, with a reason its owner sees; the hold is on payments, payouts or both", async () => {
  const inv = await invoice(30000);
  const hold = (user, body) => admin(user, `/stables/${stable}/hold`, { body });
  assert.equal((await hold(fay, { payments: true, payouts: true, note: "Check" })).data.code, "superadmin_only");
  assert.equal((await hold(gus, { payments: true, payouts: true })).status, 400, "a reason is needed");
  assert.equal((await hold(gus, { payments: true, note: "Check" })).status, 400, "both switches must be said");
  assert.equal((await admin(gus, `/stables/${randomUUID()}/hold`, { body: { payments: true, payouts: true, note: "Check" } })).status, 404);
  const held = await hold(gus, { payments: true, payouts: true, note: "We're checking some bank details" });
  assert.equal(held.status, 200, JSON.stringify(held.data));

  const view = await call(null, `/api/pay/${inv.payToken}`);
  assert.deepEqual([view.data.canPayOnline, view.data.paymentsPaused], [false, true]);
  assert.equal((await payLink(inv, { type: "card", token: "tok_visa" })).data.code, "stable_on_hold");
  assert.equal((await sb(ben, `/invoices/${inv.id}/payments`, { body: { key: key(), channel: "keyed", token: "tok_visa" } })).data.code, "stable_on_hold");
  const payouts = await sb(ben, "/payouts");
  assert.deepEqual([payouts.data.held, payouts.data.holdNote], [true, "We're checking some bank details"]);
  assert.ok(payouts.data.balance.available >= 100);
  assert.equal((await sb(ben, "/payouts", { body: { key: key() } })).data.code, "payouts_held");
  // Stayblz's own sales go on: the hold is for this stable only.
  assert.equal((await call(ann, "/api/billing/overview")).data.paymentsPaused, false);

  const list = (await admin(fay, "/stables?q=bish")).data.stables;
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].name, list[0].paymentsPaused, list[0].payoutsHeld, list[0].note], ["Bishop Racing", true, true, "We're checking some bank details"]);
  assert.ok(!JSON.stringify(list).includes("ref"), "no processor ids");
  assert.deepEqual((await admin(fay, "/stables?q=nobody")).data.stables, []);

  // Payments back on, payouts still held.
  await hold(gus, { payments: false, payouts: true, note: "We're checking some bank details" });
  assert.equal((await payLink(inv, { type: "card", token: "tok_visa" })).status, 200);
  assert.equal((await sb(ben, "/payouts", { body: { key: key() } })).data.code, "payouts_held");
  await hold(gus, { payments: false, payouts: false });
  assert.deepEqual([(await sb(ben, "/payouts")).data.held, (await sb(ben, "/payouts")).data.holdNote], [false, ""]);
  assert.equal((await sb(ben, "/payouts", { body: { key: key() } })).data.payout.status, "paid");
  await billingAlertsSettled();
  const titles = (await db.query("select chat_title from chat_alerts where user_id=$1 and chat_title in ('Payments are paused','Payments are back on','Payouts are on hold','Payouts are back on') order by created_at, chat_title", [ben])).rows.map((r) => r.chat_title);
  assert.deepEqual(titles.sort(), ["Payments are back on", "Payments are paused", "Payouts are back on", "Payouts are on hold"], "told once per change");
  assert.match((await alertsTo(ben, "Payouts are on hold"))[0], /Reason: We're checking some bank details\./);
});

test("a refund can't be more than the stable's balance, except by Stayblz's fee on that payment", async () => {
  await sb(ben, "/payouts", { body: { key: key() } }); // start from an empty balance
  assert.equal((await balance()).available, 0);
  const pay = await payLink(await invoice(10000), { type: "card", token: "tok_visa" });
  const fee = await count("select fee_cents::int n from billing_payments where id=$1", [pay.data.payment.id]);
  const refund = (paymentId, amountCents) => sb(ben, `/payments/${paymentId}/refund`, { body: { reason: "other", key: key(), ...(amountCents ? { amountCents } : {}) } });
  // The whole payment can be refunded although the balance is short by the fee; the fee comes out of the next payment.
  assert.equal((await refund(pay.data.payment.id)).status, 200);
  assert.equal((await balance()).available, -fee);
  const next = await payLink(await invoice(5000), { type: "card", token: "tok_visa" });
  const nextFee = await count("select fee_cents::int n from billing_payments where id=$1", [next.data.payment.id]);
  assert.equal((await balance()).available, 5000 - nextFee - fee);

  // Paid out already: the refund would come from money the stable no longer has here.
  assert.equal((await sb(ben, "/payouts", { body: { key: key() } })).status, 200);
  const no = await refund(next.data.payment.id);
  assert.equal(no.status, 409);
  assert.equal(no.data.code, "refund_over_balance");
  assert.equal(no.data.maxRefundCents, nextFee);
  assert.match(no.data.error, new RegExp(`most you can refund now is \\$${(nextFee / 100).toFixed(2).replace(".", "\\.")}`));
  assert.equal(await count("select count(*)::int n from billing_refunds where payment_id=$1", [next.data.payment.id]), 0, "nothing recorded");
  assert.equal((await refund(next.data.payment.id, nextFee)).status, 200, "up to the limit works");
  // Cash the stable took itself never passed through Stayblz: no limit.
  const cashInv = await invoice(9000);
  const cash = await sb(ben, `/invoices/${cashInv.id}/payments`, { body: { key: key(), channel: "offline", offlineKind: "cash", amountCents: 9000 } });
  assert.equal((await refund(cash.data.payment.id)).status, 200);
  // New money lifts the limit.
  await payLink(await invoice(50000), { type: "card", token: "tok_visa" });
  assert.equal((await refund(next.data.payment.id)).status, 200);
});

test("a disputed plan payment: the plan stays on without renewing, nothing new can be bought; lost: it ends; any admin can allow buying again", async () => {
  const p = await one("select p.id from billing_payments p join billing_invoices i on i.id=p.invoice_id where p.account_id=$1 and i.kind='subscription' and p.status='succeeded' order by p.created_at desc limit 1", [ann]);
  const card = (await one("select id from billing_methods where account_id=$1 and status='active' limit 1", [ann])).id;
  await dispute(p.id, "dp_plan");
  let sub = await plan(ann);
  assert.deepEqual([sub.status, sub.cancel_at_period_end, sub.cancel_reason], ["active", true, "disputed"]);
  assert.deepEqual(await features(ann), ["tv.watch"], "what was paid for stays until the period ends");
  const told = await alertsTo(ann, "Your payment was disputed");
  assert.equal(told.length, 1);
  assert.match(told[0], /stays on until \w+ \d+ and won't renew/);
  assert.match((await alertsTo(gus, "A payment was disputed"))[0], /can't buy from Stayblz until an admin allows it/);

  // Not renewed, not resumed, nothing new.
  const overview = (await call(ann, "/api/billing/overview")).data;
  assert.equal(overview.buyingBlocked, true);
  assert.equal((await call(ann, `/api/billing/subscriptions/${sub.id}/resume`, { body: {} })).data.code, "buying_blocked");
  const listing = await call(ann, "/api/marketplace/listings", { body: { breed: "thoroughbred", discipline: "flat-racing", type: "racehorse", gender: "mare", color: "bay", age: 4, heightIn: 64, location: "Lexington, Kentucky", price: 25000, name: "Blocked Mare" } });
  assert.equal(listing.status, 201, JSON.stringify(listing.data));
  const buy = () => call(ann, "/api/billing/purchases", { body: { productId: "listing_feature_7", listingId: listing.data.listing.id, methodId: card, key: key() } });
  assert.equal((await buy()).data.code, "buying_blocked");
  assert.equal(await count("select count(*)::int n from billing_invoices where account_id=$1 and kind='purchase'", [ann]), 0, "no bill left behind");
  // Their stable's bills are not affected.
  assert.equal((await payLink(await invoice(1500), { methodId: card }, ann)).status, 200);

  // Lost: the plan ends at once.
  await dispute(p.id, "dp_plan", { status: "under_review" });
  await dispute(p.id, "dp_plan", { status: "lost" });
  sub = await plan(ann);
  assert.deepEqual([sub.status, sub.cancel_reason], ["canceled", "disputed"]);
  assert.deepEqual(await features(ann), []);
  assert.equal((await alertsTo(ann, "Your disputed payment was returned")).length, 1);
  await dispute(p.id, "dp_plan", { status: "lost" });
  assert.equal((await alertsTo(ann, "Your disputed payment was returned")).length, 1, "the same news again says nothing");
  assert.equal((await subscribeTv(ann, card)).data.code, "buying_blocked");

  // Any admin sees who is blocked and why, and can allow it with one request.
  assert.equal((await admin(ann, "/blocked-buyers")).status, 403);
  assert.equal((await admin(ann, `/blocked-buyers/${ann}/allow`, { body: {} })).status, 403);
  const blocked = (await admin(fay, "/blocked-buyers")).data.people;
  assert.equal(blocked.length, 1);
  assert.deepEqual([blocked[0].accountId, blocked[0].email, blocked[0].name], [ann, "ann@example.test", "Ann Archer"]);
  assert.deepEqual([blocked[0].disputes.length, blocked[0].disputes[0].status, blocked[0].disputes[0].amount], [1, "lost", 1200]);
  assert.equal((await admin(fay, `/blocked-buyers/${ann}/allow`, { body: {} })).data.cleared, 1);
  assert.equal((await admin(gus, `/blocked-buyers/${ann}/allow`, { body: {} })).data.cleared, 0, "two admins at once is fine");
  assert.deepEqual((await admin(fay, "/blocked-buyers")).data.people, []);
  assert.equal((await one("select actor_id from billing_events where event='buying.allowed' and account_id=$1", [ann])).actor_id, fay, "who allowed it is on record");
  await billingAlertsSettled();
  assert.equal((await alertsTo(ann, "You can buy from Stayblz again")).length, 1);
  assert.equal((await subscribeTv(ann, card)).status, 201);
  assert.equal((await buy()).status, 201);
});

test("a dispute that is won: buying opens again and the plan can be kept", async () => {
  const p = await one("select p.id from billing_payments p join billing_invoices i on i.id=p.invoice_id where p.account_id=$1 and i.kind='subscription' and p.status='succeeded' order by p.created_at desc limit 1", [ann]);
  await dispute(p.id, "dp_won");
  const sub = await plan(ann);
  assert.equal(sub.cancel_reason, "disputed");
  // An admin may allow it while the bank is still deciding; a later loss blocks again.
  assert.equal((await admin(fay, `/blocked-buyers/${ann}/allow`, { body: {} })).data.cleared, 1);
  assert.equal((await call(ann, "/api/billing/overview")).data.buyingBlocked, false);
  await dispute(p.id, "dp_won", { status: "won", fundsReturned: true });
  assert.equal((await call(ann, `/api/billing/subscriptions/${sub.id}/resume`, { body: {} })).status, 200);
  const kept = await plan(ann);
  assert.deepEqual([kept.status, kept.cancel_at_period_end, kept.cancel_reason], ["active", false, null]);
  assert.match((await alertsTo(ann, "Your dispute is settled"))[0], /You can buy from Stayblz again/);
});

test("one of two disputes is won: the person isn't told they can buy again while the other one is open", async () => {
  const paid = (await db.query("select p.id from billing_payments p join billing_invoices i on i.id=p.invoice_id where p.account_id=$1 and i.issuer='stayblz' and p.status='succeeded' order by p.created_at desc limit 2", [ann])).rows;
  assert.equal(paid.length, 2);
  await dispute(paid[0].id, "dp_first");
  await dispute(paid[1].id, "dp_second");
  await dispute(paid[0].id, "dp_first", { status: "won", fundsReturned: true });
  const told = (await alertsTo(ann, "Your dispute is settled")).at(-1);
  assert.match(told, /To buy from Stayblz again, contact Stayblz support/);
  assert.doesNotMatch(told, /You can buy/);
  assert.equal((await call(ann, "/api/billing/overview")).data.buyingBlocked, true);
  await dispute(paid[1].id, "dp_second", { status: "won", fundsReturned: true });
  assert.match((await alertsTo(ann, "Your dispute is settled")).at(-1), /You can buy from Stayblz again/);
  const sub = await plan(ann);
  if (sub.cancel_at_period_end) assert.equal((await call(ann, `/api/billing/subscriptions/${sub.id}/resume`, { body: {} })).status, 200);
});

test("a featured spot lost to a dispute: only the days that purchase bought are taken back", async () => {
  const { listing, until, first, second } = await (async () => {
    const card = (await one("select id from billing_methods where account_id=$1 and status='active' limit 1", [ann])).id;
    const l = (await one("select id from marketplace_listings order by created_at desc limit 1")).id;
    await db.query("update marketplace_listings set featured_until = null where id=$1", [l]);
    const buy = () => call(ann, "/api/billing/purchases", { body: { productId: "listing_feature_7", listingId: l, methodId: card, key: key() } });
    const a = await buy(), b = await buy();
    assert.equal(b.status, 201, JSON.stringify(b.data));
    return { listing: l, first: a.data.payment.id, second: b.data.payment.id, until: async () => (new Date((await one("select featured_until from marketplace_listings where id=$1", [l])).featured_until) - Date.now()) / 86_400_000 };
  })();
  assert.ok((await until()) > 13.9);
  const periods = (await db.query("select period_start, period_end from billing_invoices where target->>'listingId'=$1 and status='paid' order by period_start desc limit 2", [listing])).rows;
  assert.equal(new Date(periods[0].period_start).getTime(), new Date(periods[1].period_end).getTime(), "the second one starts when the first ends");
  await dispute(second, "dp_feature");
  assert.ok((await until()) > 13.9, "an open dispute takes nothing back yet");
  await dispute(second, "dp_feature", { status: "lost" });
  assert.ok(Math.abs((await until()) - 7) < 0.1, "the first purchase's week stays");
  assert.match((await alertsTo(ann, "Your disputed payment was returned")).at(-1), /rest of your featured days has ended/);
  await dispute(second, "dp_feature", { status: "lost" });
  assert.ok(Math.abs((await until()) - 7) < 0.1, "taken back once");
  await dispute(first, "dp_feature_1", { status: "lost" });
  assert.ok((await until()) < 0.1, "nothing left");
  await admin(fay, `/blocked-buyers/${ann}/allow`, { body: {} });
});

test("bank payments: checked before anything is charged; not enough money or no answer from the bank = use a card", async () => {
  const inv = await invoice(12000);
  const low = await payLink(inv, { type: "bank", token: "btok_low_balance" });
  assert.equal(low.status, 402);
  assert.equal(low.data.code, "insufficient_funds");
  assert.match(low.data.error, /nothing was charged\. Use a card instead/);
  assert.equal((await payLink(inv, { type: "bank", token: "btok_private" })).data.code, "balance_unavailable");
  assert.equal(await count("select count(*)::int n from billing_payments where invoice_id=$1", [inv.id]), 0, "nothing was started");

  // The check asks about what's due, plus what's still on its way out of the same account.
  const bank = await addBank(eve);
  const asked = [];
  let answer = { ok: true };
  const checking = {
    ...testProvider,
    async checkFunds(input) {
      asked.push(input.amountCents);
      if (answer === "down") throw new Error("network down");
      return answer;
    },
  };
  provider.setPaymentProviderForTests(checking);
  const first = await invoice(40000, { email: "eve@example.test" });
  const second = await invoice(7000, { email: "eve@example.test" });
  const pay = (i, k = key()) => call(eve, `/api/billing/invoices/${i.id}/pay`, { body: { methodId: bank, key: k } });
  const k = key();
  assert.equal((await pay(first, k)).data.payment.status, "processing");
  assert.equal((await pay(first, k)).data.payment.status, "processing", "the same request again");
  assert.equal((await pay(first)).status, 409, "already being paid");
  assert.deepEqual(asked, [40000], "asked once: not for a repeat, nor for a bill that's being paid");
  answer = "down";
  const down = await pay(second);
  assert.equal(down.status, 503);
  assert.match(down.data.error, /nothing was charged/);
  answer = { ok: true };
  assert.equal((await pay(second)).data.payment.status, "processing");
  assert.deepEqual(asked, [40000, 47000, 47000]);
  // Paused: the bank isn't asked at all.
  const third = await invoice(3000, { email: "eve@example.test" });
  await admin(gus, "/pause", { body: { paused: true } });
  assert.equal((await pay(third)).data.code, "billing_paused");
  await admin(gus, "/pause", { body: { paused: false } });
  assert.equal(asked.length, 3);
  await runBillingSweep();
});

test("a bank account that bounces, or that the bank has closed, can't be used again until a working one is connected", async () => {
  const bank = await addBank(eve, "btok_insufficient");
  const inv = await invoice(8000, { email: "eve@example.test" });
  const pay = (methodId) => call(eve, `/api/billing/invoices/${inv.id}/pay`, { body: { methodId, key: key() } });
  assert.equal((await pay(bank)).data.payment.status, "processing", "there was enough when it was checked");
  await runBillingSweep();
  const row = await one("select blocked_at is not null as blocked, blocked_reason from billing_methods where id=$1", [bank]);
  assert.deepEqual(row, { blocked: true, blocked_reason: "insufficient_funds" });
  const refused = await pay(bank);
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "method_blocked");
  const overview = (await call(eve, "/api/billing/overview")).data;
  assert.equal(overview.methods.find((m) => m.id === bank).blocked, true, "still listed, so the person sees why");
  assert.equal(overview.paymentMethodCount, overview.methods.filter((m) => !m.blocked).length);
  assert.equal((await call(eve, "/api/billing/autopay", { method: "PUT", body: { stableId: stable, methodId: bank } })).data.code, "method_blocked");
  assert.equal((await call(eve, `/api/billing/methods/${bank}/default`, { body: {} })).data.code, "method_blocked");
  assert.equal((await call(eve, `/api/billing/methods/${bank}/remove`, { body: {} })).status, 200, "it can be removed");
  // The processor already knows the account is closed: found out before charging, and marked.
  const closed = await addBank(eve);
  provider.setPaymentProviderForTests({ ...testProvider, checkFunds: async () => ({ ok: false, code: "account_closed", message: "This bank account is closed." }) });
  assert.equal((await pay(closed)).status, 402);
  assert.equal((await one("select blocked_reason from billing_methods where id=$1", [closed])).blocked_reason, "account_closed");
  provider.setPaymentProviderForTests(null);
  assert.equal((await pay(await addBank(eve))).data.payment.status, "processing", "a working account is fine");
  await runBillingSweep();
});

test("autopay from a bank account without enough money: a failed try with the usual retries, never a bounce", async () => {
  const bank = await addBank(eve, "btok_low_balance");
  assert.equal((await call(eve, "/api/billing/autopay", { method: "PUT", body: { stableId: stable, methodId: bank } })).status, 200);
  const inv = await invoice(6000, { email: "eve@example.test", dueOn: new Date().toISOString().slice(0, 10) });
  await db.query("update billing_invoices set account_id=$2 where id=$1", [inv.id, eve]);
  await db.query("update billing_invoices set auto_collect=true, next_attempt_at=now() where id=$1", [inv.id]);
  const report = await runBillingSweep();
  assert.ok(report.failed >= 1);
  const row = await one("select status, attempts, auto_collect from billing_invoices where id=$1", [inv.id]);
  assert.deepEqual(row, { status: "open", attempts: 1, auto_collect: true });
  assert.equal(await count("select count(*)::int n from billing_payments where invoice_id=$1", [inv.id]), 0);
  await billingAlertsSettled();
  assert.match((await alertsTo(eve, "Autopay didn't go through")).at(-1), /wasn't enough money/);
  await call(eve, "/api/billing/autopay/remove", { body: { stableId: stable } });
});

test("paying by bank on a pay link: the bank window belongs to that bill, and nothing about it comes back to the page", async () => {
  const inv = await invoice(15000);
  const other = await invoice(15000, { allowBank: false });
  const charged = [];
  const guests = [];
  provider.setPaymentProviderForTests({
    ...testProvider,
    async startGuestSetup(input) {
      guests.push(input);
      return { clientSecret: "seti_secret_for_" + input.guestOf };
    },
    async describe(input) {
      const d = await testProvider.describe(input);
      return d && input.type === "bank" ? (input.guestOf === inv.id ? { ...d, customerRef: "cus_guest_1" } : null) : d;
    },
    async charge(request) {
      charged.push(request);
      return testProvider.charge(request);
    },
  });
  const start = (i, body) => call(null, `/api/pay/${i.payToken}/bank`, { body });
  assert.equal((await start(inv, { name: "Gail Guest" })).status, 400, "the bank authorization needs an email");
  assert.equal((await start(inv, { name: "", email: "gail@example.test" })).status, 400);
  assert.equal((await start({ payToken: "0".repeat(64) }, { name: "Gail Guest", email: "gail@example.test" })).status, 404);
  assert.equal((await start(other, { name: "Gail Guest", email: "gail@example.test" })).data.code, "method_not_accepted");
  const ok = await start(inv, { name: "Gail Guest", email: "Gail@Example.test" });
  assert.deepEqual([ok.status, ok.data], [200, { clientSecret: "seti_secret_for_" + inv.id }]);
  assert.deepEqual(guests, [{ guestOf: inv.id, email: "gail@example.test", name: "Gail Guest" }]);
  assert.equal((await payLink(inv, { type: "bank", token: "btok_ok", email: "not an email" })).status, 400);
  const paid = await payLink(inv, { type: "bank", token: "btok_ok", email: "gail@example.test" });
  assert.equal(paid.data.payment.status, "processing", JSON.stringify(paid.data));
  assert.deepEqual([charged[0].customerRef, charged[0].receiptEmail], ["cus_guest_1", "gail@example.test"]);
  const everywhere = JSON.stringify([paid.data, (await call(null, `/api/pay/${inv.payToken}`)).data, (await sb(ben, `/invoices/${inv.id}`)).data, (await sb(ben, "/payments")).data]);
  for (const secret of ["cus_guest_1", "gail@example.test", "btok_ok"]) assert.ok(!everywhere.includes(secret), `${secret} stays on the server`);
  await runBillingSweep();
  assert.equal((await start(inv, { name: "Gail Guest", email: "gail@example.test" })).data.code, "invoice_not_payable");
  // A low limit of its own: each bank window costs money.
  let last;
  for (let i = 0; i < 6; i++) last = await start(other, { name: "Gail Guest", email: "gail@example.test" });
  assert.equal(last.status, 429);
});

test("a retry key only answers the person it was made for, and the answer never carries the processor's ids", async () => {
  const card = await addCard(eve);
  const inv = await invoice(2500, { email: "eve@example.test" });
  const k = key();
  const paid = await call(eve, `/api/billing/invoices/${inv.id}/pay`, { body: { methodId: card, key: k } });
  assert.equal(paid.status, 200);
  const replay = await call(eve, `/api/pay/${inv.payToken}/pay`, { body: { methodId: card, key: k } });
  assert.equal(replay.status, 200);
  assert.ok(!("charge" in replay.data) && !JSON.stringify(replay.data).includes("tok_visa"));
  const someone = await call(null, `/api/pay/${inv.payToken}/pay`, { body: { type: "card", token: "tok_visa", key: k } });
  assert.equal(someone.status, 409);
  assert.equal(someone.data.code, "idempotency_conflict");
  // A declined try doesn't put the bill into someone else's account.
  const stranger = await invoice(2600);
  const declined = await call(ann, `/api/pay/${stranger.payToken}/pay`, { body: { type: "card", token: "tok_insufficient", key: key() } });
  assert.equal(declined.status, 402);
  assert.equal((await one("select account_id from billing_invoices where id=$1", [stranger.id])).account_id, null);
});

test("a paid bill stays on its pay link for 90 days", async () => {
  const inv = await invoice(1200);
  await payLink(inv, { type: "card", token: "tok_visa" });
  await db.query("update billing_invoices set paid_at = now() - interval '89 days' where id=$1", [inv.id]);
  assert.equal((await call(null, `/api/pay/${inv.payToken}`)).status, 200);
  await db.query("update billing_invoices set paid_at = now() - interval '91 days' where id=$1", [inv.id]);
  assert.equal((await call(null, `/api/pay/${inv.payToken}`)).status, 404);
  assert.equal((await sb(ben, `/invoices/${inv.id}`)).status, 200, "the stable still has it");
});

test("removing a card: the plan moves to one that can pay, never to a blocked bank account", async () => {
  const card = await addCard(hal, "tok_mastercard");
  const sub = await plan(hal);
  await db.query("update billing_subscriptions set method_id=$2 where id=$1", [sub.id, card]);
  await db.query("update billing_methods set status='removed' where account_id=$1 and id<>$2", [hal, card]);
  const bank = await addBank(hal);
  await db.query("update billing_methods set blocked_at=now(), blocked_reason='insufficient_funds' where id=$1", [bank]);
  const no = await call(hal, `/api/billing/methods/${card}/remove`, { body: {} });
  assert.equal(no.data.code, "method_in_use");
  assert.equal((await call(hal, `/api/billing/subscriptions/${sub.id}/change`, { body: { methodId: bank } })).data.code, "method_blocked");
  const good = await addCard(hal, "tok_amex");
  const yes = await call(hal, `/api/billing/methods/${card}/remove`, { body: {} });
  assert.deepEqual([yes.status, yes.data.movedTo], [200, good]);
});

test("the invoice export has every issued invoice, not only the newest 200", async () => {
  const { id: sample } = await one("select id from billing_invoices where stable_id=$1 and status='open' limit 1", [stable]);
  const cols = (await db.query("select string_agg(quote_ident(column_name), ',') as c from information_schema.columns where table_schema='public' and table_name='billing_invoices' and column_name not in ('id','number','pay_token')")).rows[0].c;
  await db.query(`insert into billing_invoices (number, ${cols}) select 'BULK-' || g, ${cols} from billing_invoices, generate_series(1, 230) g where id='${sample}'`);
  const all = await sb(ben, "/export.csv?kind=invoices");
  assert.equal(all.status, 200);
  assert.equal(all.data.split("\r\n").filter((l) => l.startsWith("BULK-")).length, 230);
  const none = await sb(ben, "/export.csv?kind=invoices&to=2020-01-01");
  assert.equal(none.data.trim().split("\r\n").length, 1, "dates still filter");
  await db.query("delete from billing_invoices where number like 'BULK-%'");
});

test("guessing discount codes is slowed down", async () => {
  let last;
  for (let i = 0; i < 21; i++) last = await call(hal, "/api/billing/coupons/check", { body: { code: "GUESS" + i, planId: "tv_monthly" } });
  assert.equal(last.status, 429);
});

test("when the database can't be reached, billing keeps its last known settings and answers instead of guessing", async () => {
  await db.query("update billing_settings set enforce_paywalls = true");
  const annUser = { id: ann, role: "member" }, newcomer = { id: randomUUID(), role: "member" };
  assert.equal((await billingSettings()).enforcePaywalls, true);
  assert.equal((await featureAccess({ id: eve, role: "member" }, "tv.watch")).allowed, false);
  assert.equal((await featureAccess(annUser, "tv.watch")).allowed, true);
  const { from, rpc } = supabase;
  const down = { data: null, error: { message: "connection refused" } };
  supabase.from = () => new Proxy({}, { get: (_t, name) => (name === "then" ? (resolve) => resolve(down) : () => supabase.from()) });
  supabase.rpc = async () => down;
  try {
    assert.equal((await billingSettings()).enforcePaywalls, true, "not back to the defaults");
    assert.equal((await featureAccess({ id: eve, role: "member" }, "tv.watch")).allowed, false, "no pass a minute ago: still no pass");
    assert.equal((await featureAccess(annUser, "tv.watch")).allowed, true);
    assert.equal((await featureAccess(newcomer, "tv.watch")).reason, "unavailable", "never asked before: not locked out");
  } finally {
    supabase.from = from;
    supabase.rpc = rpc;
    await db.query("update billing_settings set enforce_paywalls = false");
  }
});

test("going live ends featured days bought with test money", async () => {
  const card = (await one("select id from billing_methods where account_id=$1 and status='active' and type='card' limit 1", [ann])).id;
  const l = (await one("select id from marketplace_listings order by created_at desc limit 1")).id;
  const bought = await call(ann, "/api/billing/purchases", { body: { productId: "listing_feature_7", listingId: l, methodId: card, key: key() } });
  assert.equal(bought.status, 201, JSON.stringify(bought.data));
  assert.equal((await one("select featured_until > now() + interval '6 days' as yes from marketplace_listings where id=$1", [l])).yes, true);
  await db.query("update billing_settings set mode='live'");
  assert.equal((await one("select featured_until <= now() as ended from marketplace_listings where id=$1", [l])).ended, true);
  await db.query("update billing_settings set mode='test'");
});

test("browsers can't call the new billing functions", async () => {
  for (const role of ["anon", "authenticated"]) {
    await db.exec("set role " + role);
    try {
      await assert.rejects(db.query("select public.billing_pause(true, '', null)"), /permission denied/);
      await assert.rejects(db.query("select public.billing_buying_clear($1, $1)", [ann]), /permission denied/);
      await assert.rejects(db.query("select public.billing_stable_hold($1, false, false, '', null)", [stable]), /permission denied/);
      await assert.rejects(db.query("select public.billing_buying_blocks()"), /permission denied/);
    } finally {
      await db.exec("reset role");
    }
  }
});
