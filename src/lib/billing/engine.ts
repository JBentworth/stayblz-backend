import { supabase } from "../supabase";
import { paymentProvider, providerFor, type ChargeOutcome, type ChargeRequest, type PaymentProvider } from "./provider";
import { BillingError, knownError, rpc } from "./errors";
import { billingAlert, money, stableStaff } from "./alerts";
import { afterFailure, afterPayment, announcePaid } from "./outcomes";

/**
 * Stayblz Billing engine: the steps between the API and the payment processor.
 *
 *   (bank payments first: is there enough money in the account? if not, nothing starts; see checkBankFunds)
 *   start (SQL: lock the bill, check processor + mode, record a pending payment with its idempotency key)
 *     → processor (charge with the payment's id as the processor's idempotency key)
 *     → finish (SQL: apply the result to the bill, the ledger, the subscription)
 *
 * If the server stops between processor and finish, the payment stays "pending" and the schedule asks the processor
 * again with the same key (same answer, never a second charge). Only one payment per bill can be in flight
 * (database index), so two clicks, two tabs or a retry can't pay twice. A payment waiting for the payer's bank check
 * also stays "pending" (needsAction) until the payer finishes it, the webhook reports it, or 30 minutes pass.
 */

export type Channel = "card" | "bank" | "keyed" | "reader" | "offline";

export interface PaymentJson {
  id: string;
  invoiceId: string;
  stableId: string | null;
  channel: Channel;
  method: { type?: string; brand?: string; last4?: string; bankName?: string };
  amount: number;
  fee: number;
  net: number;
  refunded: number;
  status: "pending" | "processing" | "succeeded" | "failed";
  failureCode: string | null;
  failureMessage: string | null;
  auto: boolean;
  needsAction?: boolean;
  createdAt: string;
  /** A stable's payment: when its money can be paid out. Pending = the processor hasn't said yet. */
  availableFrom?: string | null;
  availablePending?: boolean;
}
export interface InvoiceJson {
  id: string;
  number: string | null;
  issuer: "stayblz" | "stable";
  kind: "subscription" | "purchase" | "stable";
  status: "draft" | "open" | "paid" | "void" | "uncollectible";
  stableId: string | null;
  stableName: string | null;
  accountId: string | null;
  subscriptionId: string | null;
  catalogId: string | null;
  billTo: { name?: string; email?: string };
  total: number;
  paid: number;
  due: number;
  dueOn: string | null;
  [key: string]: unknown;
}
/** What the browser needs to finish the payer's bank check (never stored by Stayblz). */
export interface PaymentAction {
  type: "confirm";
  paymentId: string;
  clientSecret: string;
}
export interface PayResult {
  payment: PaymentJson;
  invoice: InvoiceJson;
  paid: boolean;
  replayed?: boolean;
  action?: PaymentAction;
}

/** Everything SQL knows about a payment that the processor needs (billing_charge_json). Server-only. */
export interface ChargeContext {
  paymentId: string;
  invoiceId: string;
  amount: number;
  currency: string;
  fee: number;
  channel: Channel;
  provider: string;
  test: boolean;
  auto: boolean;
  methodRef: string | null;
  methodType: "card" | "bank";
  methodId: string | null;
  accountId: string | null;
  stableId: string | null;
  providerRef: string | null;
  needsAction: boolean;
  createdAt: string;
  expMonth: number | null;
  expYear: number | null;
  customerRef: string | null;
  merchantRef: string | null;
  statementName: string | null;
  receiptEmail?: string | null;
  invoiceNumber: string | null;
  issuer: "stayblz" | "stable";
}

/** How the person pays. */
export type PayMethod =
  | { kind: "saved"; methodId: string }
  | { kind: "token"; token: string; type: "card" | "bank" }
  | { kind: "offline"; offlineKind: "cash" | "check" | "bank_transfer" | "other"; reference: string; amountCents: number };

interface Resolved {
  methodId: string | null;
  snapshot: Record<string, unknown>;
}

const unavailable = () => new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");

interface BillingSettings {
  mode: "test" | "live";
  bankSettleMinutes: number;
  enforcePaywalls: boolean;
  /** Superadmins paused all card and bank payments (SQL billing_pause). */
  paused: boolean;
}
let lastSettings: BillingSettings | null = null;

/** Billing's settings. When the database can't be reached: the last ones it gave, never a guess (a guess would open the
 *  paywalls, or treat live billing as a test). */
export async function billingSettings(): Promise<BillingSettings> {
  const { data, error } = await supabase.from("billing_settings").select("*").eq("id", true).maybeSingle();
  if (error || !data) {
    if (lastSettings) return lastSettings;
    throw unavailable();
  }
  lastSettings = {
    mode: data.mode === "live" ? "live" : "test",
    bankSettleMinutes: Number(data.bank_settle_minutes ?? 3),
    enforcePaywalls: data.enforce_paywalls === true,
    paused: data.paused === true,
  };
  return lastSettings;
}

/** An active card or US bank account saved with the processor in use (a bank account that bounced doesn't count). */
export async function hasActivePaymentMethod(accountId: string) {
  const provider = paymentProvider();
  const { data, error } = await supabase
    .from("billing_methods")
    .select("id")
    .eq("account_id", accountId)
    .eq("status", "active")
    .eq("provider", provider.name)
    .eq("test", !provider.live)
    .is("blocked_at", null);
  if (error) throw unavailable();
  const paymentMethodCount = (data ?? []).length;
  return { hasPaymentMethodOnFile: paymentMethodCount > 0, paymentMethodCount };
}

/**
 * Paid actions need a card or bank on file once paywalls are on. Staff can still open them.
 * Paywalls stay off until a superadmin turns them on, which is how the existing tests run.
 */
export async function requirePaymentMethodOnFile(user: { id: string; role: string }) {
  if (user.role === "admin" || user.role === "superadmin") return;
  const settings = await billingSettings();
  if (!settings.enforcePaywalls) return;
  const status = await hasActivePaymentMethod(user.id);
  if (!status.hasPaymentMethodOnFile)
    throw new BillingError(402, "PAYMENT_METHOD_REQUIRED", "Add a card or bank account on file to use this feature.", {
      billingMethodsPath: "/billing/methods",
    });
}

/** The saved method a charge should use when the request didn't name one. */
export async function defaultPaymentMethodId(accountId: string) {
  const provider = paymentProvider();
  const usable = () =>
    supabase.from("billing_methods").select("id").eq("account_id", accountId).eq("status", "active").eq("provider", provider.name).eq("test", !provider.live).is("blocked_at", null);
  const { data: profile } = await supabase.from("billing_profiles").select("default_method_id").eq("account_id", accountId).maybeSingle();
  const preferred = (profile?.default_method_id as string | null) ?? null;
  if (preferred) {
    const { data } = await usable().eq("id", preferred).maybeSingle();
    if (data) return data.id as string;
  }
  const { data } = await usable().order("created_at", { ascending: false }).limit(1);
  return (data?.[0]?.id as string | undefined) ?? null;
}

/** A saved card/bank that belongs to the payer, is still active, was saved with the processor in use, and isn't a bank
 *  account whose last payment came back.
 *  `anyProcessor`: also one saved with a processor no longer in use, or a blocked one (only for removing it). */
export async function savedMethod(accountId: string, methodId: string, { anyProcessor = false } = {}) {
  const { data, error } = await supabase
    .from("billing_methods")
    .select("id,account_id,type,provider,provider_ref,brand,last4,exp_month,exp_year,bank_name,holder_name,status,test,blocked_at")
    .eq("id", methodId)
    .eq("account_id", accountId)
    .eq("status", "active")
    .maybeSingle();
  if (error) throw unavailable();
  if (!data) throw knownError("method_not_found");
  const p = paymentProvider();
  if (!anyProcessor && (data.provider !== p.name || data.test !== !p.live)) throw knownError("method_other_processor");
  if (!anyProcessor && data.blocked_at) throw knownError("method_blocked");
  return data as {
    id: string;
    type: "card" | "bank";
    provider: string;
    provider_ref: string;
    brand: string;
    last4: string;
    exp_month: number | null;
    exp_year: number | null;
    bank_name: string;
    holder_name: string;
  };
}

/** The payer's processor customer (created the first time it's needed, once per account and mode). */
export async function ensureCustomer(account: { id: string; email?: string | null; displayName?: string | null }) {
  const p = paymentProvider();
  const { data } = await supabase.from("billing_provider_customers").select("ref").eq("account_id", account.id).eq("provider", p.name).eq("test", !p.live).maybeSingle();
  if (data?.ref) return data.ref as string;
  let created: string;
  try {
    created = await p.createCustomer({ accountId: account.id, email: account.email ?? "", name: account.displayName ?? "" });
  } catch {
    throw unavailable();
  }
  return rpc<string>(supabase, "billing_customer_save", { p_account: account.id, p_provider: p.name, p_test: !p.live, p_ref: created });
}

async function resolve(payerId: string | null, channel: Channel, method: PayMethod, invoiceId: string): Promise<Resolved> {
  if (method.kind === "offline") {
    if (channel !== "offline") throw new BillingError(400, "invalid_channel", "That way of paying isn't available for this bill.");
    return { methodId: null, snapshot: {} };
  }
  if (channel === "offline") throw new BillingError(400, "invalid_channel", "That way of paying isn't available for this bill.");
  const wantType = channel === "bank" ? "bank" : "card";
  if (method.kind === "saved") {
    if (!payerId) throw new BillingError(401, "sign_in", "Sign in to use a saved card.");
    const m = await savedMethod(payerId, method.methodId);
    if (m.type !== wantType) throw new BillingError(400, "invalid_channel", "That card or bank account can't be used this way.");
    return {
      methodId: m.id,
      snapshot: { type: m.type, brand: m.brand, last4: m.last4, bankName: m.bank_name, holder: m.holder_name, ref: m.provider_ref },
    };
  }
  if (method.type !== wantType) throw new BillingError(400, "invalid_channel", "That card or bank account can't be used this way.");
  const p = paymentProvider();
  let details;
  try {
    details = typeof method.token === "string" && method.token.length <= 200 ? await p.describe({ token: method.token, type: method.type, guestOf: invoiceId }) : null;
  } catch {
    throw unavailable();
  }
  if (!details)
    throw new BillingError(
      400,
      "invalid_method",
      p.live || p.name !== "test"
        ? "This card or bank account can't be used. Check the details and try again."
        : "Use one of the Stayblz test cards or banks. Real cards can't be used while billing is in test mode.",
    );
  return {
    methodId: null,
    snapshot: {
      type: details.type,
      brand: details.brand,
      last4: details.last4,
      bankName: details.bankName,
      ref: method.token,
      // A bank connected on a pay link is charged through the customer made for that bill (never sent to a browser).
      ...(details.customerRef ? { customer: details.customerRef } : {}),
    },
  };
}

/** A bank the processor says can't be charged at all (closed, or blocked by the bank). */
const DEAD_BANK = new Set(["account_closed", "bank_blocked"]);

/**
 * Before a bank payment starts: ask the processor whether the account is open and has enough money. A bank payment that
 * comes back days later costs Stayblz a fee and leaves the stable unpaid, so one that would come back isn't sent: the
 * payer is asked for a card instead and nothing is recorded or charged.
 *
 * Only for a payment that can really start: the same attempt sent again, a bill that's already paid or being paid, and
 * paused payments go straight on to billing_pay_start, which says what's the matter.
 */
async function checkBankFunds(provider: PaymentProvider, opts: { invoiceId: string; payerId: string | null; key: string }, method: Resolved) {
  if (!provider.checkFunds) return;
  const [seen, bill, settings] = await Promise.all([
    supabase.from("billing_payments").select("id").eq("idempotency_key", opts.key).maybeSingle(),
    supabase.from("billing_invoices").select("status,total_cents,amount_paid_cents,allow_bank,issuer,stable_id").eq("id", opts.invoiceId).maybeSingle(),
    billingSettings(),
  ]);
  if (seen.error || bill.error) throw unavailable();
  const inv = bill.data;
  if (seen.data || !inv || inv.status !== "open" || !inv.allow_bank || settings.paused) return;
  if (!(await canPayOnline({ issuer: inv.issuer as string, stableId: inv.stable_id as string | null }))) return;
  const underWay = () => supabase.from("billing_payments").select("id,amount_cents").in("status", ["pending", "processing"]);
  const [forBill, fromAccount] = await Promise.all([
    underWay().eq("invoice_id", opts.invoiceId),
    method.methodId ? underWay().eq("method_id", method.methodId) : Promise.resolve({ data: [], error: null }),
  ]);
  if (forBill.error || fromAccount.error) throw unavailable();
  if (forBill.data?.length) return;
  // Payments from this account still on their way haven't left the balance yet, so they count too.
  const owed = (fromAccount.data ?? []).reduce((sum, p) => sum + Number(p.amount_cents), 0);
  const due = Number(inv.total_cents) - Number(inv.amount_paid_cents);
  let answer;
  try {
    answer = await provider.checkFunds({ ref: String(method.snapshot.ref), amountCents: due + owed });
  } catch {
    throw new BillingError(503, "bank_check_failed", "We couldn't check your bank account just now, so nothing was charged. Try again in a moment, or use a card.");
  }
  if (answer.ok) return;
  if (DEAD_BANK.has(answer.code) && method.methodId && opts.payerId)
    await supabase
      .from("billing_methods")
      .update({ blocked_at: new Date().toISOString(), blocked_reason: answer.code })
      .eq("id", method.methodId)
      .eq("account_id", opts.payerId)
      .is("blocked_at", null);
  throw new BillingError(402, answer.code, answer.message);
}

/** The processor request for a payment SQL has started (same request every time for the same payment). */
export function chargeRequest(c: ChargeContext, offSession: boolean): ChargeRequest {
  if (!c.methodRef) throw new BillingError(409, "payment_in_progress", "A payment for this bill is already in progress. Wait for it to finish before trying again.");
  return {
    idempotencyKey: c.paymentId,
    amountCents: c.amount,
    currency: "usd",
    channel: c.channel === "offline" ? "card" : c.channel,
    method: { ref: c.methodRef, type: c.methodType, expMonth: c.expMonth, expYear: c.expYear },
    customerRef: c.customerRef,
    offSession,
    merchant: c.issuer === "stable" ? { ref: c.merchantRef, feeCents: c.fee, statementName: c.statementName ?? "" } : null,
    description: `Stayblz ${c.issuer === "stable" ? "invoice" : "bill"} ${c.invoiceNumber ?? ""}`.trim(),
    receiptEmail: c.receiptEmail ?? null,
    metadata: { paymentId: c.paymentId, invoiceId: c.invoiceId, ...(c.stableId ? { stableId: c.stableId } : {}) },
  };
}

/** How a payment ends: the processor's answer, or "the processor never received it" (no processor reference). */
export type PaymentOutcome = ChargeOutcome | { status: "failed"; providerRef: null; failureCode: string; failureMessage: string };

/** Records the processor's answer (SQL billing_pay_finish; the same answer twice changes nothing). */
export async function finishPayment(paymentId: string, outcome: PaymentOutcome): Promise<PayResult> {
  // Only says when to look at a bank payment again: never a reason not to record the processor's answer.
  const settleMinutes = outcome.status === "processing" ? await billingSettings().then((s) => s.bankSettleMinutes, () => 3) : 0;
  const result = await rpc<PayResult>(supabase, "billing_pay_finish", {
    p_payment: paymentId,
    p_status: outcome.status,
    p_ref: outcome.providerRef,
    p_code: outcome.status === "failed" ? outcome.failureCode : null,
    p_message: outcome.status === "failed" ? outcome.failureMessage : null,
    p_settles_at: outcome.status === "processing" ? new Date(Date.now() + settleMinutes * 60_000).toISOString() : null,
  });
  if (outcome.status === "requires_action" && result.payment.status === "pending")
    result.action = { type: "confirm", paymentId, clientSecret: outcome.clientSecret };
  return result;
}

/**
 * Pays an invoice. `key` = the browser's idempotency key for this attempt (or the schedule's for automatic
 * collection). Same key again = the same payment back, never a second charge.
 */
export async function payInvoice(opts: {
  invoiceId: string;
  payerId: string | null;
  actorId: string | null;
  channel: Channel;
  method: PayMethod;
  key: string;
  auto?: boolean;
  /** Where the processor sends its receipt (someone paying by link who typed an email). */
  receiptEmail?: string | null;
}): Promise<PayResult> {
  const provider = paymentProvider();
  const resolved = await resolve(opts.payerId, opts.channel, opts.method, opts.invoiceId);
  if (opts.receiptEmail && opts.channel !== "offline") resolved.snapshot.receiptEmail = opts.receiptEmail;
  if (opts.channel === "bank") await checkBankFunds(provider, opts, resolved);
  // `charge` is for this server only (the processor's ids): it never goes back to a browser.
  const { charge: context, ...start } = await rpc<PayResult & { charge?: ChargeContext }>(supabase, "billing_pay_start", {
    p_invoice: opts.invoiceId,
    p_payer: opts.payerId,
    p_channel: opts.channel,
    p_method_id: resolved.methodId,
    p_method: resolved.snapshot,
    p_amount: opts.method.kind === "offline" ? opts.method.amountCents : null,
    p_key: opts.key,
    p_actor: opts.actorId,
    p_auto: opts.auto ?? false,
    p_offline_kind: opts.method.kind === "offline" ? opts.method.offlineKind : null,
    p_reference: opts.method.kind === "offline" ? opts.method.reference : null,
    p_provider: provider.name,
    p_test: !provider.live,
  });
  if (opts.channel === "offline") {
    void announcePaid(start).catch(() => undefined);
    return start;
  }
  // The same attempt again: report how it ended, or (still pending) finish it with the same key. A retried attempt is
  // always sent with the card/bank it started with (never one chosen later), so the processor sees the same request.
  if (start.replayed && start.payment.status !== "pending") return start;
  if (!context) throw new BillingError(409, "payment_in_progress", "A payment for this bill is already in progress. Wait for it to finish before trying again.");
  // A payment started with a processor that's no longer in use can't be finished from here (the sweep reports it).
  if (context.provider !== provider.name) throw new BillingError(409, "payment_in_progress", "A payment for this bill is already in progress. Wait for it to finish before trying again.");
  let outcome: ChargeOutcome;
  try {
    outcome = await provider.charge(chargeRequest(context, opts.auto ?? false));
  } catch (error) {
    if (error instanceof BillingError) throw error;
    throw new BillingError(
      503,
      "payment_unconfirmed",
      "We couldn't confirm this payment yet. We'll check again in a minute; please don't pay again in the meantime.",
    );
  }
  const result = await finishPayment(context.paymentId, outcome);
  // The payer sees a failure on screen; an automatic attempt schedules its retry before the sweep moves on.
  if (result.payment.status === "succeeded") void announcePaid(result).catch(() => undefined);
  else if (result.payment.status === "failed" && opts.auto) await afterFailure(context.invoiceId, result.payment.failureCode, true).catch(() => undefined);
  return result;
}

/**
 * The payer finished (or gave up on) their bank check: ask the processor how the payment stands now and record it.
 * `hint` only matters for the test processor's pretend bank check. Safe to call any number of times.
 */
export async function checkPayment(paymentId: string, hint?: { testAction?: "approve" | "fail" }): Promise<PayResult> {
  const c = await rpc<(ChargeContext & { status: string }) | null>(supabase, "billing_payment_charge", { p_payment: paymentId });
  if (!c) throw new BillingError(404, "payment_not_found", "That payment wasn't found.");
  // Finished already, or the processor hasn't answered the first request yet (the sweep will): nothing to ask.
  if (c.status !== "pending" || !c.providerRef) return currentResult(paymentId);
  const provider = providerFor(c.provider, (await billingSettings()).mode === "live");
  if (!provider) return currentResult(paymentId);
  let outcome: ChargeOutcome;
  try {
    outcome = await provider.retrieve(c.providerRef, hint);
  } catch {
    throw new BillingError(503, "payment_unconfirmed", "We couldn't check this payment yet. Try again in a minute; you won't be charged twice.");
  }
  const result = await finishPayment(paymentId, outcome);
  void afterPayment(result, c.auto).catch(() => undefined);
  return result;
}

/** A payment and its invoice as they are now (read only). */
export async function currentResult(paymentId: string): Promise<PayResult> {
  const result = await rpc<PayResult | null>(supabase, "billing_payment_result", { p_payment: paymentId });
  if (!result) throw new BillingError(404, "payment_not_found", "That payment wasn't found.");
  return result;
}

/** Can a bill be paid by card/bank right now, and if not, is that only a pause? Stayblz's own bills: unless Stayblz
 *  paused payments. A stable's: also only once its processor account takes payments with the processor in use, and while
 *  Stayblz hasn't paused that stable (the same rules billing_pay_start enforces). For the payer's screen. */
export async function onlinePayment(invoice: { issuer: string; stableId: string | null }) {
  const { paused } = await billingSettings();
  if (paused) return { canPayOnline: false, paymentsPaused: true };
  if (invoice.issuer !== "stable" || !invoice.stableId) return { canPayOnline: true, paymentsPaused: false };
  const p = paymentProvider();
  const { data } = await supabase.from("billing_merchants").select("status,charges_enabled,provider,test,payments_paused").eq("stable_id", invoice.stableId).maybeSingle();
  const ready = !!data && data.status === "active" && data.charges_enabled === true && data.provider === p.name && data.test === !p.live;
  const held = ready && data.payments_paused === true;
  return { canPayOnline: ready && !held, paymentsPaused: held };
}
export const canPayOnline = async (invoice: { issuer: string; stableId: string | null }) => (await onlinePayment(invoice)).canPayOnline;

/** Buying from Stayblz (a plan, a featured spot): refused while payments are paused, or while one of this person's
 *  payments to Stayblz is disputed or lost to a dispute (until an admin allows it). Checked before anything is created;
 *  billing_pay_start checks again. */
async function requireBuyingOpen(accountId: string) {
  if ((await billingSettings()).paused) throw knownError("billing_paused");
  if (await rpc<boolean>(supabase, "billing_buying_blocked", { p_account: accountId })) throw knownError("buying_blocked");
}

/** Parts of a payment that are between Stayblz and the stable. */
const STABLE_ONLY = ["fee", "net", "availableFrom", "availablePending", "settlesAt"] as const;

/** A payment (or a list of them) as the person who paid may see it: without Stayblz's fee and the stable's payout dates. */
export function forPayer<T extends object>(payment: T): T {
  const out = { ...payment } as Record<string, unknown>;
  for (const k of STABLE_ONLY) delete out[k];
  if (out.dispute && typeof out.dispute === "object") {
    const { fee: _fee, ...dispute } = out.dispute as Record<string, unknown>;
    out.dispute = dispute;
  }
  return out as T;
}

/** Subscribe: create the subscription, then pay its first invoice (unless it starts with a free trial). */
export async function subscribe(opts: { accountId: string; planId: string; methodId: string; coupon: string | null; key: string }) {
  const method = await savedMethod(opts.accountId, opts.methodId);
  await requireBuyingOpen(opts.accountId);
  const made = await rpc<{ subscription: Record<string, unknown>; invoice: InvoiceJson | null }>(supabase, "billing_subscribe", {
    p_account: opts.accountId,
    p_plan: opts.planId,
    p_method: opts.methodId,
    p_coupon: opts.coupon,
    p_actor: opts.accountId,
  });
  let payment: PaymentJson | null = null;
  let action: PaymentAction | undefined;
  if (made.invoice && made.invoice.status === "open") {
    const paid = await payInvoice({
      invoiceId: made.invoice.id,
      payerId: opts.accountId,
      actorId: opts.accountId,
      channel: method.type === "bank" ? "bank" : "card",
      method: { kind: "saved", methodId: opts.methodId },
      key: opts.key,
    });
    payment = paid.payment;
    action = paid.action;
  }
  const subscription = await subscriptionJson(String(made.subscription.id));
  return { subscription, payment, ...(action ? { action } : {}) };
}

export async function subscriptionJson(id: string) {
  const { data } = await supabase.rpc("billing_sub_one", { p_sub: id });
  return data as Record<string, unknown> | null;
}

/** A one-time purchase: creates (or reuses) the invoice, then pays it. */
export async function purchase(opts: { accountId: string; productId: string; target: Record<string, string>; methodId: string; key: string }) {
  const method = await savedMethod(opts.accountId, opts.methodId);
  await requireBuyingOpen(opts.accountId);
  const made = await rpc<{ invoice: InvoiceJson }>(supabase, "billing_purchase", {
    p_account: opts.accountId,
    p_product: opts.productId,
    p_target: opts.target,
    p_actor: opts.accountId,
  });
  return payInvoice({
    invoiceId: made.invoice.id,
    payerId: opts.accountId,
    actorId: opts.accountId,
    channel: method.type === "bank" ? "bank" : "card",
    method: { kind: "saved", methodId: opts.methodId },
    key: opts.key,
  });
}

type RefundStart = {
  refund: { id: string; status: string; amount_cents: number };
  replayed: boolean;
  offline?: boolean;
  paymentRef?: string | null;
  provider?: string;
  test?: boolean;
  merchantRef?: string | null;
};
type RefundDone = { refund: { status: string; amount_cents: number }; invoice?: InvoiceJson; payment?: PaymentJson };

/** Records a refund's answer from the processor (finished, or accepted and finishing later). */
async function applyRefund(refundId: string, outcome: { status: "succeeded" | "pending" | "failed"; providerRef: string | null; message?: string | null }) {
  if (outcome.status === "pending") {
    const r = await rpc<{ refund: { status: string; amount_cents: number } }>(supabase, "billing_refund_pending", { p_refund: refundId, p_ref: outcome.providerRef });
    return r as RefundDone;
  }
  return rpc<RefundDone>(supabase, "billing_refund_finish", {
    p_refund: refundId,
    p_ok: outcome.status === "succeeded",
    p_ref: outcome.providerRef,
    p_message: outcome.status === "failed" ? (outcome.message ?? null) : null,
  });
}

export function announceRefund(done: RefundDone, offline: boolean) {
  if (done.refund.status === "succeeded" && done.invoice?.accountId && !offline)
    billingAlert(
      [done.invoice.accountId],
      "Refund on its way",
      `${money(done.refund.amount_cents)} back to your ${done.payment?.method?.type === "bank" ? "bank account" : "card"} for ${done.invoice.number}`,
      `/billing/invoices/${done.invoice.id}`,
      done.invoice.id,
    );
}

/** Refund all (amountCents null) or part of a payment. stableId null = Stayblz refunding its own sale. */
export async function refundPayment(opts: {
  paymentId: string;
  stableId: string | null;
  amountCents: number | null;
  reason: string;
  note: string;
  key: string;
  actorId: string;
}) {
  const s = await billingSettings();
  // Which processor took the money must give it back. Refuse before recording anything if it isn't connected.
  // (Only a payment this caller may refund is looked at; anything else gets "not found" from billing_refund_start.)
  const own = supabase.from("billing_payments").select("provider,channel").eq("id", opts.paymentId);
  const { data: pay } = await (opts.stableId ? own.eq("stable_id", opts.stableId) : own.is("stable_id", null)).maybeSingle();
  if (pay && pay.channel !== "offline" && !providerFor(pay.provider as string, s.mode === "live"))
    throw new BillingError(409, "other_processor", "This payment was taken with a processor Stayblz no longer uses, so it can't be refunded here.");
  const start = await rpc<RefundStart>(supabase, "billing_refund_start", {
    p_payment: opts.paymentId,
    p_stable: opts.stableId,
    p_amount: opts.amountCents,
    p_reason: opts.reason,
    p_note: opts.note,
    p_key: opts.key,
    p_actor: opts.actorId,
  });
  if (start.replayed && start.refund.status !== "pending") return { refund: start.refund };
  let done: RefundDone;
  if (start.offline) {
    done = await applyRefund(start.refund.id, { status: "succeeded", providerRef: null });
  } else {
    const provider = providerFor(start.provider, s.mode === "live") as PaymentProvider;
    let outcome;
    try {
      outcome = await provider.refund({ paymentRef: start.paymentRef ?? "", amountCents: start.refund.amount_cents, idempotencyKey: start.refund.id, merchantRef: start.merchantRef ?? null });
    } catch {
      throw new BillingError(503, "refund_unconfirmed", "We couldn't confirm the refund yet. Try again in a minute; it won't be sent twice.");
    }
    done = await applyRefund(start.refund.id, outcome.status === "failed" ? { status: "failed", providerRef: outcome.providerRef, message: outcome.message } : outcome);
  }
  announceRefund(done, !!start.offline);
  return done;
}

/** Pays out (all of) a stable's available balance to its payout bank account. */
export async function payout(opts: { stableId: string; amountCents: number | null; key: string; actorId: string }) {
  const s = await billingSettings();
  const start = await rpc<{ payout: { id: string; status: string; amount_cents: number }; replayed: boolean; destinationRef?: string | null; merchantRef?: string | null; provider?: string }>(
    supabase,
    "billing_payout_start",
    { p_stable: opts.stableId, p_amount: opts.amountCents, p_key: opts.key, p_actor: opts.actorId },
  );
  if (start.replayed && start.payout.status !== "pending") return { payout: start.payout };
  const provider = providerFor(start.provider ?? (start.payout as { provider?: string }).provider, s.mode === "live");
  if (!provider) throw new BillingError(409, "payments_not_set_up", "Set up payments for this stable first (Billing → Settings).");
  let result;
  try {
    result = await provider.payout({ merchantRef: start.merchantRef ?? null, destinationRef: start.destinationRef ?? null, amountCents: start.payout.amount_cents, idempotencyKey: start.payout.id });
  } catch {
    throw new BillingError(503, "payout_unconfirmed", "We couldn't confirm the payout yet. Try again in a minute; it won't be sent twice.");
  }
  const done = await rpc<{ payout: { status: string; amount_cents: number; arrives_on: string | null } }>(supabase, "billing_payout_finish", {
    p_payout: start.payout.id,
    p_ok: result.ok,
    p_ref: result.providerRef,
    p_message: result.ok ? null : result.message,
    p_arrives: result.ok ? result.arrivesOn : null,
  });
  if (done.payout.status === "paid") {
    const staff = await stableStaff(opts.stableId);
    billingAlert(
      staff,
      "Payout sent",
      `${money(done.payout.amount_cents)} is on its way to your bank${done.payout.arrives_on ? `, arriving about ${done.payout.arrives_on}` : ""}`,
      `/workspace/billing/payouts?stable=${opts.stableId}`,
      null,
    );
  }
  return done;
}

/** What each person had the last time billing could be asked (this server's memory only). */
const lastAccess = new Map<string, boolean>();
const MAX_REMEMBERED = 5_000;

/** Can this person use a paid feature? Staff can always (to check it); paywalls off = everyone. */
export async function featureAccess(user: { id: string; role: string }, feature: string) {
  try {
    const s = await billingSettings();
    if (!s.enforcePaywalls) return { allowed: true, reason: "open" as const, enforced: false };
    if (user.role === "admin" || user.role === "superadmin") return { allowed: true, reason: "staff" as const, enforced: true };
    const { data, error } = await supabase.rpc("billing_features", { p_account: user.id });
    if (error) throw error;
    const has = Array.isArray(data) && (data as string[]).includes(feature);
    const remembered = `${user.id} ${feature}`;
    lastAccess.delete(remembered); // (re-added at the end, so the oldest entry is the first one to go)
    lastAccess.set(remembered, has);
    if (lastAccess.size > MAX_REMEMBERED) lastAccess.delete(lastAccess.keys().next().value as string);
    return { allowed: has, reason: has ? ("subscribed" as const) : ("required" as const), enforced: true };
  } catch {
    // Billing unreachable: the same answer as last time. Someone not asked about before is let in, so nobody who paid is
    // locked out (the paywall is off by default anyway).
    const known = lastAccess.get(`${user.id} ${feature}`);
    if (known === false) return { allowed: false, reason: "required" as const, enforced: true };
    return { allowed: true, reason: "unavailable" as const, enforced: false };
  }
}
