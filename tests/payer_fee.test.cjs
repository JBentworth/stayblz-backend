// Payer service fee, credit surcharge cap, debit/unknown funding, and blocked states.
const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const {
  SERVICE_FEE_LABEL,
  CREDIT_CARD_SURCHARGE_LABEL,
  quotePayerPayment,
  quotePayerMethods,
  payerFeesOn,
} = require("../dist/lib/billing/payerFee");
const { quoteBarnPayment } = require("../dist/lib/billing/platformFee");

const ach = (invoiceCents, extra) => quotePayerPayment({ invoiceCents, channel: "bank", ...extra });
const debit = (invoiceCents, extra) => quotePayerPayment({ invoiceCents, channel: "card", funding: "debit", ...extra });
const credit = (invoiceCents, extra) => quotePayerPayment({ invoiceCents, channel: "card", funding: "credit", ...extra });

test("the flag is on only for the exact value on", () => {
  assert.equal(payerFeesOn({}), false);
  assert.equal(payerFeesOn({ FEATURE_PAYER_FEES: "ON" }), false);
  assert.equal(payerFeesOn({ FEATURE_PAYER_FEES: "on" }), true);
});

test("the payer label is Service fee", () => {
  assert.equal(SERVICE_FEE_LABEL, "Service fee");
  assert.equal(ach(200_000).label, "Service fee");
  assert.equal(quotePayerMethods(200_000).bank.recommended, true);
  assert.equal(quotePayerMethods(200_000).credit.recommended, false);
});

test("ACH service fee is 1% with a $1 minimum and no cap", () => {
  const large = ach(200_000);
  assert.equal(large.serviceFeeCents, 2_000);
  assert.equal(large.totalCents, 202_000);
  assert.equal(large.barnReceivesCents, 200_000);
  assert.equal(large.applicationFeeCents, 2_000);
  assert.equal(large.estimatedStripeCostCents, 500);
  assert.equal(large.estimatedStayblzNetCents, 1_500);

  const small = ach(5_000);
  assert.equal(small.serviceFeeCents, 100);
  assert.equal(small.totalCents, 5_100);
  assert.equal(small.barnReceivesCents, 5_000);

  const huge = ach(10_000_000);
  assert.equal(huge.serviceFeeCents, 100_000);
  assert.equal(huge.totalCents, 10_100_000);
});

test("credit $2,000 pays a $20 service fee and a $40 surcharge", () => {
  const q = credit(200_000);
  assert.equal(q.serviceFeeCents, 2_000);
  assert.equal(q.surchargeCents, 4_000);
  assert.equal(q.totalCents, 206_000);
  assert.equal(q.lines[0].label, SERVICE_FEE_LABEL);
  assert.equal(q.lines[1].label, CREDIT_CARD_SURCHARGE_LABEL);
  assert.ok(q.serviceFeeCents + q.surchargeCents <= 6_000);
});

test("a $20 credit payment caps the service fee and charges no surcharge", () => {
  const q = credit(2_000);
  assert.equal(q.serviceFeeCents, 60);
  assert.equal(q.surchargeCents, 0);
  assert.equal(q.totalCents, 2_060);
});

test("debit, prepaid, and unknown pay the service fee only", () => {
  for (const funding of ["debit", "prepaid", "unknown", null]) {
    const q = quotePayerPayment({ invoiceCents: 200_000, channel: "card", funding });
    assert.equal(q.surchargeCents, 0, String(funding));
    assert.equal(q.serviceFeeCents, 2_000, String(funding));
    assert.equal(q.totalCents, 202_000, String(funding));
    assert.equal(q.cardWithoutSurcharge, true, String(funding));
  }
  const paid = debit(200_000);
  assert.equal(paid.barnCoveredCents, 5_858 + 30 + 1_000);
  assert.equal(paid.applicationFeeCents, 2_000 + paid.barnCoveredCents);
  assert.equal(paid.barnReceivesCents, 200_000 - paid.barnCoveredCents);
});

test("CT credit and debit keep the service fee and drop the credit surcharge", () => {
  const ctCredit = credit(200_000, { billingState: "CT" });
  assert.equal(ctCredit.surchargeCents, 0);
  assert.equal(ctCredit.serviceFeeCents, 2_000);
  assert.equal(ctCredit.totalCents, 202_000);
  assert.equal(ctCredit.cardWithoutSurcharge, true);

  const ctDebit = debit(200_000, { billingState: "ct" });
  assert.equal(ctDebit.surchargeCents, 0);
  assert.equal(ctDebit.totalCents, 202_000);
  assert.equal(ctDebit.barnReceivesCents, debit(200_000).barnReceivesCents);
});

test("flag-off quotes stay on the current barn schedule", () => {
  const current = quoteBarnPayment({ invoiceCents: 50_000, channel: "card", funding: "credit", billingState: "KY", passCardFees: true });
  assert.equal(current.cardFeeCents, 1_500);
  assert.equal(quoteBarnPayment({ invoiceCents: 50_000, channel: "bank", passCardFees: true }).cardFeeCents, 0);
});
