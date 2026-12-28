/**
 * Barn invoice fees.
 *
 * Client card surcharge (credit cards only): grossed up so the charge covers Stripe's card fee,
 * then capped. Debit, prepaid, ACH, blocked billing states, and a barn that turns the toggle off
 * pay no surcharge.
 *
 * Stayblz platform fee: 1% of the invoice, taken from the barn. application_fee_amount is that
 * platform fee plus the Stripe fee the platform will pay, so a successful payment does not leave
 * Stayblz out of pocket. A collected card surcharge is part of that application fee.
 */

export interface PlatformFeeConfig {
  platformBps: number;
  platformMinCents: number;
  platformMaxCents: number | null;
  cardBps: number;
  cardFixedCents: number;
  surchargeMaxBps: number;
  achBps: number;
  achCapCents: number;
  blockedStates: string[];
  passCardFeesDefault: boolean;
}

export interface FeeQuoteInput {
  invoiceCents: number;
  channel: "card" | "bank" | "keyed" | "reader" | "offline";
  funding?: string | null;
  billingState?: string | null;
  passCardFees: boolean;
}

export interface FeeQuote {
  invoiceCents: number;
  cardFeeCents: number;
  totalCents: number;
  platformFeeCents: number;
  stripeFeeCents: number;
  applicationFeeCents: number;
  surchargeApplied: boolean;
  funding: string | null;
  blockedState: boolean;
}

function whole(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

export function platformFeeConfig(env: NodeJS.ProcessEnv = process.env): PlatformFeeConfig {
  const maxRaw = env.STAYBLZ_PLATFORM_FEE_MAX_CENTS;
  const blocked = (env.STAYBLZ_SURCHARGE_BLOCKED_STATES ?? "CT,MA")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => /^[A-Z]{2}$/.test(s));
  return {
    platformBps: whole(env.STAYBLZ_PLATFORM_FEE_BPS, 100, 0, 10_000),
    platformMinCents: whole(env.STAYBLZ_PLATFORM_FEE_MIN_CENTS, 0, 0, 100_000_000),
    platformMaxCents: maxRaw === undefined || maxRaw.trim() === "" ? null : whole(maxRaw, 0, 0, 100_000_000),
    cardBps: whole(env.STAYBLZ_CARD_FEE_PERCENT_BPS, 290, 0, 10_000),
    cardFixedCents: whole(env.STAYBLZ_CARD_FEE_FIXED_CENTS, 30, 0, 100_000),
    surchargeMaxBps: whole(env.STAYBLZ_SURCHARGE_MAX_BPS, 300, 0, 10_000),
    achBps: whole(env.STAYBLZ_ACH_FEE_PERCENT_BPS, 80, 0, 10_000),
    achCapCents: whole(env.STAYBLZ_ACH_FEE_CAP_CENTS, 500, 0, 100_000),
    blockedStates: blocked.length ? blocked : ["CT", "MA"],
    passCardFeesDefault: env.STAYBLZ_PASS_CARD_FEES !== "off",
  };
}

export function platformFeeCents(amountCents: number, config: PlatformFeeConfig = platformFeeConfig()): number {
  if (!Number.isInteger(amountCents) || amountCents <= 1) return 0;
  let fee = Math.round((amountCents * config.platformBps) / 10_000);
  if (fee < config.platformMinCents) fee = config.platformMinCents;
  if (config.platformMaxCents !== null && fee > config.platformMaxCents) fee = config.platformMaxCents;
  if (fee < 0) fee = 0;
  if (fee >= amountCents) fee = amountCents - 1;
  return fee;
}

export function stripeCardFeeCents(amountCents: number, config: PlatformFeeConfig = platformFeeConfig()): number {
  if (!Number.isInteger(amountCents) || amountCents <= 0) return 0;
  return Math.round((amountCents * config.cardBps) / 10_000) + config.cardFixedCents;
}

export function stripeAchFeeCents(amountCents: number, config: PlatformFeeConfig = platformFeeConfig()): number {
  if (!Number.isInteger(amountCents) || amountCents <= 0) return 0;
  const fee = Math.round((amountCents * config.achBps) / 10_000);
  return Math.min(fee, config.achCapCents);
}

/** Smallest surcharge, up to the cap, so the charged total still covers Stripe's card fee. */
export function cardSurchargeCents(invoiceCents: number, config: PlatformFeeConfig = platformFeeConfig()): number {
  if (!Number.isInteger(invoiceCents) || invoiceCents <= 0) return 0;
  const cap = Math.round((invoiceCents * config.surchargeMaxBps) / 10_000);
  let fee = 0;
  for (let i = 0; i < 12; i++) {
    const next = Math.min(cap, stripeCardFeeCents(invoiceCents + fee, config));
    if (next === fee) break;
    fee = next;
  }
  return Math.max(0, fee);
}

export function stateBlocked(state: string | null | undefined, config: PlatformFeeConfig = platformFeeConfig()): boolean {
  if (!state) return false;
  return config.blockedStates.includes(state.trim().toUpperCase());
}

export function quoteBarnPayment(input: FeeQuoteInput, config: PlatformFeeConfig = platformFeeConfig()): FeeQuote {
  const invoiceCents = input.invoiceCents;
  const funding = input.funding ? input.funding.toLowerCase() : null;
  const blocked = stateBlocked(input.billingState, config);
  const cardChannel = input.channel === "card" || input.channel === "keyed" || input.channel === "reader";
  const surchargeApplied =
    cardChannel && input.passCardFees && funding === "credit" && !blocked && invoiceCents > 0;
  const cardFeeCents = surchargeApplied ? cardSurchargeCents(invoiceCents, config) : 0;
  const totalCents = invoiceCents + cardFeeCents;
  const platform = input.channel === "offline" ? 0 : platformFeeCents(invoiceCents, config);
  const stripeFee = input.channel === "offline" ? 0 : input.channel === "bank" ? stripeAchFeeCents(invoiceCents, config) : stripeCardFeeCents(totalCents, config);
  let application = platform + stripeFee;
  // The collected surcharge is already inside stripeFee when the surcharge covers it. If the cap
  // left a shortfall, stripeFee is still the full Stripe fee, so the barn covers the gap.
  if (application >= totalCents && totalCents > 0) application = totalCents - 1;
  if (application < 0) application = 0;
  return {
    invoiceCents,
    cardFeeCents,
    totalCents,
    platformFeeCents: platform,
    stripeFeeCents: stripeFee,
    applicationFeeCents: input.channel === "offline" ? 0 : application,
    surchargeApplied: surchargeApplied && cardFeeCents > 0,
    funding,
    blockedState: blocked,
  };
}

/** Kept for the earlier deduct-only helper name used by charge metadata. */
export function clientChargeCents(amountCents: number): number {
  return amountCents;
}
