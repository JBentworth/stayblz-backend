import { Router, type Request, type Response } from "express";
import { optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { supabase } from "../lib/supabase";
import { BillingError, knownError, rpc, sendBillingError } from "../lib/billing/errors";
import { checkPayment, forPayer, onlinePayment, payInvoice, savedMethod, type InvoiceJson } from "../lib/billing/engine";
import { paymentProvider } from "../lib/billing/provider";
import * as input from "../lib/billing/input";

/**
 * Pay links: /api/pay/:token. A stable shares the link with a client (by text, chat or email of their own);
 * the client can pay without a Stayblz account. Signed in, they can also use a saved card. The token is 64
 * random hex characters; a new link (or cancelling the invoice) makes the old one stop working.
 *
 * Card-testing guard: few attempts per address and per link. Connecting a bank (POST /:token/bank) opens the
 * processor's bank window, which costs Stayblz money each time, so it has a lower limit of its own.
 * A card whose bank wants a check (3-D Secure) answers 202 with `action`; the page finishes the check in the browser,
 * then calls POST /:token/payments/:id/check (that payment must belong to this link's invoice).
 */
const router = Router();
router.use(optionalAuth);

const linkOf = (req: Request) => (typeof req.params.token === "string" ? req.params.token.slice(0, 64) : null);
const viewLimit = authLimit("billing-link-view", 120, 10 * 60_000);
// 12 tries per address per 10 minutes (BILLING_LINK_PAY_LIMIT changes it, e.g. for tests).
const payLimitIp = authLimit("billing-link-pay", () => Number(process.env.BILLING_LINK_PAY_LIMIT ?? 12), 10 * 60_000);
const payLimitLink = authLimit("billing-link-pay-token", 8, 10 * 60_000, linkOf);
const bankLimitIp = authLimit("billing-link-bank", 10, 60 * 60_000);
const bankLimitLink = authLimit("billing-link-bank-token", 6, 60 * 60_000, linkOf);

const token = (req: Request) => {
  const t = String(req.params.token ?? "");
  if (!/^[0-9a-f]{64}$/.test(t)) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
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

// What the browser may know about the payment processor (which card fields to show, its publishable key).
// Public on purpose: a pay link works without an account. Never a secret.
router.get(
  "/processor",
  viewLimit,
  asyncRoute(async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ processor: paymentProvider().publicConfig() });
  }),
);

router.get(
  "/:token",
  viewLimit,
  handle(async (req, res) => {
    const invoice = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    if (!invoice) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
    res.json({ invoice, signedIn: !!signedIn(req), ...(await onlinePayment(invoice)), processor: paymentProvider().publicConfig() });
  }),
);

// Paying by bank, step 1: what the processor's bank window needs in the browser (null for the test processor). The name
// and email are for the bank authorization, which the processor emails to the account holder.
router.post(
  "/:token/bank",
  bankLimitIp,
  bankLimitLink,
  handle(async (req, res) => {
    const invoice = await rpc<(InvoiceJson & { allowBank?: boolean }) | null>(supabase, "billing_by_token", { p_token: token(req) });
    if (!invoice) throw new BillingError(404, "link_not_found", "This pay link isn't valid or is no longer active.");
    const name = input.text(req.body?.name, 120, { required: true, label: "Name on the account" });
    const email = input.email(req.body?.email, { required: true });
    if (invoice.status !== "open") throw knownError("invoice_not_payable");
    if (!invoice.allowBank) throw knownError("method_not_accepted");
    const online = await onlinePayment(invoice);
    if (!online.canPayOnline) throw knownError(online.paymentsPaused ? "stable_on_hold" : "stable_cannot_take_payments");
    const provider = paymentProvider();
    if (!provider.startGuestSetup) throw new BillingError(409, "bank_unavailable", "Bank payments aren't available on this link. Use a card instead.");
    let setup;
    try {
      setup = await provider.startGuestSetup({ guestOf: invoice.id, email, name });
    } catch (error) {
      if (error instanceof BillingError) throw error;
      throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
    }
    res.json({ clientSecret: setup.clientSecret });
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
    const receiptEmail = input.email(b.email) || null;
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
    const result = await payInvoice({ invoiceId: invoice.id, payerId: user?.id ?? null, actorId: user?.id ?? null, channel, method, key: input.key(b.key), receiptEmail });
    // Signed in and paying it: the bill is now also listed in your own Billing page.
    if (user && result.payment.status !== "failed")
      await supabase.from("billing_invoices").update({ account_id: user.id }).eq("id", invoice.id).is("account_id", null);
    const fresh = await rpc<InvoiceJson | null>(supabase, "billing_by_token", { p_token: token(req) });
    const body = { payment: forPayer(result.payment), invoice: fresh, paid: result.paid, ...(result.action ? { action: result.action } : {}) };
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
    const body = { payment: forPayer(result.payment), invoice: fresh, paid: result.paid, ...(result.action ? { action: result.action } : {}) };
    if (result.payment.status === "failed")
      return res.status(402).json({ code: result.payment.failureCode, error: result.payment.failureMessage ?? "The payment didn't go through.", ...body });
    res.status(result.action ? 202 : 200).json(body);
  }),
);

export default router;
