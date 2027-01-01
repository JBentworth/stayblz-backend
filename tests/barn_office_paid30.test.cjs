const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
const { paid30NetCents, paymentBreakdown } = require("../dist/lib/billing/payoutBalance");

test("SB-101: paid30 is the barn net after processing and the Stayblz fee", () => {
  const payment = {
    id: "pay-1",
    amount: 1030,
    fee: 70,
    net: 960,
    refunded: 0,
    cardFee: 30,
    platformFee: 30,
    invoiceAmount: 1000,
    status: "succeeded",
    createdAt: "2027-01-01T18:00:00Z",
  };
  assert.equal(paymentBreakdown(payment).remaining, 960);
  assert.equal(paid30NetCents([payment], "2026-12-02"), 960);
  assert.equal(paid30NetCents([{ ...payment, status: "failed" }], "2026-12-02"), 0);
});
