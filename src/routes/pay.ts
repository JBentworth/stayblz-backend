import { Router, type Request, type Response } from "express";
import { optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { supabase } from "../lib/supabase";
import { BillingError, rpc, sendBillingError } from "../lib/billing/errors";
import { canPayOnline, checkPayment, payInvoice, savedMethod, startGuestBankPayment, type InvoiceJson } from "../lib/billing/engine";
import { guestAchOn } from "../lib/features";
import { paymentProvider } from "../lib/billing/provider";
import { platformFeeConfig } from "../lib/billing/platformFee";
import { feeRequestMeta, inspectQuoteMethod, quoteInvoiceFee, requireFeeAcceptance, storeFeeAcceptance } from "../lib/billing/feeAcceptance";
import { stripeReadiness } from "../lib/billing/stripeReadiness";
import { clientFacingInvoice } from "../lib/invoiceEmail";
import { isPayToken, readPayPreview } from "../lib/billing/payToken";
import * as input from "../lib/billing/input";
import { barnSmsConsentText, clientHasBarnSmsConsent, recordBarnSmsConsent } from "../lib/barnSmsConsent";
import { BarnSmsError } from "../lib/barnSmsConsent";

/**
 * Pay links: /api/pay/:token. A stable shares the link with a client (by text, chat or email of their own);
 * the client can pay without a Stayblz account. Signed in, they can also use a saved card. New tokens are 22
 * base64url characters (128 bits). Existing 64-character hex links keep working. A new link (or cancelling
 * the invoice) makes the old one stop working.
 *
 * Card-testing guard: few attempts per address and per link.
 * A card whose bank wants a check (3-D Secure) answers 202 with `action`; the page finishes the check in the browser,
 * then calls POST /:token/payments/:id/check (that payment must belong to this link's invoice).
 */
const router = Router();
router.use(optionalAuth);

const viewLimit = authLimit("billing-link-view", 120, 10 * 60_000);
let processorAnswer: { at: number; body: { processor: unknown; readiness: unknown } } | null = null;
const PROCESSOR_TTL_MS = 60_000;

function processorBody() {
  if (processorAnswer && Date.now() - processorAnswer.at < PROCESSOR_TTL_MS) return processorAnswer.body;
  const body = { processor: paymentProvider().publicConfig(), readiness: stripeReadiness() };
  processorAnswer = { at: Date.now(), body };
  return body;
}

/** Public processor config. Mounted on the app before the pay router so this read skips optionalAuth. */
export const payProcessor = [
  viewLimit,
  asyncRoute(async (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    res.json(processorBody());
  }),
] as const;

// 12 tries per address per 10 minutes (BILLING_LINK_PAY_LIMIT changes it, e.g. for tests).
const payLimitIp = authLimit("billing-link-pay", () => Number(process.env.BILLING_LINK_PAY_LIMIT ?? 12), 10 * 60_000);
const payLimitLink = authLimit("billing-link-pay-token", 8, 10 * 60_000, (req) => (typeof req.params.token === "string" ? req.params.token.slice(0, 64) : null));
const previewLimit = authLimit("billing-link-preview", 60, 10 * 60_000);
const previewLimitLink = authLimit("billing-link-preview-token", 30, 10 * 60_000, (req) => (typeof req.params.token === "string" ? req.params.token.slice(0, 64) : null));

const token = (req: Request) => {
  const t = String(req.params.token ?? "");
  if (!isPayToken(t)) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
  return t;
};
const signedIn = (req: Request) => (req as Partial<AuthenticatedRequest>).user ?? null;

const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  asyncRoute(async (req, res) => {
    res.setHeader("X-Robots-Tag", "noindex");
    try {
      await fn(req, res);
    } catch (error) {
      sendBillingError(res, error);
    }
  });

// Link-preview crawlers and the site middleware. Invoice card fields only; does not mark the invoice viewed.
router.get(
  "/:token/preview",
  previewLimit,
  previewLimitLink,
  handle(async (req, res) => {
    const preview = await readPayPreview(token(req));
    if (!preview?.barnName) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.json({
      barnName: preview.barnName,
      invoiceNumber: preview.invoiceNumber,
      amountDueCents: preview.amountDueCents,
      dueOn: preview.dueOn,
      status: preview.status,
      message: preview.message,
    });
  }),
);

router.get(
  "/:token",
  viewLimit,
  handle(async (req, res) => {
    const invoice = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    if (!invoice) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
    const fees = platformFeeConfig();
    res.json({
      invoice: { ...clientFacingInvoice(invoice), livemode: invoice.test === false },
      signedIn: !!signedIn(req),
      canPayOnline: await canPayOnline(invoice),
      processor: paymentProvider().publicConfig(),
      guestAch: guestAchOn(),
      textOptIn: await payTextOptIn(token(req)),
      cardFee: {
        label: "Card processing fee",
        percentBps: fees.cardBps,
        fixedCents: fees.cardFixedCents,
        maxBps: fees.surchargeMaxBps,
        blockedStates: fees.blockedStates,
        creditCardsOnly: true,
      },
    });
  }),
);

// Exact card fee after the browser has a PaymentMethod. Debit, prepaid, ACH, and blocked states return cardFeeCents 0.
router.post(
  "/:token/quote",
  viewLimit,
  handle(async (req, res) => {
    const invoice = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    if (!invoice) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
    const b = req.body ?? {};
    const user = signedIn(req);
    const facts = await inspectQuoteMethod({
      userId: user?.id ?? null,
      methodId: b.methodId,
      paymentMethod: b.paymentMethod,
      token: b.token,
      type: b.type,
    });
    res.json(await quoteInvoiceFee({
      invoiceId: invoice.id,
      due: invoice.due,
      stableId: invoice.stableId,
      issuer: invoice.issuer,
      channel: facts.channel,
      funding: facts.funding,
      billingState: facts.billingState,
    }));
  }),
);

router.post(
  "/:token/pay",
  payLimitIp,
  payLimitLink,
  handle(async (req, res) => {
    const invoice = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    if (!invoice) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
    const b = req.body ?? {};
    const user = signedIn(req);
    let channel: "card" | "bank";
    let method: { kind: "saved"; methodId: string } | { kind: "token"; token: string; type: "card" | "bank" };
    if (b.methodId) {
      if (!user) throw new BillingError(401, "sign_in", "Sign in to use a saved card.");
      if (!input.isUuid(b.methodId)) throw new BillingError(400, "invalid_input", "Choose a card or bank account.");
      const saved = await savedMethod(user.id, b.methodId);
      channel = saved.type === "bank" ? "bank" : "card";
      method = { kind: "saved", methodId: saved.id };
    } else {
      const type = b.type === "bank" ? "bank" : "card";
      if (typeof b.token !== "string") throw new BillingError(400, "invalid_method", "Enter a card or bank account.");
      channel = type;
      method = { kind: "token", token: b.token, type };
    }
    const facts = await inspectQuoteMethod({
      userId: user?.id ?? null,
      methodId: b.methodId,
      paymentMethod: b.token,
      token: b.token,
      type: channel,
    });
    const quote = await requireFeeAcceptance({
      invoiceId: invoice.id,
      due: invoice.due,
      stableId: invoice.stableId,
      issuer: invoice.issuer,
      channel,
      funding: facts.funding,
      billingState: facts.billingState,
      body: b,
    });
    const result = await payInvoice({ invoiceId: invoice.id, payerId: user?.id ?? null, actorId: user?.id ?? null, channel, method, key: input.key(b.key) });
    const meta = feeRequestMeta(req);
    await storeFeeAcceptance({
      paymentId: result.payment.id,
      userId: user?.id ?? null,
      stableId: invoice.stableId,
      quote,
      last4: facts.last4,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    // Signed in and paying it: the bill is now also listed in your own Billing page.
    if (user && result.payment.status !== "failed")
      await supabase.from("billing_invoices").update({ account_id: user.id }).eq("id", invoice.id).is("account_id", null);
    const fresh = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    const body = { payment: result.payment, invoice: fresh ? clientFacingInvoice(fresh) : fresh, paid: result.paid, ...(result.action ? { action: result.action } : {}) };
    if (result.payment.status === "failed")
      return res.status(402).json({ code: result.payment.failureCode, error: result.payment.failureMessage ?? "The payment didn't go through.", ...body });
    res.status(result.action ? 202 : 200).json(body);
  }),
);

// Guest ACH. Off unless FEATURE_GUEST_ACH is exactly "on". The browser collects the bank with the returned client secret.
router.post(
  "/:token/bank",
  payLimitIp,
  payLimitLink,
  handle(async (req, res) => {
    if (!guestAchOn()) throw new BillingError(404, "route_not_found", "Route not found.");
    const invoice = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    if (!invoice) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
    if (invoice.allowBank === false) throw new BillingError(409, "method_not_accepted", "This invoice doesn't accept bank payments.");
    const user = signedIn(req);
    const result = await startGuestBankPayment({ invoiceId: invoice.id, payerId: user?.id ?? null, actorId: user?.id ?? null, key: input.key(req.body?.key) });
    if (user && result.payment.status !== "failed")
      await supabase.from("billing_invoices").update({ account_id: user.id }).eq("id", invoice.id).is("account_id", null);
    const fresh = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    const body = { payment: result.payment, invoice: fresh ? clientFacingInvoice(fresh) : fresh, paid: result.paid, ...(result.action ? { action: result.action } : {}) };
    if (result.payment.status === "failed")
      return res.status(402).json({ code: result.payment.failureCode, error: result.payment.failureMessage ?? "The payment didn't go through.", ...body });
    res.status(result.action ? 202 : 200).json(body);
  }),
);

// After the bank check in the browser. Only a payment on THIS link's invoice; `testAction` = the test processor's
// pretend bank check (a real processor ignores it).
router.post(
  "/:token/payments/:id/check",
  payLimitIp,
  payLimitLink,
  handle(async (req, res) => {
    const invoice = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    if (!invoice || !input.isUuid(req.params.id)) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
    const { data: own } = await supabase.from("billing_payments").select("id").eq("id", req.params.id).eq("invoice_id", invoice.id).maybeSingle();
    if (!own) throw new BillingError(404, "payment_not_found", "That payment wasn't found.");
    const testAction = req.body?.testAction === "approve" || req.body?.testAction === "fail" ? req.body.testAction : undefined;
    const result = await checkPayment(own.id as string, testAction ? { testAction } : undefined);
    const fresh = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    const body = { payment: result.payment, invoice: fresh ? clientFacingInvoice(fresh) : fresh, paid: result.paid, ...(result.action ? { action: result.action } : {}) };
    if (result.payment.status === "failed")
      return res.status(402).json({ code: result.payment.failureCode, error: result.payment.failureMessage ?? "The payment didn't go through.", ...body });
    res.status(result.action ? 202 : 200).json(body);
  }),
);

async function payInvoiceRow(payToken: string) {
  const { data } = await supabase.from("billing_invoices").select("stable_id,client_id,bill_to").eq("pay_token", payToken).maybeSingle();
  return data as { stable_id: string | null; client_id: string | null; bill_to: { phone?: string } | null } | null;
}

async function payTextOptIn(payToken: string) {
  const invoice = await payInvoiceRow(payToken);
  if (!invoice?.stable_id) return null;
  let phone = invoice.bill_to?.phone ?? "";
  if (!phone && invoice.client_id) {
    const { data } = await supabase.from("billing_clients").select("phone").eq("id", invoice.client_id).maybeSingle();
    phone = data?.phone ?? "";
  }
  const { data: stable } = await supabase.from("member_stables").select("name").eq("id", invoice.stable_id).maybeSingle();
  let optedIn = false;
  try {
    optedIn = phone ? await clientHasBarnSmsConsent(invoice.stable_id, phone) : false;
  } catch {
    optedIn = false;
  }
  const barn = stable?.name || "this barn";
  return { barn, phone, optedIn, consentText: barnSmsConsentText(barn) };
}

router.post(
  "/:token/text-opt-in",
  viewLimit,
  handle(async (req, res) => {
    const invoice = await payInvoiceRow(token(req));
    if (!invoice?.stable_id) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
    try {
      const { data: stable } = await supabase.from("member_stables").select("name").eq("id", invoice.stable_id).maybeSingle();
      const saved = await recordBarnSmsConsent({
        stableId: invoice.stable_id,
        clientId: invoice.client_id,
        phone: String(req.body?.phone ?? invoice.bill_to?.phone ?? ""),
        consentAccepted: req.body?.consentAccepted === true,
        barnName: stable?.name || "this barn",
      });
      res.status(201).json(saved);
    } catch (error) {
      if (error instanceof BarnSmsError) throw new BillingError(error.status, error.code, error.message);
      throw error;
    }
  }),
);

export default router;
