/**
 * Payer fees behind FEATURE_PAYER_FEES. Flag off leaves platformFee.ts unchanged.
 *
 * Rounding is half up to the cent on positive integer cents:
 *   round(amountCents * bps) = floor((amountCents * bps + 5000) / 10000)
 *
 * Service fee, every method: max(round(invoice * SERVICE_FEE_BPS), SERVICE_FEE_MIN). No cap.
 * In CT/MA the service fee applies unless STAYBLZ_SERVICE_FEE_IN_BLOCKED_STATES is off.
 *
 * Credit only: configured surcharge = min(round(invoice * SURCHARGE_BPS) + FIXED, round(invoice * SURCHARGE_MAX)).
 * Combined cap = round(invoice * CREDIT_PAYER_TOTAL_CAP_BPS). Service fee is taken first.
 * If the service fee alone is over that cap, the credit service fee is reduced to the cap and the surcharge is 0.
 * Otherwise surcharge = min(configured surcharge, cap - service fee), not below 0.
 *
 * Debit, prepaid, and unknown funding pay the service fee only. Unknown counts as debit.
 * The barn covers card cost the payer did not pay, plus the barn card percent on card payments.
 * ACH barn fee defaults to 0.
 *
 * Destination charge: the PaymentIntent amount is the payer total. application_fee_amount is the
 * service fee, plus the credit surcharge, plus barn-covered amounts. The barn receives the invoice
 * minus barn-covered amounts.
 */

import { platformFeeConfig, stateBlocked, type PlatformFeeConfig } from "./platformFee";

/** Payer-facing label. Change it here only. */
export const SERVICE_FEE_LABEL = "Service fee";
export const CREDIT_CARD_SURCHARGE_LABEL = "Credit card surcharge";

export interface PayerFeeConfig {
  serviceBps: number;
  serviceMinCents: number;
  serviceFeeInBlockedStates: boolean;
  surchargeBps: number;
  surchargeFixedCents: number;
  surchargeMaxBps: number;
  creditTotalCapBps: number;
  barnAchBps: number;
  barnCardBps: number;
  barnDebitCostBps: number;
  barnDebitCostFixedCents: number;
  blockedStates: string[];
  stripeAchBps: number;
  stripeAchCapCents: number;
  stripeCardBps: number;
  stripeCardFixedCents: number;
}

export interface FeeLine {
  label: string;
  amountCents: number;
}

export interface MethodFeeQuote {
  method: "bank" | "debit" | "credit";
  subtotalCents: number;
  feeCents: number;
  totalCents: number;
  label: string;
  recommended: boolean;
  lines: FeeLine[];
}

export interface PayerFeeQuoteInput {
  invoiceCents: number;
  channel: "card" | "bank" | "keyed" | "reader" | "offline";
  funding?: string | null;
  billingState?: string | null;
}

export interface PayerFeeQuote {
  invoiceCents: number;
  serviceFeeCents: number;
  surchargeCents: number;
  payerFeeCents: number;
  barnCoveredCents: number;
  barnFeeCents: number;
  totalCents: number;
  applicationFeeCents: number;
  barnReceivesCents: number;
  label: string;
  lines: FeeLine[];
  funding: string | null;
  credit: boolean;
  blockedState: boolean;
  cardWithoutSurcharge: boolean;
  estimatedStripeCostCents: number;
  estimatedStayblzNetCents: number;
  methods: { bank: MethodFeeQuote; debit: MethodFeeQuote; credit: MethodFeeQuote };
}

function whole(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/** Half-up to the cent. */
export function roundHalfUpBps(amountCents: number, bps: number): number {
  if (!Number.isInteger(amountCents) || amountCents <= 0 || !Number.isInteger(bps) || bps <= 0) return 0;
  return Math.floor((amountCents * bps + 5000) / 10000);
}

export function payerFeesOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.FEATURE_PAYER_FEES ?? "").trim() === "on";
}

export function payerFeeConfig(env: NodeJS.ProcessEnv = process.env, platform: PlatformFeeConfig = platformFeeConfig(env)): PayerFeeConfig {
  const blockedRaw = (env.STAYBLZ_SERVICE_FEE_IN_BLOCKED_STATES ?? "on").trim().toLowerCase();
  return {
    serviceBps: whole(env.STAYBLZ_SERVICE_FEE_BPS, 100, 0, 10_000),
    serviceMinCents: whole(env.STAYBLZ_SERVICE_FEE_MIN_CENTS, 100, 0, 100_000),
    serviceFeeInBlockedStates: blockedRaw !== "off" && blockedRaw !== "false" && blockedRaw !== "0",
    surchargeBps: whole(env.STAYBLZ_CARD_SURCHARGE_BPS, 299, 0, 10_000),
    surchargeFixedCents: whole(env.STAYBLZ_CARD_SURCHARGE_FIXED_CENTS, 30, 0, 100_000),
    surchargeMaxBps: platform.surchargeMaxBps,
    creditTotalCapBps: whole(env.STAYBLZ_CREDIT_PAYER_TOTAL_CAP_BPS, 300, 0, 10_000),
    barnAchBps: whole(env.STAYBLZ_BARN_FEE_ACH_BPS, 0, 0, 10_000),
    barnCardBps: whole(env.STAYBLZ_BARN_FEE_CARD_BPS, 50, 0, 10_000),
    barnDebitCostBps: whole(env.STAYBLZ_BARN_DEBIT_COST_BPS, 290, 0, 10_000),
    barnDebitCostFixedCents: whole(env.STAYBLZ_BARN_DEBIT_COST_FIXED_CENTS, 30, 0, 100_000),
    blockedStates: platform.blockedStates,
    stripeAchBps: platform.achBps,
    stripeAchCapCents: platform.achCapCents,
    stripeCardBps: platform.cardBps,
    stripeCardFixedCents: platform.cardFixedCents,
  };
}

export function serviceFeeCents(invoiceCents: number, config: PayerFeeConfig = payerFeeConfig()): number {
  if (!Number.isInteger(invoiceCents) || invoiceCents <= 0) return 0;
  return Math.max(roundHalfUpBps(invoiceCents, config.serviceBps), config.serviceMinCents);
}

export function configuredCreditSurchargeCents(invoiceCents: number, config: PayerFeeConfig = payerFeeConfig()): number {
  if (!Number.isInteger(invoiceCents) || invoiceCents <= 0) return 0;
  const raw = roundHalfUpBps(invoiceCents, config.surchargeBps) + config.surchargeFixedCents;
  return Math.min(raw, roundHalfUpBps(invoiceCents, config.surchargeMaxBps));
}

/** Credit service fee and surcharge after the combined cap. Service fee is applied first. */
export function creditPayerFees(invoiceCents: number, serviceCents: number, config: PayerFeeConfig = payerFeeConfig()) {
  const cap = roundHalfUpBps(invoiceCents, config.creditTotalCapBps);
  if (serviceCents > cap) return { serviceFeeCents: cap, surchargeCents: 0 };
  const room = Math.max(0, cap - serviceCents);
  return { serviceFeeCents: serviceCents, surchargeCents: Math.min(configuredCreditSurchargeCents(invoiceCents, config), room) };
}

export function cardCostCents(chargedCents: number, config: PayerFeeConfig = payerFeeConfig()): number {
  if (!Number.isInteger(chargedCents) || chargedCents <= 0) return 0;
  return roundHalfUpBps(chargedCents, config.barnDebitCostBps) + config.barnDebitCostFixedCents;
}

function stripeCostCents(channel: "bank" | "card", totalCents: number, config: PayerFeeConfig): number {
  if (totalCents <= 0) return 0;
  if (channel === "bank") return Math.min(roundHalfUpBps(totalCents, config.stripeAchBps), config.stripeAchCapCents);
  return roundHalfUpBps(totalCents, config.stripeCardBps) + config.stripeCardFixedCents;
}

function linesFor(serviceFeeCents: number, surchargeCents: number): FeeLine[] {
  const lines: FeeLine[] = [];
  if (serviceFeeCents > 0) lines.push({ label: SERVICE_FEE_LABEL, amountCents: serviceFeeCents });
  if (surchargeCents > 0) lines.push({ label: CREDIT_CARD_SURCHARGE_LABEL, amountCents: surchargeCents });
  return lines;
}

function methodQuote(method: MethodFeeQuote["method"], invoiceCents: number, serviceFee: number, surcharge: number, recommended: boolean): MethodFeeQuote {
  const feeCents = serviceFee + surcharge;
  return {
    method,
    subtotalCents: invoiceCents,
    feeCents,
    totalCents: invoiceCents + feeCents,
    label: surcharge > 0 ? CREDIT_CARD_SURCHARGE_LABEL : SERVICE_FEE_LABEL,
    recommended,
    lines: linesFor(serviceFee, surcharge),
  };
}

function applicationFee(totalCents: number, raw: number): number {
  let fee = Math.max(0, raw);
  if (totalCents > 0 && fee >= totalCents) fee = totalCents - 1;
  return fee;
}

function isCredit(funding: string | null | undefined): boolean {
  return (funding ?? "").toLowerCase() === "credit";
}

export function quotePayerMethods(invoiceCents: number, billingState?: string | null, config: PayerFeeConfig = payerFeeConfig()) {
  const bank = quotePayerPayment({ invoiceCents, channel: "bank", billingState }, config);
  const debit = quotePayerPayment({ invoiceCents, channel: "card", funding: "debit", billingState }, config);
  const credit = quotePayerPayment({ invoiceCents, channel: "card", funding: "credit", billingState }, config);
  return {
    bank: methodQuote("bank", invoiceCents, bank.serviceFeeCents, 0, true),
    debit: methodQuote("debit", invoiceCents, debit.serviceFeeCents, 0, false),
    credit: methodQuote("credit", invoiceCents, credit.serviceFeeCents, credit.surchargeCents, false),
  };
}

export function quotePayerPayment(input: PayerFeeQuoteInput, config: PayerFeeConfig = payerFeeConfig()): PayerFeeQuote {
  const invoiceCents = Number.isInteger(input.invoiceCents) && input.invoiceCents > 0 ? input.invoiceCents : 0;
  const funding = input.funding ? input.funding.toLowerCase() : null;
  const blocked = stateBlocked(input.billingState, { blockedStates: config.blockedStates } as PlatformFeeConfig);
  const methods = quotePayerMethodsSafe(invoiceCents, input.billingState ?? null, config);
  const empty = (label: string): PayerFeeQuote => ({
    invoiceCents,
    serviceFeeCents: 0,
    surchargeCents: 0,
    payerFeeCents: 0,
    barnCoveredCents: 0,
    barnFeeCents: 0,
    totalCents: invoiceCents,
    applicationFeeCents: 0,
    barnReceivesCents: invoiceCents,
    label,
    lines: [],
    funding,
    credit: false,
    blockedState: blocked,
    cardWithoutSurcharge: false,
    estimatedStripeCostCents: 0,
    estimatedStayblzNetCents: 0,
    methods,
  });
  if (input.channel === "offline" || invoiceCents <= 0) return empty("");

  const serviceApplies = !blocked || config.serviceFeeInBlockedStates;
  const rawService = serviceApplies ? serviceFeeCents(invoiceCents, config) : 0;
  const cardChannel = input.channel !== "bank";
  const credit = cardChannel && isCredit(funding) && !blocked;
  const creditFees = credit ? creditPayerFees(invoiceCents, rawService, config) : { serviceFeeCents: rawService, surchargeCents: 0 };
  const service = creditFees.serviceFeeCents;
  const surcharge = creditFees.surchargeCents;
  const payerFee = service + surcharge;
  const total = invoiceCents + payerFee;
  const barnFee = cardChannel ? roundHalfUpBps(invoiceCents, config.barnCardBps) : roundHalfUpBps(invoiceCents, config.barnAchBps);
  let barnCovered = barnFee;
  if (cardChannel) {
    const cost = cardCostCents(total, config);
    const uncovered = Math.max(0, cost - surcharge);
    barnCovered = barnFee + uncovered;
  }
  const application = applicationFee(total, payerFee + barnCovered);
  const stripe = stripeCostCents(cardChannel ? "card" : "bank", total, config);
  return {
    invoiceCents,
    serviceFeeCents: service,
    surchargeCents: surcharge,
    payerFeeCents: payerFee,
    barnCoveredCents: barnCovered,
    barnFeeCents: barnFee,
    totalCents: total,
    applicationFeeCents: application,
    barnReceivesCents: total - application,
    label: surcharge > 0 ? CREDIT_CARD_SURCHARGE_LABEL : SERVICE_FEE_LABEL,
    lines: linesFor(service, surcharge),
    funding,
    credit,
    blockedState: blocked,
    cardWithoutSurcharge: cardChannel && !credit,
    estimatedStripeCostCents: stripe,
    estimatedStayblzNetCents: application - stripe,
    methods,
  };
}

/** quotePayerMethods calls quotePayerPayment, so the methods object is built without recursing. */
function quotePayerMethodsSafe(invoiceCents: number, billingState: string | null, config: PayerFeeConfig) {
  const blocked = stateBlocked(billingState, { blockedStates: config.blockedStates } as PlatformFeeConfig);
  const serviceApplies = !blocked || config.serviceFeeInBlockedStates;
  const service = serviceApplies ? serviceFeeCents(invoiceCents, config) : 0;
  const credit = creditPayerFees(invoiceCents, service, config);
  const creditService = blocked ? service : credit.serviceFeeCents;
  const creditSurcharge = blocked ? 0 : credit.surchargeCents;
  return {
    bank: methodQuote("bank", invoiceCents, service, 0, true),
    debit: methodQuote("debit", invoiceCents, service, 0, false),
    credit: methodQuote("credit", invoiceCents, creditService, creditSurcharge, false),
  };
}
