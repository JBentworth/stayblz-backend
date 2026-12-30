import type { Request } from "express";
import { supabase } from "../supabase";
import { visitorAddress } from "../clientAddress";
import { BillingError } from "./errors";
import { quoteBarnPayment } from "./platformFee";
import { payerFeesOn, quotePayerMethods, quotePayerPayment } from "./payerFee";
import { cardSurchargeReady, passCardFeesFor, savedMethod, type Channel } from "./engine";
import { currentInvoiceDue, invoiceEditReady } from "./invoiceEdit";
import { paymentProvider } from "./provider";
import { CARD_SURCHARGE_TERMS_VERSION, recordUserBillingConsent } from "./consents";
import * as input from "./input";

export interface FeeAcceptance {
  acceptedTotalCents?: unknown;
  acceptedSurchargeCents?: unknown;
  feeTermsVersion?: unknown;
}

export function feeRequestMeta(req: Request) {
  const agent = req.get("user-agent");
  return {
    ip: visitorAddress(req),
    userAgent: agent ? agent.slice(0, 300) : null,
  };
}

export async function quoteInvoiceFee(opts: {
  invoiceId: string;
  due: number;
  stableId: string | null;
  issuer: string;
  channel: Channel;
  funding?: string | null;
  billingState?: string | null;
}) {
  const ready = await cardSurchargeReady();
  const { data: inv } = await supabase.from("billing_invoices").select("updated_at").eq("id", opts.invoiceId).maybeSingle();
  const updatedAt = (inv?.updated_at as string | undefined) ?? null;
  if (payerFeesOn() && opts.issuer === "stable") {
    const quote = quotePayerPayment({
      invoiceCents: opts.due,
      channel: opts.channel,
      funding: opts.funding ?? null,
      billingState: opts.billingState ?? null,
    });
    return {
      label: quote.label,
      invoiceCents: quote.invoiceCents,
      subtotalCents: quote.invoiceCents,
      feeCents: quote.payerFeeCents,
      cardFeeCents: quote.payerFeeCents,
      serviceFeeCents: quote.serviceFeeCents,
      surchargeCents: quote.surchargeCents,
      totalCents: quote.totalCents,
      lines: quote.lines,
      recommended: opts.channel === "bank",
      surchargeApplied: quote.surchargeCents > 0,
      cardWithoutSurcharge: quote.cardWithoutSurcharge,
      funding: quote.funding,
      collecting: ready,
      feeTermsVersion: CARD_SURCHARGE_TERMS_VERSION,
      termsVersion: CARD_SURCHARGE_TERMS_VERSION,
      due: quote.invoiceCents,
      updatedAt,
      payerFees: true,
      methods: quotePayerMethods(opts.due, opts.billingState ?? null),
    };
  }
  const quote = quoteBarnPayment({
    invoiceCents: opts.due,
    channel: opts.channel,
    funding: opts.funding ?? null,
    billingState: opts.billingState ?? null,
    passCardFees: ready && opts.issuer === "stable" && (await passCardFeesFor(opts.stableId)),
  });
  return {
    label: "Card processing fee",
    invoiceCents: quote.invoiceCents,
    cardFeeCents: quote.cardFeeCents,
    totalCents: quote.totalCents,
    surchargeApplied: quote.surchargeApplied,
    funding: quote.funding,
    collecting: ready,
    feeTermsVersion: CARD_SURCHARGE_TERMS_VERSION,
    termsVersion: CARD_SURCHARGE_TERMS_VERSION,
    due: quote.invoiceCents,
    updatedAt,
  };
}

export async function inspectQuoteMethod(opts: {
  userId?: string | null;
  methodId?: unknown;
  paymentMethod?: unknown;
  token?: unknown;
  type?: unknown;
}): Promise<{ channel: "card" | "bank"; funding: string | null; billingState: string | null; last4: string | null }> {
  const provider = paymentProvider();
  if (typeof opts.methodId === "string" && input.isUuid(opts.methodId)) {
    if (!opts.userId) throw new BillingError(401, "sign_in", "Sign in to use a saved card.");
    const saved = await savedMethod(opts.userId, opts.methodId);
    const details = provider.inspectMethod ? await provider.inspectMethod(saved.provider_ref) : null;
    return {
      channel: saved.type === "bank" ? "bank" : "card",
      funding: details?.funding ?? null,
      billingState: details?.billingState ?? null,
      last4: saved.last4 ?? null,
    };
  }
  const token =
    typeof opts.paymentMethod === "string" && opts.paymentMethod.length <= 200
      ? opts.paymentMethod
      : typeof opts.token === "string" && opts.token.length <= 200
        ? opts.token
        : null;
  let channel: "card" | "bank" = opts.type === "bank" ? "bank" : "card";
  if (!token) return { channel, funding: null, billingState: null, last4: null };
  const details = provider.inspectMethod ? await provider.inspectMethod(token) : await provider.describe({ token, type: channel });
  if (!details) throw new BillingError(400, "invalid_method", "This card or bank account can't be used. Check the details and try again.");
  channel = details.type === "bank" ? "bank" : "card";
  return {
    channel,
    funding: details.funding ?? null,
    billingState: details.billingState ?? null,
    last4: details.last4 ?? null,
  };
}

export async function requireFeeAcceptance(opts: {
  invoiceId: string;
  due: number;
  stableId: string | null;
  issuer: string;
  channel: Channel;
  funding?: string | null;
  billingState?: string | null;
  body: FeeAcceptance;
  auto?: boolean;
}) {
  // Keep the caller's due for quoting. Only refuse when this barn invoice's unpaid balance
  // changed after the route loaded it, so a stale quote cannot pay a different total.
  // Unchanged invoices, zero-fee cards, bank, autopay, and non-stable bills stay on the old path.
  if (!opts.auto && opts.issuer === "stable" && (await invoiceEditReady())) {
    const freshDue = await currentInvoiceDue(opts.invoiceId);
    if (freshDue != null && freshDue !== opts.due) {
      throw new BillingError(409, "invoice_changed", "This invoice changed. Refresh and confirm the new total before paying.", {
        invoiceCents: freshDue,
        feeTermsVersion: CARD_SURCHARGE_TERMS_VERSION,
      });
    }
  }
  const quote = await quoteInvoiceFee(opts);
  if (opts.auto || quote.cardFeeCents <= 0) return quote;
  const total = opts.body.acceptedTotalCents;
  const surcharge = opts.body.acceptedSurchargeCents;
  const version = opts.body.feeTermsVersion;
  const payerFees = "payerFees" in quote && quote.payerFees === true;
  // A debit card can cost less than the credit total the payer was shown. Never charge more than that shown total.
  const totalOk = payerFees ? typeof total === "number" && quote.totalCents <= total : total === quote.totalCents;
  const feeOk = payerFees ? typeof surcharge === "number" && quote.cardFeeCents <= surcharge : surcharge === quote.cardFeeCents;
  if (!totalOk || !feeOk || version !== CARD_SURCHARGE_TERMS_VERSION) {
    throw new BillingError(400, "fee_acceptance_required", "Confirm the fee and the total before paying.", {
      invoiceCents: quote.invoiceCents,
      cardFeeCents: quote.cardFeeCents,
      totalCents: quote.totalCents,
      feeTermsVersion: CARD_SURCHARGE_TERMS_VERSION,
      label: quote.label,
    });
  }
  return quote;
}

export async function storeFeeAcceptance(opts: {
  paymentId: string;
  userId: string | null;
  stableId: string | null;
  quote: { invoiceCents: number; cardFeeCents: number; totalCents: number; label?: string };
  last4?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}) {
  if (opts.quote.cardFeeCents <= 0) return;
  const patch = {
    accepted_total_cents: opts.quote.totalCents,
    accepted_surcharge_cents: opts.quote.cardFeeCents,
    fee_terms_version: CARD_SURCHARGE_TERMS_VERSION,
    accepted_at: new Date().toISOString(),
    accepted_ip: opts.ip && opts.ip !== "unknown" ? opts.ip.slice(0, 80) : null,
    accepted_user_agent: opts.userAgent ? opts.userAgent.slice(0, 300) : null,
  };
  const { error } = await supabase.from("billing_payments").update(patch).eq("id", opts.paymentId);
  if (error && !/accepted_total_cents|schema cache|does not exist/i.test(String(error.message ?? ""))) {
    throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
  }
  if (opts.userId) {
    await recordUserBillingConsent({
      userId: opts.userId,
      stableId: opts.stableId,
      consentKind: "card_surcharge",
      termsVersion: CARD_SURCHARGE_TERMS_VERSION,
      disclosureSummary: `${opts.quote.label ?? "Card processing fee"} ${opts.quote.cardFeeCents} cents on a ${opts.quote.invoiceCents} cent invoice.`,
      amountCents: opts.quote.totalCents,
      surchargeCents: opts.quote.cardFeeCents,
      paymentMethodLast4: opts.last4 ?? null,
      ip: opts.ip,
      userAgent: opts.userAgent,
      metadata: { paymentId: opts.paymentId },
    });
  }
}
