/**
 * The same half-up rule as public.billing_rate:
 * (amount * bps + 5000) / 10000, plus the fixed cents, then the cap.
 * A cap of 0 means no cap. The fee is never more than the amount.
 */
export function billingRateCents(amountCents: number, rate: { bps: number; fixed: number; cap: number }): number {
  if (!Number.isFinite(amountCents) || amountCents <= 0) return 0;
  let fee = Math.floor((amountCents * rate.bps + 5000) / 10_000) + rate.fixed;
  if (rate.cap > 0) fee = Math.min(fee, rate.cap);
  return Math.max(0, Math.min(fee, amountCents));
}
