// Stripe as Stayblz's payment processor (src/lib/billing/stripeProvider.ts), with a fake Stripe client: no network, no
// keys, no database. Checks what Stayblz sends to Stripe (idempotency keys, Stayblz's fee, the stable's account, bank
// checks only when someone is there), how Stripe's answers become Stayblz's (plain words; "don't know" throws), stable
// accounts and payouts, dispute money moves, and webhooks signed exactly the way Stripe signs them.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const Stripe = require("stripe");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { stripeProvider } = require("../dist/lib/billing/stripeProvider");
const { WebhookRejected } = require("../dist/lib/billing/errors");
const { FAILURE_WORDS } = require("../dist/lib/billing/testProcessor");

// Made up here, never real: built from parts so no key-shaped text sits in this public repo.
const fakeKey = (kind, mode, fill) => [kind, mode, fill.repeat(24)].join("_");
const ENV = {
  STRIPE_SECRET_KEY: fakeKey("sk", "test", "a"),
  STRIPE_PUBLISHABLE_KEY: fakeKey("pk", "test", "b"),
  STRIPE_WEBHOOK_SECRET: ["whsec", "c".repeat(32)].join("_"),
  STRIPE_CONNECT_WEBHOOK_SECRET: ["whsec", "d".repeat(32)].join("_"),
};

const PAYMENT = "11111111-1111-4111-8111-111111111111";
const INVOICE = "22222222-2222-4222-8222-222222222222";
const STABLE = "33333333-3333-4333-8333-333333333333";
const ACCOUNT_ID = "44444444-4444-4444-8444-444444444444";
const MOVE = "55555555-5555-4555-8555-555555555555";
const REFUND_ROW = "66666666-6666-4666-8666-666666666666";
const PAYOUT_ROW = "77777777-7777-4777-8777-777777777777";
const PM = "pm_1TestCard00000001";
const CUS = "cus_TestCustomer0001";
const ACCT = "acct_1TestStable000001";
const PI = "pi_3TestPayment0000001";
const TR = "tr_1TestTransfer000001";

const STRIPE_CALLS = [
  "customers.create",
  "customers.retrieve",
  "setupIntents.create",
  "paymentMethods.retrieve",
  "paymentMethods.attach",
  "paymentMethods.detach",
  "paymentIntents.create",
  "paymentIntents.retrieve",
  "paymentIntents.cancel",
  "paymentIntents.list",
  "paymentIntents.search",
  "refunds.create",
  "refunds.retrieve",
  "refunds.list",
  "accounts.retrieve",
  "balanceSettings.update",
  "payouts.create",
  "transfers.create",
  "transfers.retrieve",
  "transfers.list",
  "transfers.listReversals",
  "transfers.createReversal",
  "charges.create",
  "charges.retrieve",
  "charges.search",
  "financialConnections.accounts.retrieve",
  "financialConnections.accounts.refresh",
  "v2.core.accounts.create",
  "v2.core.accountLinks.create",
];

/** A fake Stripe client: answers with `handlers`, records every call, and fails on any call nobody expected. */
function fakeStripe(handlers = {}) {
  const calls = [];
  const client = {};
  for (const name of STRIPE_CALLS) {
    const parts = name.split(".");
    let node = client;
    for (const part of parts.slice(0, -1)) node = node[part] ??= {};
    node[parts.at(-1)] = async (...args) => {
      calls.push({ name, args });
      if (!handlers[name]) throw new Error(`unexpected Stripe call: ${name}`);
      return handlers[name](...args);
    };
  }
  return { client, calls, called: (name) => calls.filter((c) => c.name === name) };
}

const make = (handlers, env = ENV) => {
  const fake = fakeStripe(handlers);
  return { ...fake, stripe: stripeProvider({ env, client: fake.client, wait: async () => undefined }) };
};

// Real Stripe error classes, so the checks see exactly what the Stripe library throws.
const RAW = "Stripe's own wording, which people must never see";
const cardError = (extra) => new Stripe.errors.StripeCardError({ statusCode: 402, message: RAW, ...extra });
const invalid = (extra) => new Stripe.errors.StripeInvalidRequestError({ statusCode: 400, message: RAW, ...extra });

function chargeRequest(extra = {}) {
  return {
    idempotencyKey: PAYMENT,
    amountCents: 10_000,
    currency: "usd",
    channel: "card",
    method: { ref: PM, type: "card", expMonth: 12, expYear: 2030 },
    customerRef: CUS,
    offSession: false,
    merchant: { ref: ACCT, feeCents: 299, statementName: "Bishop <Racing>* Stables LLC" },
    description: "Stayblz invoice BR-0001",
    metadata: { paymentId: PAYMENT, invoiceId: INVOICE, stableId: STABLE },
    ...extra,
  };
}

const intent = (status, extra = {}) => ({ id: PI, object: "payment_intent", status, client_secret: `${PI}_secret_x`, metadata: { paymentId: PAYMENT }, ...extra });

/* ---------------------------------------------------------------- settings */

test("settings: live comes from the key; a missing or mismatched setting switches Stripe off; never live calls in tests", () => {
  const { stripe } = make({});
  assert.equal(stripe.name, "stripe");
  assert.equal(stripe.live, false);
  assert.equal(stripe.payoutBankInStayblz, false);
  const config = stripe.publicConfig();
  assert.deepEqual(config, { provider: "stripe", live: false, label: "Stripe", publishableKey: ENV.STRIPE_PUBLISHABLE_KEY, payoutBankInStayblz: false });
  const shown = JSON.stringify(config);
  for (const secret of [ENV.STRIPE_SECRET_KEY, ENV.STRIPE_WEBHOOK_SECRET, ENV.STRIPE_CONNECT_WEBHOOK_SECRET]) assert.ok(!shown.includes(secret), "no secret reaches the browser");

  const live = { ...ENV, STRIPE_SECRET_KEY: fakeKey("sk", "live", "e"), STRIPE_PUBLISHABLE_KEY: fakeKey("pk", "live", "f") };
  assert.equal(make({}, live).stripe.live, true);

  const refused = (env, pattern) => {
    let message = "";
    assert.throws(() => stripeProvider({ env, client: fakeStripe().client }), (e) => ((message = e.message), pattern.test(e.message)));
    for (const value of Object.values(ENV)) assert.ok(!message.includes(value), "an error names the setting, never its value");
  };
  refused({ ...ENV, STRIPE_SECRET_KEY: "" }, /STRIPE_SECRET_KEY/);
  refused({ ...ENV, STRIPE_SECRET_KEY: "not-a-key" }, /STRIPE_SECRET_KEY/);
  refused({ ...ENV, STRIPE_PUBLISHABLE_KEY: "" }, /STRIPE_PUBLISHABLE_KEY/);
  refused({ ...ENV, STRIPE_PUBLISHABLE_KEY: fakeKey("pk", "live", "f") }, /different modes/);
  refused({ ...ENV, STRIPE_WEBHOOK_SECRET: "" }, /STRIPE_WEBHOOK_SECRET/);
  refused({ ...ENV, STRIPE_CONNECT_WEBHOOK_SECRET: "oops" }, /STRIPE_CONNECT_WEBHOOK_SECRET/);
  // Without a fake client, automated tests never reach Stripe, even with real-looking settings in a local .env.
  assert.throws(() => stripeProvider({ env: { ...ENV, NODE_ENV: "test" } }), /switched off in automated tests/);
});

/* ---------------------------------------------------------------- charges */

test("a stable's invoice: one destination charge with Stayblz's fee, sent again exactly the same", async () => {
  const { stripe, called } = make({ "paymentIntents.create": async () => intent("succeeded") });
  assert.deepEqual(await stripe.charge(chargeRequest()), { status: "succeeded", providerRef: PI });
  const [params, options] = called("paymentIntents.create")[0].args;
  assert.deepEqual(params, {
    amount: 10_000,
    currency: "usd",
    payment_method: PM,
    confirm: true,
    allowed_payment_method_types: ["card"],
    description: "Stayblz invoice BR-0001",
    metadata: { paymentId: PAYMENT, invoiceId: INVOICE, stableId: STABLE },
    customer: CUS,
    use_stripe_sdk: true,
    transfer_data: { destination: ACCT },
    application_fee_amount: 299,
    // Only plain letters, numbers and spaces reach the card statement, 22 at most.
    statement_descriptor_suffix: "Bishop Racing Stables",
  });
  assert.deepEqual(options, { idempotencyKey: `stayblz-pay-${PAYMENT}` });
  // The schedule sends an unanswered payment again: it must be the very same request under the same key.
  await stripe.charge(chargeRequest());
  assert.deepEqual(called("paymentIntents.create")[1].args, [params, options]);
});

test("Stayblz's own sale stays with Stayblz; nobody at the screen = no bank check; a bank check goes to the browser", async () => {
  let answer = intent("requires_action");
  const { stripe, called } = make({ "paymentIntents.create": async () => answer });
  const renewal = chargeRequest({ merchant: null, offSession: true });
  const out = await stripe.charge(renewal);
  assert.equal(out.status, "failed");
  assert.equal(out.failureCode, "authentication_required");
  const [params] = called("paymentIntents.create")[0].args;
  assert.equal(params.off_session, true);
  for (const field of ["use_stripe_sdk", "transfer_data", "application_fee_amount", "statement_descriptor_suffix"]) assert.equal(field in params, false, field);

  assert.deepEqual(await stripe.charge(chargeRequest()), { status: "requires_action", providerRef: PI, clientSecret: `${PI}_secret_x` });
  answer = intent("processing");
  assert.deepEqual(await stripe.charge(chargeRequest()), { status: "processing", providerRef: PI });
});

test("declines are answers in plain words; anything Stayblz can't be sure of throws (the payment stays pending)", async () => {
  let fail;
  const { stripe } = make({
    "paymentIntents.create": async () => {
      throw fail;
    },
  });
  const declined = async (error) => {
    fail = error;
    const out = await stripe.charge(chargeRequest());
    assert.equal(out.status, "failed");
    assert.ok(!out.failureMessage.includes(RAW), "never Stripe's own text");
    return out;
  };
  let out = await declined(cardError({ code: "card_declined", decline_code: "insufficient_funds", payment_intent: { id: PI } }));
  assert.deepEqual(out, { status: "failed", providerRef: PI, failureCode: "insufficient_funds", failureMessage: FAILURE_WORDS.insufficient_funds });
  // A stolen or "fraudulent" card reads as a plain decline: the payer isn't told why the bank refused.
  out = await declined(cardError({ code: "card_declined", decline_code: "stolen_card", payment_intent: { id: PI } }));
  assert.deepEqual([out.failureCode, out.failureMessage], ["card_declined", FAILURE_WORDS.card_declined]);
  out = await declined(cardError({ code: "authentication_required", decline_code: "authentication_required", payment_intent: { id: PI } }));
  assert.equal(out.failureCode, "authentication_required");
  out = await declined(cardError({ code: "incorrect_cvc" }));
  assert.deepEqual([out.failureCode, out.providerRef], ["incorrect_cvc", ""]);
  // Stripe refused the request itself: nothing was charged.
  out = await declined(invalid({ code: "resource_missing", param: "payment_method" }));
  assert.deepEqual([out.failureCode, out.providerRef], ["invalid_method", ""]);
  out = await declined(invalid({ code: "parameter_invalid", param: "payment_method_options[card][moto]" }));
  assert.equal(out.failureCode, "card_by_phone_off");

  for (const unknown of [
    new Stripe.errors.StripeConnectionError({ message: RAW }),
    new Stripe.errors.StripeAPIError({ statusCode: 500, message: RAW }),
    new Stripe.errors.StripeAPIError({ statusCode: 409, code: "idempotency_key_in_use", message: RAW }), // the first try is still running
    new Stripe.errors.StripeIdempotencyError({ statusCode: 400, message: RAW }),
    new Stripe.errors.StripeRateLimitError({ statusCode: 429, message: RAW }),
    new Error("socket hang up"),
  ]) {
    fail = unknown;
    await assert.rejects(stripe.charge(chargeRequest()), (e) => e === unknown, unknown.type ?? unknown.message);
  }
});

test("refused before Stripe is asked: banks, readers, odd ids, a stable that isn't set up, a fee that doesn't fit", async () => {
  const { stripe, calls } = make({});
  const cases = [
    [chargeRequest({ method: { ref: "ba_1TestBank0000001", type: "bank" }, channel: "bank" }), "invalid_method"],
    [chargeRequest({ channel: "reader" }), "invalid_method"],
    [chargeRequest({ method: { ref: "tok_visa", type: "card" } }), "invalid_method"],
    [chargeRequest({ method: { ref: "pm_1x/../../v1/charges", type: "card" } }), "invalid_method"],
    [chargeRequest({ customerRef: "cus_bad id" }), "invalid_method"],
    [chargeRequest({ merchant: { ref: null, feeCents: 299, statementName: "X" } }), "merchant_not_ready"],
    [chargeRequest({ merchant: { ref: ACCT, feeCents: 10_000, statementName: "X" } }), "processing_error"],
    [chargeRequest({ amountCents: 12.5 }), "processing_error"],
  ];
  for (const [request, code] of cases) {
    const out = await stripe.charge(request);
    assert.equal(out.status, "failed");
    assert.equal(out.failureCode, code, JSON.stringify(request.method) + request.channel);
  }
  assert.equal(calls.length, 0, "nothing was sent to Stripe");
});

test("a card typed in over the phone is sent as a phone order (MOTO)", async () => {
  const { stripe, called } = make({ "paymentIntents.create": async () => intent("succeeded") });
  await stripe.charge(chargeRequest({ channel: "keyed", customerRef: null }));
  const [params] = called("paymentIntents.create")[0].args;
  assert.deepEqual(params.payment_method_options, { card: { moto: true } });
  assert.equal("customer" in params, false);
});

/* ------------------------------------------------- asking about a payment */

test("retrieve and cancel: a failed bank check is called off at Stripe; a paid payment stays paid", async () => {
  let status = intent("requires_payment_method", { last_payment_error: { code: "payment_intent_authentication_failure" } });
  const { stripe, called } = make({
    "paymentIntents.retrieve": async () => status,
    "paymentIntents.cancel": async () => {
      if (status.status === "succeeded") throw invalid({ code: "payment_intent_unexpected_state" });
      return intent("canceled", { cancellation_reason: "abandoned" });
    },
  });
  const out = await stripe.retrieve(PI);
  assert.deepEqual([out.status, out.failureCode], ["failed", "authentication_failed"]);
  assert.equal(called("paymentIntents.cancel").length, 1, "nobody can finish it later in an old tab");

  status = intent("requires_action");
  const timedOut = await stripe.cancel(PI);
  assert.deepEqual([timedOut.status, timedOut.failureCode], ["failed", "authentication_timeout"]);
  status = intent("succeeded");
  assert.deepEqual(await stripe.cancel(PI), { status: "succeeded", providerRef: PI });
  await assert.rejects(stripe.retrieve("tpc_0123456789abcdef01234567"), /not a Stripe payment/);
});

test("findCharge: searches only by a checked Stayblz id; with a customer, lists exactly; calls off a payment nobody can finish", async () => {
  const other = intent("succeeded", { id: "pi_3TestOther00000001", metadata: { paymentId: "99999999-9999-4999-8999-999999999999" } });
  let list = [other, intent("requires_action")];
  const { stripe, called, calls } = make({
    "paymentIntents.search": async () => ({ data: [] }),
    "paymentIntents.list": async () => ({ data: list, has_more: false }),
    "paymentIntents.cancel": async () => intent("canceled", { cancellation_reason: "abandoned" }),
  });
  await assert.rejects(stripe.findCharge({ paymentId: "x' OR metadata['a']:'b", customerRef: null, createdAt: new Date().toISOString() }));
  assert.equal(calls.length, 0, "an unchecked id never reaches Stripe's search");

  assert.equal(await stripe.findCharge({ paymentId: PAYMENT, customerRef: null, createdAt: new Date().toISOString() }), null);
  assert.deepEqual(called("paymentIntents.search")[0].args[0], { query: `metadata['paymentId']:'${PAYMENT}'`, limit: 10 });

  const createdAt = "2026-12-10T00:00:00.000Z";
  const found = await stripe.findCharge({ paymentId: PAYMENT, customerRef: CUS, createdAt });
  assert.deepEqual([found.status, found.failureCode], ["failed", "authentication_timeout"]);
  assert.deepEqual(called("paymentIntents.list")[0].args[0], { customer: CUS, created: { gte: Date.parse(createdAt) / 1000 - 3600 }, limit: 100 });
  assert.equal(called("paymentIntents.cancel").length, 1);

  list = [intent("succeeded")];
  assert.deepEqual(await stripe.findCharge({ paymentId: PAYMENT, customerRef: CUS, createdAt }), { status: "succeeded", providerRef: PI });
});

/* ---------------------------------------------------------------- refunds */

test("refunds: a stable's refund comes back out of the stable's account and Stayblz keeps its fee", async () => {
  let fail = null;
  const { stripe, called } = make({
    "refunds.create": async () => {
      if (fail) throw fail;
      return { id: "re_1TestRefund000001", status: "pending" };
    },
    "refunds.retrieve": async () => ({ id: "re_1TestRefund000001", status: "failed", failure_reason: "expired_or_canceled_card" }),
  });
  assert.deepEqual(await stripe.refund({ paymentRef: PI, amountCents: 2500, idempotencyKey: REFUND_ROW, merchantRef: ACCT }), {
    status: "pending",
    providerRef: "re_1TestRefund000001",
  });
  assert.deepEqual(called("refunds.create")[0].args, [
    { payment_intent: PI, amount: 2500, metadata: { refundId: REFUND_ROW }, reverse_transfer: true, refund_application_fee: false },
    { idempotencyKey: `stayblz-refund-${REFUND_ROW}` },
  ]);
  await stripe.refund({ paymentRef: PI, amountCents: 2500, idempotencyKey: REFUND_ROW, merchantRef: null });
  const own = called("refunds.create")[1].args[0];
  assert.equal("reverse_transfer" in own || "refund_application_fee" in own, false, "Stayblz's own sale: a plain refund");

  fail = invalid({ code: "charge_disputed" });
  const disputed = await stripe.refund({ paymentRef: PI, amountCents: 2500, idempotencyKey: REFUND_ROW, merchantRef: ACCT });
  assert.deepEqual(disputed, { status: "failed", providerRef: null, message: "This payment is disputed, so it can't be refunded now." });
  fail = new Stripe.errors.StripeConnectionError({ message: RAW });
  await assert.rejects(stripe.refund({ paymentRef: PI, amountCents: 2500, idempotencyKey: REFUND_ROW, merchantRef: ACCT }));

  const later = await stripe.retrieveRefund("re_1TestRefund000001");
  assert.equal(later.status, "failed");
  assert.match(later.message, /couldn't reach the card/);
});

test("refunds: one Stripe never answered is found by our id (listed exactly) before anything is sent again", async () => {
  const mine = { id: "re_1TestRefund000001", status: "pending", metadata: { refundId: REFUND_ROW } };
  const other = { id: "re_1TestOther0000001", status: "succeeded", metadata: { refundId: PAYOUT_ROW } };
  let pages = [];
  const { stripe, called } = make({ "refunds.list": async () => pages.shift() });

  // Found on the second page, past another refund of the same payment.
  pages = [{ data: [other], has_more: true }, { data: [mine], has_more: false }];
  assert.deepEqual(await stripe.findRefund({ paymentRef: PI, idempotencyKey: REFUND_ROW }), { status: "pending", providerRef: "re_1TestRefund000001" });
  assert.deepEqual(
    called("refunds.list").map((c) => c.args[0]),
    [
      { payment_intent: PI, limit: 100 },
      { payment_intent: PI, limit: 100, starting_after: "re_1TestOther0000001" },
    ],
  );

  // Stripe never received it: null, so the sweep sends it.
  pages = [{ data: [other], has_more: false }];
  assert.equal(await stripe.findRefund({ paymentRef: PI, idempotencyKey: REFUND_ROW }), null);

  // A payment that isn't Stripe's has no refunds there (refund() never sends one); a bad id is never looked up.
  assert.equal(await stripe.findRefund({ paymentRef: "", idempotencyKey: REFUND_ROW }), null);
  assert.equal(called("refunds.list").length, 3);
  await assert.rejects(stripe.findRefund({ paymentRef: PI, idempotencyKey: "not-a-refund-id" }));
  assert.equal(called("refunds.list").length, 3);
});

/* ---------------------------------------------------------------- stables */

const v1Account = (extra = {}) => ({
  id: ACCT,
  object: "account",
  capabilities: { transfers: "active" },
  payouts_enabled: false,
  requirements: { currently_due: ["external_account", "individual.verification.document", "tos_acceptance.date"], past_due: [], pending_verification: [], disabled_reason: null },
  external_accounts: { object: "list", data: [] },
  ...extra,
});

test("a stable's account: Express recipient, Stayblz responsible for losses, manual payouts; what's missing in plain words", async () => {
  const { stripe, called } = make({
    "v2.core.accounts.create": async () => ({ id: ACCT, object: "v2.core.account" }),
    "balanceSettings.update": async () => ({}),
    "accounts.retrieve": async () => v1Account(),
    "v2.core.accountLinks.create": async () => ({ url: "https://connect.stripe.com/setup/e/acct_1TestStable000001/abc" }),
  });
  const input = { stableId: STABLE, legalName: "Bishop Racing LLC", businessType: "company", email: "office@bishop.test", statementName: "BISHOP RACING" };
  const made = await stripe.createMerchant(input);
  assert.deepEqual(made, {
    ref: ACCT,
    state: { chargesEnabled: true, payoutsEnabled: false, requirements: ["Add a bank account for payouts", "Upload a photo ID for the owner", "Accept Stripe's terms"], payout: null },
  });
  const [params, options] = called("v2.core.accounts.create")[0].args;
  assert.deepEqual(params, {
    display_name: "Bishop Racing LLC",
    contact_email: "office@bishop.test",
    dashboard: "express",
    identity: { country: "us", entity_type: "company" },
    configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
    defaults: { currency: "usd", responsibilities: { fees_collector: "application", losses_collector: "application" } },
    metadata: { stableId: STABLE },
  });
  assert.match(options.idempotencyKey, new RegExp(`^stayblz-stable-${STABLE}-[0-9a-f]{16}$`));
  await stripe.createMerchant(input);
  assert.equal(called("v2.core.accounts.create")[1].args[1].idempotencyKey, options.idempotencyKey, "a double click gets the same account");
  assert.deepEqual(called("balanceSettings.update")[0].args, [{ payments: { payouts: { schedule: { interval: "manual" } } } }, { stripeAccount: ACCT }]);

  const url = await stripe.onboardingLink({ merchantRef: ACCT, returnUrl: "https://stayblz.test/back?done", refreshUrl: "https://stayblz.test/back?again" });
  assert.match(url, /^https:\/\/connect\.stripe\.com\//);
  assert.deepEqual(called("v2.core.accountLinks.create")[0].args[0], {
    account: ACCT,
    use_case: { type: "account_onboarding", account_onboarding: { refresh_url: "https://stayblz.test/back?again", return_url: "https://stayblz.test/back?done" } },
  });
  await assert.rejects(stripe.merchantStatus("acct_../../v1/balance"), /not a Stripe account/);
});

test("a stable's status: the payout bank is shown by name and last 4; a refused account says so", async () => {
  let account = v1Account({
    payouts_enabled: true,
    requirements: { currently_due: [], past_due: [], pending_verification: [], disabled_reason: null },
    external_accounts: { data: [{ object: "bank_account", bank_name: "STRIPE TEST BANK", last4: "6789", default_for_currency: true }] },
  });
  const { stripe } = make({ "accounts.retrieve": async () => account });
  assert.deepEqual(await stripe.merchantStatus(ACCT), { chargesEnabled: true, payoutsEnabled: true, requirements: [], payout: { bankName: "STRIPE TEST BANK", last4: "6789" } });
  account = v1Account({ capabilities: { transfers: "inactive" }, requirements: { currently_due: [], past_due: [], disabled_reason: "rejected.other" } });
  const refused = await stripe.merchantStatus(ACCT);
  assert.equal(refused.chargesEnabled, false);
  assert.match(refused.requirements[0], /Stripe can't accept this account/);
});

test("payouts come from the stable's own Stripe account, once per payout", async () => {
  let fail = null;
  const { stripe, called, calls } = make({
    "payouts.create": async () => {
      if (fail) throw fail;
      return { id: "po_1TestPayout000001", status: "pending", arrival_date: Date.parse("2026-12-15T00:00:00Z") / 1000, failure_code: null };
    },
  });
  assert.deepEqual(await stripe.payout({ merchantRef: ACCT, destinationRef: null, amountCents: 50_000, idempotencyKey: PAYOUT_ROW }), {
    ok: true,
    providerRef: "po_1TestPayout000001",
    arrivesOn: "2026-12-15",
  });
  assert.deepEqual(called("payouts.create")[0].args, [
    { amount: 50_000, currency: "usd", metadata: { payoutId: PAYOUT_ROW } },
    { stripeAccount: ACCT, idempotencyKey: `stayblz-payout-${PAYOUT_ROW}` },
  ]);
  fail = invalid({ code: "balance_insufficient" });
  const low = await stripe.payout({ merchantRef: ACCT, destinationRef: null, amountCents: 50_000, idempotencyKey: PAYOUT_ROW });
  assert.equal(low.ok, false);
  assert.match(low.message, /isn't enough available/);
  const before = calls.length;
  assert.equal((await stripe.payout({ merchantRef: null, destinationRef: "btok_ok", amountCents: 1, idempotencyKey: PAYOUT_ROW })).ok, false);
  assert.equal(calls.length, before, "no Stripe account, nothing sent");
});

/* ------------------------------------------------------------ dispute moves */

function disputeStripe({ reversals = [], room = 10_000, debits = [], returns = [], debitFails = null, debitStatus = "succeeded", reversalFails = null } = {}) {
  return make({
    "paymentIntents.retrieve": async () => ({ id: PI, latest_charge: { id: "ch_3TestCharge0000001", transfer: TR } }),
    "transfers.listReversals": async () => ({ data: reversals, has_more: false }),
    "transfers.retrieve": async () => ({ id: TR, amount: 10_000, amount_reversed: 10_000 - room }),
    "charges.search": async () => ({ data: debits, has_more: false }),
    "charges.create": async (params) => {
      if (debitFails) throw debitFails;
      return { id: "py_1TestDebit0000001", amount: params.amount, status: debitStatus, failure_code: debitStatus === "failed" ? "insufficient_funds" : null };
    },
    "transfers.createReversal": async (_id, params) => {
      if (reversalFails) throw reversalFails;
      return { id: "trr_1TestReversal0001", amount: params.amount, metadata: params.metadata };
    },
    "transfers.list": async () => ({ data: returns, has_more: false }),
    "transfers.create": async (params) => ({ id: "tr_1TestReturn0000001", amount: params.amount, metadata: params.metadata }),
  });
}
const move = (direction, amountCents) => ({ direction, merchantRef: ACCT, paymentRef: PI, amountCents, idempotencyKey: MOVE });
const moneyCalls = (s) => s.calls.map((c) => c.name).filter((n) => ["charges.create", "transfers.createReversal", "transfers.create"].includes(n));

test("dispute money: taken back one movement per call, each one reported in full, and never made twice", async () => {
  // $100 payment disputed: the books take $100 + the $15 dispute fee from the stable. First the payment's transfer.
  let s = disputeStripe();
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("recover", 11_500)), { ok: true, providerRef: "trr_1TestReversal0001", amountCents: 10_000 });
  assert.deepEqual(moneyCalls(s), ["transfers.createReversal"], "one movement only");
  assert.deepEqual(s.called("transfers.createReversal")[0].args, [
    TR,
    { amount: 10_000, description: "Stayblz: disputed payment", metadata: { stayblzMove: MOVE } },
    { idempotencyKey: `stayblz-move-${MOVE}-reversal` },
  ]);
  assert.deepEqual(s.called("charges.search")[0].args[0], { query: `metadata['stayblzMove']:'${MOVE}'`, limit: 10 });

  // Then the rest (a new move, so in real life a new id) from the stable's balance, once the transfer is used up.
  s = disputeStripe({ room: 0 });
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("recover", 1_500)), { ok: true, providerRef: "py_1TestDebit0000001", amountCents: 1_500 });
  assert.deepEqual(moneyCalls(s), ["charges.create"]);
  assert.deepEqual(s.called("charges.create")[0].args, [
    { amount: 1_500, currency: "usd", source: ACCT, description: "Stayblz: disputed payment", metadata: { stayblzMove: MOVE } },
    { idempotencyKey: `stayblz-move-${MOVE}-debit` },
  ]);

  // Covered by the transfer alone: one reversal of just that.
  s = disputeStripe();
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("recover", 5_000)), { ok: true, providerRef: "trr_1TestReversal0001", amountCents: 5_000 });
  assert.equal(s.called("transfers.createReversal")[0].args[1].amount, 5_000);

  // Sent again after a lost answer: what this move already made is found and reported, nothing is made again.
  s = disputeStripe({ reversals: [{ id: "trr_1TestReversal0001", amount: 10_000, metadata: { stayblzMove: MOVE } }] });
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("recover", 11_500)), { ok: true, providerRef: "trr_1TestReversal0001", amountCents: 10_000 });
  assert.deepEqual(moneyCalls(s), []);
  const otherMove = { id: "py_1TestOtherDebit001", amount: 900, status: "succeeded", metadata: { stayblzMove: PAYOUT_ROW } };
  const debit = { id: "py_1TestDebit0000001", amount: 1_500, status: "succeeded", metadata: { stayblzMove: MOVE } };
  s = disputeStripe({ room: 0, debits: [otherMove, debit] });
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("recover", 1_500)), { ok: true, providerRef: "py_1TestDebit0000001", amountCents: 1_500 });
  assert.deepEqual(moneyCalls(s), [], "a debit found by our id (after Stripe may have forgotten the key) isn't made again");
  s = disputeStripe({ room: 0, debits: [otherMove] });
  assert.equal((await s.stripe.moveDisputeFunds(move("recover", 1_500))).ok, true);
  assert.deepEqual(moneyCalls(s), ["charges.create"], "another move's debit is not this one");

  // The stable's balance is too low: refused, nothing moved.
  const tooLow = { ok: false, message: "There isn't enough money in the stable's Stripe balance yet." };
  s = disputeStripe({ room: 0, debitFails: invalid({ code: "balance_insufficient" }) });
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("recover", 1_500)), tooLow);
  s = disputeStripe({ room: 0, debitStatus: "failed" });
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("recover", 1_500)), tooLow);

  // No answer from Stripe: throws, and Stayblz sends it again later with the same key.
  s = disputeStripe({ reversalFails: new Stripe.errors.StripeConnectionError({ message: RAW }) });
  await assert.rejects(s.stripe.moveDisputeFunds(move("recover", 11_500)));

  // Only checked ids reach Stripe (the move's id goes into a search).
  s = disputeStripe();
  await assert.rejects(s.stripe.moveDisputeFunds({ ...move("recover", 1_500), idempotencyKey: "x' OR metadata['a']:'b" }));
  assert.equal(s.calls.length, 0);
});

test("dispute money: a won dispute's money goes back to the stable's account once", async () => {
  let s = disputeStripe();
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("return", 11_500)), { ok: true, providerRef: "tr_1TestReturn0000001", amountCents: 11_500 });
  assert.deepEqual(s.called("transfers.list")[0].args[0], { destination: ACCT, transfer_group: `stayblz-move-${MOVE}`, limit: 10 });
  assert.deepEqual(s.called("transfers.create")[0].args, [
    {
      amount: 11_500,
      currency: "usd",
      destination: ACCT,
      description: "Stayblz: disputed payment returned",
      metadata: { stayblzMove: MOVE },
      transfer_group: `stayblz-move-${MOVE}`,
    },
    { idempotencyKey: `stayblz-move-${MOVE}` },
  ]);

  // Sent again after a lost answer: found by its group, not sent twice.
  s = disputeStripe({ returns: [{ id: "tr_1TestReturn0000001", amount: 11_500, metadata: { stayblzMove: MOVE } }] });
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("return", 11_500)), { ok: true, providerRef: "tr_1TestReturn0000001", amountCents: 11_500 });
  assert.deepEqual(moneyCalls(s), []);

  // Stayblz's own balance is too low: refused, in plain words.
  s = make({
    "transfers.list": async () => ({ data: [], has_more: false }),
    "transfers.create": async () => {
      throw invalid({ code: "balance_insufficient" });
    },
  });
  assert.deepEqual(await s.stripe.moveDisputeFunds(move("return", 11_500)), { ok: false, message: "There isn't enough money in Stayblz's Stripe balance yet." });
});

/* ------------------------------------------------------- saving cards */

test("saving a card: details come from Stripe; someone else's card or a bank isn't saved; one-off cards must be fresh", async () => {
  let pm = { id: PM, type: "card", customer: CUS, card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 } };
  const { stripe, called } = make({
    "setupIntents.create": async () => ({ client_secret: "seti_123_secret_456" }),
    "paymentMethods.retrieve": async () => pm,
    "paymentMethods.attach": async () => ({ ...pm, customer: CUS }),
  });
  assert.deepEqual(await stripe.startSetup({ customerRef: CUS, type: "card" }), { clientSecret: "seti_123_secret_456" });
  assert.deepEqual(called("setupIntents.create")[0].args[0], { customer: CUS, usage: "off_session", allowed_payment_method_types: ["card"] });

  const details = { type: "card", brand: "visa", last4: "4242", bankName: "", expMonth: 12, expYear: 2030 };
  assert.deepEqual(await stripe.saveMethod({ customerRef: CUS, token: PM, type: "card" }), { ok: true, ref: PM, details });
  pm = { ...pm, customer: "cus_SomeoneElse00001" };
  assert.equal((await stripe.saveMethod({ customerRef: CUS, token: PM, type: "card" })).ok, false);
  assert.equal(await stripe.describe({ token: PM, type: "card" }), null, "a card saved to a customer isn't a one-off token");
  pm = { ...pm, customer: null };
  assert.deepEqual(await stripe.describe({ token: PM, type: "card" }), details);
  assert.deepEqual(await stripe.saveMethod({ customerRef: CUS, token: PM, type: "card" }), { ok: true, ref: PM, details });
  assert.deepEqual(called("paymentMethods.attach")[0].args, [PM, { customer: CUS }]);
  assert.equal((await stripe.saveMethod({ customerRef: CUS, token: "btok_ok", type: "bank" })).ok, false);
  assert.equal(await stripe.describe({ token: "tok_visa", type: "card" }), null);

  // Stripe has no such card → unusable. Stripe refusing Stayblz's own key isn't the card's fault → throws (unavailable).
  let fail = invalid({ statusCode: 404, code: "resource_missing" });
  const broken = make({
    "paymentMethods.retrieve": async () => {
      throw fail;
    },
  }).stripe;
  assert.equal(await broken.describe({ token: PM, type: "card" }), null);
  assert.equal((await broken.saveMethod({ customerRef: CUS, token: PM, type: "card" })).ok, false);
  fail = new Stripe.errors.StripeAuthenticationError({ statusCode: 401, message: RAW });
  await assert.rejects(broken.describe({ token: PM, type: "card" }));
  await assert.rejects(broken.saveMethod({ customerRef: CUS, token: PM, type: "card" }));
});

test("a US bank account is set up, saved from Stripe, and charged off session until it settles", async () => {
  const bankPm = "pm_1TestBank000000001";
  const bank = { bank_name: "Chase", last4: "6789", status: "verified" };
  let pm = { id: bankPm, type: "us_bank_account", customer: null, us_bank_account: bank };
  const { stripe, called } = make({
    "setupIntents.create": async () => ({ client_secret: "seti_123_secret_456" }),
    "paymentMethods.retrieve": async () => pm,
    "paymentMethods.attach": async () => ({ ...pm, customer: CUS }),
    "paymentIntents.create": async () => intent("processing"),
  });
  assert.deepEqual(await stripe.startSetup({ customerRef: CUS, type: "bank" }), { clientSecret: "seti_123_secret_456" });
  assert.deepEqual(called("setupIntents.create")[0].args[0], {
    customer: CUS,
    usage: "off_session",
    allowed_payment_method_types: ["us_bank_account"],
    // Only accounts the bank itself confirms, with the balance ready for the check before each payment.
    payment_method_options: { us_bank_account: { financial_connections: { permissions: ["payment_method", "balances"], prefetch: ["balances"] }, verification_method: "instant" } },
  });
  const details = { type: "bank", brand: "", last4: "6789", bankName: "Chase", expMonth: null, expYear: null };
  assert.deepEqual(await stripe.saveMethod({ customerRef: CUS, token: bankPm, type: "bank" }), { ok: true, ref: bankPm, details });
  assert.deepEqual(called("paymentMethods.attach")[0].args, [bankPm, { customer: CUS }]);
  pm = { ...pm, customer: CUS, us_bank_account: { ...bank, status: "verification_failed" } };
  assert.equal((await stripe.saveMethod({ customerRef: CUS, token: bankPm, type: "bank" })).ok, false);
  const charged = await stripe.charge(chargeRequest({ channel: "bank", method: { ref: bankPm, type: "bank" }, offSession: false }));
  assert.deepEqual(charged, { status: "processing", providerRef: PI });
  const [params] = called("paymentIntents.create")[0].args;
  assert.equal(params.allowed_payment_method_types[0], "us_bank_account");
  assert.equal(params.off_session, true);
  assert.equal(params.confirm, true);
  assert.equal(params.use_stripe_sdk, undefined);
});

/* ---------------------------------------------------------------- bank payments that can't bounce */

const BANK_PM = "pm_1TestBank000000001";
const FCA = "fca_1TestAccount00001";
const nowSeconds = () => Math.floor(Date.now() / 1000);
const bankMethod = (extra = {}, pm = {}) => ({ id: BANK_PM, type: "us_bank_account", customer: CUS, us_bank_account: { bank_name: "Chase", last4: "6789", status_details: null, financial_connections_account: FCA, ...extra }, ...pm });
const linked = (available, extra = {}) => ({
  id: FCA,
  status: "active",
  permissions: ["payment_method", "balances"],
  balance: { type: "cash", as_of: nowSeconds(), current: { usd: 999_999 }, cash: { available: available === null ? null : { usd: available } } },
  balance_refresh: { status: "succeeded", last_attempted_at: nowSeconds() - 30, next_refresh_available_at: null },
  ...extra,
});
const REFRESH = "financialConnections.accounts.refresh";
const LINKED = "financialConnections.accounts.retrieve";

test("before a bank payment: the balance is looked up and compared, never kept, logged or given back", async () => {
  const check = async (handlers, amountCents = 10_000) => {
    const { stripe, called } = make({ "paymentMethods.retrieve": async () => bankMethod(), ...handlers });
    const logged = [];
    const { error } = console;
    console.error = (...args) => logged.push(args.join(" "));
    try {
      return { answer: await stripe.checkFunds({ ref: BANK_PM, amountCents }), called, logged };
    } finally {
      console.error = error;
    }
  };
  // Looked up a moment ago (the bank window fetches it): used as it is.
  let r = await check({ [LINKED]: async () => linked(10_000) });
  assert.deepEqual(r.answer, { ok: true }, "exactly enough is enough");
  assert.equal(r.called(REFRESH).length, 0);
  r = await check({ [LINKED]: async () => linked(9_999) });
  assert.equal(r.answer.code, "insufficient_funds");
  assert.ok(!JSON.stringify([r.answer, r.logged]).includes("99"), "the balance stays out of the answer and the log");

  // Older: looked up again, waiting while the bank answers.
  const old = { status: "succeeded", last_attempted_at: nowSeconds() - 3600, next_refresh_available_at: nowSeconds() - 60 };
  let polls = 0;
  r = await check({
    [LINKED]: async () => (++polls === 1 ? linked(1, { balance_refresh: old }) : polls < 4 ? linked(1, { balance_refresh: { ...old, status: "pending" } }) : linked(20_000)),
    [REFRESH]: async () => linked(1, { balance_refresh: { ...old, status: "pending" } }),
  });
  assert.deepEqual(r.answer, { ok: true });
  assert.deepEqual(r.called(REFRESH)[0].args, [FCA, { features: ["balance"] }]);
  // Not allowed to look again yet: today's balance still counts, an older one doesn't.
  const later = { status: "succeeded", last_attempted_at: nowSeconds() - 3600, next_refresh_available_at: nowSeconds() + 3600 };
  r = await check({ [LINKED]: async () => linked(20_000, { balance_refresh: later }) });
  assert.deepEqual(r.answer, { ok: true });
  r = await check({ [LINKED]: async () => linked(20_000, { balance_refresh: later, balance: { ...linked(20_000).balance, as_of: nowSeconds() - 2 * 86_400 } }) });
  assert.equal(r.answer.code, "balance_unavailable");

  // Anything that isn't a clear "enough money": nothing is charged, use a card.
  const failed = { status: "failed", last_attempted_at: nowSeconds() - 5, next_refresh_available_at: null };
  const pending = { ...failed, status: "pending" };
  for (const [why, handlers] of [
    ["the bank didn't answer", { [LINKED]: async () => linked(20_000, { balance_refresh: failed }), [REFRESH]: async () => linked(20_000, { balance_refresh: failed }) }],
    ["the bank never finished answering", { [LINKED]: async () => linked(20_000, { balance_refresh: pending }) }],
    ["the bank link ended", { [LINKED]: async () => linked(20_000, { status: "disconnected" }) }],
    ["connected before balances were asked for", { [LINKED]: async () => linked(20_000, { permissions: ["payment_method"] }) }],
    ["a credit line, not money", { [LINKED]: async () => linked(20_000, { balance: { type: "credit", as_of: nowSeconds(), current: { usd: 20_000 } } }) }],
    ["no link to the bank", { "paymentMethods.retrieve": async () => bankMethod({ financial_connections_account: null }) }],
    ["balance checks aren't switched on at Stripe", { [LINKED]: async () => { throw invalid({ code: "financial_connections_account_inactive" }); } }],
  ]) {
    r = await check(handlers);
    assert.equal(r.answer.code, "balance_unavailable", why);
    assert.match(r.answer.message, /nothing was charged/);
  }
  // No "available" from this bank: the current balance is used.
  r = await check({ [LINKED]: async () => linked(null, { balance: { type: "cash", as_of: nowSeconds(), current: { usd: 5_000 }, cash: { available: null } } }) });
  assert.equal(r.answer.code, "insufficient_funds");

  // Accounts Stripe already knows a bank has closed or blocked: never asked about, never charged.
  r = await check({ "paymentMethods.retrieve": async () => bankMethod({ status_details: { blocked: { reason: "bank_account_closed", network_code: "R02" } } }) });
  assert.equal(r.answer.code, "account_closed");
  r = await check({ "paymentMethods.retrieve": async () => bankMethod({ status_details: { blocked: { reason: "debit_not_authorized", network_code: "R10" } } }) });
  assert.equal(r.answer.code, "bank_blocked");
  r = await check({ "paymentMethods.retrieve": async () => ({ id: PM, type: "card", card: {} }) });
  assert.equal(r.answer.code, "bank_blocked");
  // Stripe can't be reached: not an answer.
  await assert.rejects(check({ [LINKED]: async () => { throw new Stripe.errors.StripeConnectionError({ message: RAW }); } }));
});

test("a bank connected on a pay link belongs to a customer made for that one bill", async () => {
  const guest = { id: CUS, metadata: { stayblzGuest: INVOICE } };
  const { stripe, called } = make({
    "customers.create": async () => guest,
    "customers.retrieve": async () => guest,
    "setupIntents.create": async () => ({ client_secret: "seti_123_secret_456" }),
    "paymentMethods.retrieve": async () => bankMethod(),
    "paymentIntents.create": async () => intent("processing"),
  });
  const ask = { guestOf: INVOICE, email: "gail@example.test", name: "Gail Guest" };
  assert.deepEqual(await stripe.startGuestSetup(ask), { clientSecret: "seti_123_secret_456" });
  await stripe.startGuestSetup(ask);
  const [first, second] = called("customers.create");
  assert.deepEqual(first.args[0], { email: "gail@example.test", name: "Gail Guest", metadata: { stayblzGuest: INVOICE } });
  assert.equal(first.args[1].idempotencyKey, second.args[1].idempotencyKey, "asking twice makes one customer");
  assert.equal(called("setupIntents.create")[0].args[0].payment_method_options.us_bank_account.verification_method, "instant");
  await assert.rejects(stripe.startGuestSetup({ ...ask, guestOf: "not-an-id" }));

  const details = { type: "bank", brand: "", last4: "6789", bankName: "Chase", expMonth: null, expYear: null };
  assert.deepEqual(await stripe.describe({ token: BANK_PM, type: "bank", guestOf: INVOICE }), { ...details, customerRef: CUS });
  assert.equal(await stripe.describe({ token: BANK_PM, type: "bank", guestOf: PAYMENT }), null, "not for another bill");
  assert.equal(await stripe.describe({ token: BANK_PM, type: "bank" }), null, "not without a bill");
  const saved = make({ "paymentMethods.retrieve": async () => bankMethod(), "customers.retrieve": async () => ({ id: CUS, metadata: { accountId: ACCOUNT_ID } }) });
  assert.equal(await saved.stripe.describe({ token: BANK_PM, type: "bank", guestOf: INVOICE }), null, "a member's saved bank isn't a one-off");
  const loose = make({ "paymentMethods.retrieve": async () => bankMethod({}, { customer: null }) });
  assert.equal(await loose.stripe.describe({ token: BANK_PM, type: "bank", guestOf: INVOICE }), null);

  // The receipt goes to the address they typed; the stable's statement name is for cards only.
  await stripe.charge(chargeRequest({ channel: "bank", method: { ref: BANK_PM, type: "bank" }, receiptEmail: "gail@example.test" }));
  const [params] = called("paymentIntents.create")[0].args;
  assert.deepEqual([params.customer, params.receipt_email, params.statement_descriptor_suffix], [CUS, "gail@example.test", undefined]);
  await stripe.charge(chargeRequest());
  const [card] = called("paymentIntents.create")[1].args;
  assert.ok(!("receipt_email" in card) && card.statement_descriptor_suffix);
});

test("Stripe refusing bank setups (not switched on yet) sends people to a card; an outage isn't a refusal", async () => {
  const { error } = console;
  const logged = [];
  console.error = (line) => logged.push(line);
  try {
    const off = make({ "setupIntents.create": async () => { throw invalid({ code: "payment_method_unactivated", param: "payment_method_options[us_bank_account]" }); } });
    await assert.rejects(off.stripe.startSetup({ customerRef: CUS, type: "bank" }), (e) => e.code === "bank_unavailable" && e.status === 409 && /Use a card instead/.test(e.message));
    assert.match(logged[0], /payment_method_unactivated/);
    assert.ok(!logged[0].includes(RAW));
  } finally {
    console.error = error;
  }
  const down = make({ "setupIntents.create": async () => { throw new Stripe.errors.StripeConnectionError({ message: RAW }); } });
  await assert.rejects(down.stripe.startSetup({ customerRef: CUS, type: "bank" }), (e) => e.code !== "bank_unavailable");
});

test("a bank payment that fails says what happened to the bank account, not the card", async () => {
  const { stripe } = make({});
  const outcome = (last) => {
    const body = event("payment_intent.payment_failed", intent("requires_payment_method", { last_payment_error: { payment_method_type: "us_bank_account", ...last } }));
    return stripe.parseWebhook(Buffer.from(body), { "stripe-signature": sign(body) }).outcome;
  };
  for (const [last, code, words] of [
    [{ code: "insufficient_funds" }, "insufficient_funds", /wasn't enough money in the bank account/],
    [{ code: "account_closed" }, "account_closed", /closed/],
    [{ code: "no_account" }, "bank_blocked", /another bank account or use a card/],
    [{ code: "payment_method_provider_decline", decline_code: "debit_not_authorized" }, "debit_not_authorized", /wasn't allowed/],
    [{ code: "something_new" }, "bank_declined", /The bank didn't accept/],
  ]) {
    const o = outcome(last);
    assert.deepEqual([o.status, o.failureCode], ["failed", code]);
    assert.match(o.failureMessage, words);
    assert.ok(!/\bThe card\b/.test(o.failureMessage));
  }
  const refused = make({ "paymentIntents.create": async () => { throw invalid({ code: "payment_method_bank_account_blocked" }); } });
  const r = await refused.stripe.charge(chargeRequest({ channel: "bank", method: { ref: BANK_PM, type: "bank" } }));
  assert.deepEqual([r.status, r.failureCode], ["failed", "bank_blocked"]);
});

test("when a stable's payment can be paid out: the date of the money on the stable's own Stripe balance", async () => {
  const at = Date.UTC(2026, 11, 23) / 1000;
  const paid = (transfer) => async () => intent("succeeded", { latest_charge: { id: "ch_1TestCharge0000001", transfer } });
  const { stripe, called } = make({
    "paymentIntents.retrieve": paid({ id: TR, destination: ACCT, destination_payment: "py_1TestReceived00001" }),
    "charges.retrieve": async () => ({ id: "py_1TestReceived00001", balance_transaction: { id: "txn_1", available_on: at } }),
  });
  assert.equal(await stripe.availableOn({ paymentRef: PI }), "2026-12-23T00:00:00.000Z");
  assert.deepEqual(called("charges.retrieve")[0].args, ["py_1TestReceived00001", { expand: ["balance_transaction"] }, { stripeAccount: ACCT }]);
  // Not there yet (asked again later), or Stripe can't be reached (an error, not a date).
  assert.equal(await make({ "paymentIntents.retrieve": paid(null) }).stripe.availableOn({ paymentRef: PI }), null);
  assert.equal(await make({ "paymentIntents.retrieve": paid({ id: TR, destination: ACCT, destination_payment: null }) }).stripe.availableOn({ paymentRef: PI }), null);
  await assert.rejects(make({ "paymentIntents.retrieve": async () => { throw new Stripe.errors.StripeConnectionError({ message: RAW }); } }).stripe.availableOn({ paymentRef: PI }));
  await assert.rejects(stripe.availableOn({ paymentRef: "tpc_not_stripe" }));
});

/* ---------------------------------------------------------------- webhooks */

const sign = (payload, secret = ENV.STRIPE_WEBHOOK_SECRET, timestamp) =>
  Stripe.webhooks.generateTestHeaderString({ payload, secret, ...(timestamp ? { timestamp } : {}) });
const event = (type, object, extra = {}) =>
  JSON.stringify({ id: "evt_1TestEvent00000001", object: "event", type, livemode: false, created: 1, data: { object }, api_version: "2026-11-18.endive", ...extra });

test("webhooks: only events signed by Stripe, turned into Stayblz's shape", async () => {
  const { stripe } = make({});
  const parse = (body, header = sign(body)) => stripe.parseWebhook(Buffer.from(body), { "stripe-signature": header });

  let body = event("payment_intent.succeeded", intent("succeeded"));
  assert.deepEqual(parse(body), { id: "evt_1TestEvent00000001", test: true, kind: "payment", paymentId: PAYMENT, providerRef: PI, outcome: { status: "succeeded", providerRef: PI } });
  assert.equal(parse(event("payment_intent.succeeded", intent("succeeded"), { livemode: true })).test, false);

  // Not genuine: wrong secret, no header, changed body, too old.
  assert.throws(() => parse(body, sign(body, ["whsec", "x".repeat(32)].join("_"))), WebhookRejected);
  assert.throws(() => stripe.parseWebhook(Buffer.from(body), {}), WebhookRejected);
  assert.throws(() => parse(body.replace("succeeded", "processing"), sign(body)), WebhookRejected);
  assert.throws(() => parse(body, sign(body, ENV.STRIPE_WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 600)), WebhookRejected);

  // Stables' accounts send through the Connect webhook, with its own secret.
  body = event("account.updated", v1Account());
  const merchant = parse(body, sign(body, ENV.STRIPE_CONNECT_WEBHOOK_SECRET));
  assert.equal(merchant.kind, "merchant");
  assert.equal(merchant.accountRef, ACCT);
  assert.equal(merchant.state.chargesEnabled, true);

  const failed = parse(event("payment_intent.payment_failed", intent("requires_payment_method", { last_payment_error: { code: "card_declined", decline_code: "insufficient_funds", message: RAW } })));
  assert.deepEqual(failed.outcome, { status: "failed", providerRef: PI, failureCode: "insufficient_funds", failureMessage: FAILURE_WORDS.insufficient_funds });

  assert.equal(parse(event("refund.updated", { id: "re_1TestRefund000001", status: "pending" })).kind, "ignored", "still on its way");
  const refund = parse(event("refund.failed", { id: "re_1TestRefund000001", status: "failed", failure_reason: "lost_or_stolen_card" }));
  assert.deepEqual([refund.kind, refund.ok], ["refund", false]);
  assert.ok(!refund.message.includes("lost_or_stolen"));

  const dispute = parse(
    event("charge.dispute.funds_withdrawn", {
      id: "dp_1TestDispute000001",
      object: "dispute",
      amount: 10_000,
      payment_intent: PI,
      status: "needs_response",
      reason: "fraudulent",
      evidence_details: { due_by: Date.parse("2026-12-20T00:00:00Z") / 1000 },
      balance_transactions: [{ amount: -10_000, fee: 1_500 }],
    }),
  );
  assert.deepEqual(dispute, {
    id: "evt_1TestEvent00000001",
    test: true,
    kind: "dispute",
    paymentRef: PI,
    disputeRef: "dp_1TestDispute000001",
    status: "needs_response",
    reason: "fraudulent",
    amountCents: 10_000,
    feeCents: 1_500,
    respondBy: "2026-12-20T00:00:00.000Z",
    fundsWithdrawn: true,
    fundsReturned: false,
    feeReturned: false,
  });
  const won = parse(
    event("charge.dispute.closed", {
      id: "dp_1TestDispute000001",
      amount: 10_000,
      payment_intent: PI,
      status: "won",
      reason: "fraudulent",
      evidence_details: { due_by: null },
      balance_transactions: [{ amount: -10_000, fee: 1_500 }, { amount: 10_000, fee: -1_500 }],
    }),
  );
  assert.deepEqual([won.status, won.fundsReturned, won.feeReturned], ["won", true, true]);

  const payout = parse(event("payout.failed", { id: "po_1TestPayout000001", status: "failed", failure_code: "account_closed" }));
  assert.deepEqual([payout.kind, payout.status], ["payout", "failed"]);
  assert.match(payout.message, /bank refused the payout/);
  assert.deepEqual(parse(event("customer.created", { id: CUS })), { id: "evt_1TestEvent00000001", test: true, kind: "ignored", type: "customer.created" });
  // A bank check still waiting: the API's own answer already recorded it.
  assert.equal(parse(event("payment_intent.requires_action", intent("requires_action"))).kind, "ignored");
});

test("nothing here writes to the logs (no keys, tokens, client secrets or webhook bodies)", async () => {
  const printed = [];
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const name of Object.keys(saved)) console[name] = (...args) => printed.push(args.join(" "));
  try {
    const { stripe } = make({
      "paymentIntents.create": async () => {
        throw cardError({ code: "card_declined", decline_code: "generic_decline" });
      },
    });
    await stripe.charge(chargeRequest());
    const body = event("payment_intent.succeeded", intent("succeeded"));
    stripe.parseWebhook(Buffer.from(body), { "stripe-signature": sign(body) });
    assert.throws(() => stripe.parseWebhook(Buffer.from(body), { "stripe-signature": "t=1,v1=bad" }), WebhookRejected);
  } finally {
    Object.assign(console, saved);
  }
  assert.deepEqual(printed, []);
});

/* --------------------------------------------- through the real API route */

let server;
after(async () => {
  require("../dist/lib/billing/provider").setPaymentProviderForTests(null);
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("the webhook route reads Stripe's signature over the raw body (bad ones 400; another mode's events ignored)", async () => {
  const { app } = require("../dist/app");
  const provider = require("../dist/lib/billing/provider");
  provider.setPaymentProviderForTests(make({}).stripe);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/billing/webhook/stripe`;
  const post = (body, header) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(header ? { "Stripe-Signature": header } : {}) }, body });

  const live = event("payment_intent.succeeded", intent("succeeded"), { livemode: true });
  let r = await post(live, sign(live));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { received: true, ignored: "mode" }, "a live event never changes test books");

  r = await post(live, sign(live, ["whsec", "x".repeat(32)].join("_")));
  assert.equal(r.status, 400);
  const answer = await r.text();
  assert.ok(!answer.includes("evt_") && !answer.includes(PI), "never echoes the event back");
  assert.equal((await post(live)).status, 400);
});
