// Card surcharge, Stayblz platform fee, and the destination-charge fee that keeps the platform whole.
const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { platformFeeConfig, quoteBarnPayment, cardSurchargeCents, stripeCardFeeCents } = require("../dist/lib/billing/platformFee");
const { chargeRequest } = require("../dist/lib/billing/engine");

const quote = (invoiceCents, extra) =>
  quoteBarnPayment({ invoiceCents, channel: "card", funding: "credit", billingState: "KY", passCardFees: true, ...extra });

test("a $1.00 credit card is capped at 3 cents, and the barn covers the Stripe fee the cap does not", () => {
  const q = quote(100);
  assert.equal(q.cardFeeCents, 3);
  assert.equal(q.totalCents, 103);
  assert.equal(q.platformFeeCents, 1);
  assert.equal(q.stripeFeeCents, 33);
  assert.equal(q.applicationFeeCents, 34);
  assert.equal(q.totalCents - q.applicationFeeCents, 69);
});

test("a $500 credit card stops at the 3% cap; debit and ACH add no client fee", () => {
  const credit = quote(50_000);
  assert.equal(credit.cardFeeCents, 1500);
  assert.equal(credit.totalCents, 51_500);
  assert.equal(credit.applicationFeeCents, 2024);
  assert.equal(credit.applicationFeeCents - credit.stripeFeeCents, 500, "platform keeps the 1% after Stripe's fee");

  const debit = quote(50_000, { funding: "debit" });
  assert.equal(debit.cardFeeCents, 0);
  assert.equal(debit.totalCents, 50_000);
  assert.equal(debit.applicationFeeCents, 1980);

  const prepaid = quote(50_000, { funding: "prepaid" });
  assert.equal(prepaid.cardFeeCents, 0);

  const ach = quoteBarnPayment({ invoiceCents: 50_000, channel: "bank", passCardFees: true });
  assert.equal(ach.cardFeeCents, 0);
  assert.equal(ach.stripeFeeCents, 400);
  assert.equal(ach.applicationFeeCents, 900);

  const smallAch = quoteBarnPayment({ invoiceCents: 100, channel: "bank", passCardFees: true });
  assert.equal(smallAch.applicationFeeCents, 2);
});

test("blocked states, a barn toggle off, and unknown funding do not surcharge", () => {
  assert.equal(quote(50_000, { billingState: "CT" }).cardFeeCents, 0);
  assert.equal(quote(50_000, { billingState: "ma" }).cardFeeCents, 0);
  assert.equal(quote(50_000, { passCardFees: false }).cardFeeCents, 0);
  assert.equal(quote(50_000, { funding: "unknown" }).cardFeeCents, 0);
  assert.equal(platformFeeConfig({}).blockedStates.join(","), "CT,MA");
});

test("the surcharge gross-up covers Stripe when the cap does not bind", () => {
  const invoice = 10_000;
  const fee = cardSurchargeCents(invoice);
  assert.ok(fee <= 300);
  assert.ok(fee >= stripeCardFeeCents(invoice + fee) || fee === 300);
  const q = quote(invoice);
  assert.ok(q.applicationFeeCents < q.totalCents);
  assert.equal(q.applicationFeeCents - q.stripeFeeCents, q.platformFeeCents);
});

test("a barn charge request records the application fee and the platform rate", () => {
  const request = chargeRequest(
    {
      paymentId: "11111111-1111-4111-8111-111111111111",
      invoiceId: "22222222-2222-4222-8222-222222222222",
      amount: 10_000,
      currency: "usd",
      fee: 390,
      channel: "card",
      provider: "stripe",
      test: true,
      auto: false,
      methodRef: "pm_card",
      methodType: "card",
      methodId: null,
      accountId: null,
      stableId: "33333333-3333-4333-8333-333333333333",
      providerRef: null,
      needsAction: false,
      createdAt: "2026-12-24T00:00:00.000Z",
      expMonth: 12,
      expYear: 2030,
      customerRef: null,
      merchantRef: "acct_test",
      statementName: "Barn",
      invoiceNumber: "BR-0001",
      issuer: "stable",
    },
    false,
  );
  assert.equal(request.merchant.feeCents, 390);
  assert.equal(request.metadata.stayblz_fee_cents, "390");
  assert.equal(request.metadata.fee_bps, "100");
});
