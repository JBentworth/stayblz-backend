import { supabase } from "../supabase";
import { paymentProvider, providerFor, type ChargeOutcome, type ChargeRequest, type PaymentProvider } from "./provider";
import { BillingError, rpc } from "./errors";
import { billingAlert, money, stableStaff } from "./alerts";
import { afterFailure, afterPayment, announcePaid } from "./outcomes";
import { platformFeeCents, platformFeeConfig, quoteBarnPayment } from "./platformFee";
import { SERVICE_FEE_LABEL, payerFeeConfig, payerFeesOn, quotePayerPayment } from "./payerFee";
import { currentInvoiceDue, invoiceEditReady } from "./invoiceEdit";
import { clearPayoutBalanceCache, presentStableBalance, requireProcessorAvailable } from "./payoutBalance";

/**
 * Stayblz Billing engine: the steps between the API and the payment processor.
 *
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
  feeCents?: number;
  netCents?: number;
  refunded: number;
  status: "pending" | "processing" | "succeeded" | "failed";
  failureCode: string | null;
  failureMessage: string | null;
  auto: boolean;
  needsAction?: boolean;
  createdAt: string;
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
  already?: boolean;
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

let billingSettingsCache: { at: number; value: { mode: "test" | "live"; bankSettleMinutes: number; enforcePaywalls: boolean } } | null = null;
const BILLING_SETTINGS_MS = 15_000;

/** Tests and a settings write drop the short billing-settings memory. */
export function clearBillingSettingsCache() {
  billingSettingsCache = null;
}

export async function billingSettings() {
  if (process.env.NODE_ENV !== "test" && billingSettingsCache && Date.now() - billingSettingsCache.at < BILLING_SETTINGS_MS) {
    return billingSettingsCache.value;
  }
  const { data } = await supabase.from("billing_settings").select("mode,bank_settle_minutes,payout_delay_days,enforce_paywalls").eq("id", true).maybeSingle();
  const value = {
    mode: ((data?.mode as string) ?? "test") as "test" | "live",
    bankSettleMinutes: Number(data?.bank_settle_minutes ?? 3),
    enforcePaywalls: data?.enforce_paywalls === true,
  };
  if (process.env.NODE_ENV !== "test") billingSettingsCache = { at: Date.now(), value };
  return value;
}

/** An active card or US bank account saved with the processor in use. */
export async function hasActivePaymentMethod(accountId: string) {
  const provider = paymentProvider();
  const { data, error } = await supabase
    .from("billing_methods")
    .select("id")
    .eq("account_id", accountId)
    .eq("status", "active")
    .eq("provider", provider.name)
    .eq("test", !provider.live);
  if (error) throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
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
    supabase.from("billing_methods").select("id").eq("account_id", accountId).eq("status", "active").eq("provider", provider.name).eq("test", !provider.live);
  const { data: profile } = await supabase.from("billing_profiles").select("default_method_id").eq("account_id", accountId).maybeSingle();
  const preferred = (profile?.default_method_id as string | null) ?? null;
  if (preferred) {
    const { data } = await usable().eq("id", preferred).maybeSingle();
    if (data) return data.id as string;
  }
  const { data } = await usable().order("created_at", { ascending: false }).limit(1);
  return (data?.[0]?.id as string | undefined) ?? null;
}

/** A saved card/bank that belongs to the payer, is still active, and was saved with the processor in use. */
/** `anyProcessor`: also one saved with a processor no longer in use (only for removing it). */
export async function savedMethod(accountId: string, methodId: string, { anyProcessor = false } = {}) {
  const { data, error } = await supabase
    .from("billing_methods")
    .select("id,account_id,type,provider,provider_ref,brand,last4,exp_month,exp_year,bank_name,holder_name,status,test")
    .eq("id", methodId)
    .eq("account_id", accountId)
    .eq("status", "active")
    .maybeSingle();
  if (error) throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
  if (!data) throw new BillingError(404, "method_not_found", "Choose a saved card or bank account.");
  const p = paymentProvider();
  if (!anyProcessor && (data.provider !== p.name || data.test !== !p.live))
    throw new BillingError(409, "method_other_processor", "This card or bank account was saved before Stayblz changed how payments work. Remove it and add it again.");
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
    throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
  }
  return rpc<string>(supabase, "billing_customer_save", { p_account: account.id, p_provider: p.name, p_test: !p.live, p_ref: created });
}

async function resolve(payerId: string | null, channel: Channel, method: PayMethod): Promise<Resolved> {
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
      snapshot: { type: m.type, brand: m.brand, last4: m.last4, bankName: m.bank_name, holder: m.holder_name, ref: m.provider_ref, ...(await cardFacts(m.provider_ref, m.type)) },
    };
  }
  if (method.type !== wantType) throw new BillingError(400, "invalid_channel", "That card or bank account can't be used this way.");
  const p = paymentProvider();
  let details;
  try {
    details = typeof method.token === "string" && method.token.length <= 200 ? await p.describe({ token: method.token, type: method.type }) : null;
  } catch {
    throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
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
    snapshot: { type: details.type, brand: details.brand, last4: details.last4, bankName: details.bankName, ref: method.token, funding: details.funding ?? null, billingState: details.billingState ?? null },
  };
}

async function cardFacts(ref: string, type: string): Promise<{ funding?: string | null; billingState?: string | null }> {
  if (type !== "card") return {};
  const p = paymentProvider();
  try {
    const details = p.inspectMethod ? await p.inspectMethod(ref) : null;
    return { funding: details?.funding ?? null, billingState: details?.billingState ?? null };
  } catch {
    return { funding: null, billingState: null };
  }
}

let surchargeReady: boolean | null = null;
/** The surcharge columns exist only after Jason applies the fee migration. Until then the invoice amount is charged. */
export async function cardSurchargeReady(): Promise<boolean> {
  if (surchargeReady !== null) return surchargeReady;
  const { error } = await supabase.from("billing_payments").select("surcharge_cents").limit(1);
  surchargeReady = !error;
  return surchargeReady;
}

export async function passCardFeesFor(stableId: string | null): Promise<boolean> {
  const fallback = platformFeeConfig().passCardFeesDefault;
  if (!stableId) return fallback;
  const { data, error } = await supabase.from("billing_merchants").select("pass_card_fees").eq("stable_id", stableId).maybeSingle();
  if (error || !data || typeof data.pass_card_fees !== "boolean") return fallback;
  return data.pass_card_fees;
}

export const GUEST_ACH_REF = "guest_ach";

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
    metadata: chargeMetadata(c),
  };
}

function chargeMetadata(c: ChargeContext): Record<string, string> {
  const metadata: Record<string, string> = { paymentId: c.paymentId, invoiceId: c.invoiceId, ...(c.stableId ? { stableId: c.stableId } : {}) };
  if (c.issuer === "stable") {
    metadata.stayblz_fee_cents = String(c.fee);
    metadata.fee_bps = String(
      payerFeesOn() ? (c.channel === "bank" ? payerFeeConfig().barnAchBps : payerFeeConfig().barnCardBps) : platformFeeConfig().platformBps,
    );
    if (payerFeesOn()) metadata.fee_label = SERVICE_FEE_LABEL;
  }
  return metadata;
}

/** Barn Office and the payer see gross, Stayblz fee, and net. `fee` / `net` stay for the current screens. */
export function withFeeFields<T extends { fee: number; net: number }>(payment: T): T & { feeCents: number; netCents: number } {
  return { ...payment, feeCents: payment.fee, netCents: payment.net };
}

function withPayFees(result: PayResult): PayResult {
  return { ...result, payment: withFeeFields(result.payment) };
}

/**
 * The fee SQL stored comes from Billing settings (card 2.99%, and so on). The live platform fee is the env rate,
 * deducted from the barn. Write it on the pending row before the processor sees the charge, so the ledger, the
 * retry, and Stripe's application_fee_amount are the same number. A payment the processor already answered keeps
 * the fee it was sent with.
 */
export async function lockPlatformFee(context: ChargeContext): Promise<ChargeContext> {
  if (context.issuer !== "stable" || context.channel === "offline" || context.providerRef) return context;
  const ready = await cardSurchargeReady();
  const { data: row } = await supabase.from("billing_payments").select("amount_cents,channel,method").eq("id", context.paymentId).maybeSingle();
  const method = (row?.method ?? {}) as { funding?: string | null; billingState?: string | null; surchargeCents?: number };
  let storedSurcharge = 0;
  if (ready) {
    const extra = await supabase.from("billing_payments").select("surcharge_cents").eq("id", context.paymentId).maybeSingle();
    storedSurcharge = Number((extra.data as { surcharge_cents?: number } | null)?.surcharge_cents ?? 0) || 0;
  }
  const surcharge = storedSurcharge || Number(method.surchargeCents ?? 0) || 0;
  const invoiceCents = Math.max(0, context.amount - surcharge);
  const patch: Record<string, number | string | boolean> = {};
  let fee: number;
  let platform: number;
  if (payerFeesOn()) {
    const quote = quotePayerPayment({
      invoiceCents,
      channel: context.channel,
      funding: method.funding ?? null,
      billingState: method.billingState ?? null,
    });
    if (quote.totalCents !== context.amount) {
      throw new BillingError(409, "invoice_changed", "This invoice changed. Refresh and confirm the new total before paying.");
    }
    fee = quote.applicationFeeCents;
    platform = quote.barnCoveredCents;
    patch.payer_fee_cents = quote.payerFeeCents;
    patch.service_fee_cents = quote.serviceFeeCents;
    patch.card_surcharge_cents = quote.surchargeCents;
    patch.barn_covered_cents = quote.barnCoveredCents;
    patch.payer_fee_kind = context.channel === "bank" ? "ach" : quote.cardWithoutSurcharge ? "card_without_surcharge" : "credit";
    patch.card_without_surcharge = quote.cardWithoutSurcharge;
    patch.fee_label = quote.surchargeCents > 0 ? quote.label : SERVICE_FEE_LABEL;
  } else {
    const quote = quoteBarnPayment({
      invoiceCents,
      channel: context.channel,
      funding: method.funding ?? null,
      billingState: method.billingState ?? null,
      passCardFees: surcharge > 0,
    });
    fee = quote.applicationFeeCents;
    platform = platformFeeCents(invoiceCents);
  }
  patch.fee_cents = fee;
  // Always persist the Stayblz platform fee, even when the surcharge is 0 and fee_cents already matches.
  // A later refund uses platform_fee_cents; leaving the default 0 would treat the platform fee as nothing.
  if (ready) patch.platform_fee_cents = platform;
  const { error } = await supabase.from("billing_payments").update(patch).eq("id", context.paymentId).eq("status", "pending").is("provider_ref", null);
  if (error && payerFeesOn() && /payer_fee_|card_without_surcharge|fee_label|schema cache|does not exist/i.test(String(error.message ?? ""))) {
    throw new BillingError(503, "schema_pending", "Payer fees are not ready on this server yet.");
  }
  if (error) throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
  return { ...context, fee };
}

/** How a payment ends: the processor's answer, or "the processor never received it" (no processor reference). */
export type PaymentOutcome = ChargeOutcome | { status: "failed"; providerRef: null; failureCode: string; failureMessage: string };

/** Records the processor's answer (SQL billing_pay_finish; the same answer twice changes nothing). */
export async function finishPayment(paymentId: string, outcome: PaymentOutcome): Promise<PayResult> {
  const s = await billingSettings();
  const result = await rpc<PayResult>(supabase, "billing_pay_finish", {
    p_payment: paymentId,
    p_status: outcome.status,
    p_ref: outcome.providerRef,
    p_code: outcome.status === "failed" ? outcome.failureCode : null,
    p_message: outcome.status === "failed" ? outcome.failureMessage : null,
    p_settles_at: outcome.status === "processing" ? new Date(Date.now() + s.bankSettleMinutes * 60_000).toISOString() : null,
  });
  if (outcome.status === "requires_action" && result.payment.status === "pending")
    result.action = { type: "confirm", paymentId, clientSecret: outcome.clientSecret };
  return withPayFees(result);
}

/**
 * Pays an invoice. `key` = the browser's idempotency key for this attempt (or the schedule's for automatic
 * collection). Same key again = the same payment back, never a second charge.
 */
/** Amount to charge. Null means the invoice balance. A credit-card surcharge is added only after the fee migration. */
async function chargeAmountFor(invoiceId: string, channel: Channel, snapshot: Record<string, unknown>, dueHint?: number | null): Promise<number | null> {
  if (channel === "offline") return null;
  if (!payerFeesOn() && channel === "bank") return null;
  if (!(await cardSurchargeReady())) {
    if (payerFeesOn()) throw new BillingError(503, "schema_pending", "Payer fees are not ready on this server yet.");
    return null;
  }
  const { data: inv } = await supabase.from("billing_invoices").select("issuer,stable_id,total_cents,amount_paid_cents,status").eq("id", invoiceId).maybeSingle();
  if (!inv || inv.issuer !== "stable" || inv.status !== "open") return null;
  const due = dueHint ?? Number(inv.total_cents) - Number(inv.amount_paid_cents);
  if (payerFeesOn()) {
    const quote = quotePayerPayment({
      invoiceCents: due,
      channel,
      funding: typeof snapshot.funding === "string" ? snapshot.funding : null,
      billingState: typeof snapshot.billingState === "string" ? snapshot.billingState : null,
    });
    snapshot.surchargeCents = quote.payerFeeCents;
    return quote.payerFeeCents > 0 ? quote.totalCents : null;
  }
  const quote = quoteBarnPayment({
    invoiceCents: due,
    channel,
    funding: typeof snapshot.funding === "string" ? snapshot.funding : null,
    billingState: typeof snapshot.billingState === "string" ? snapshot.billingState : null,
    passCardFees: await passCardFeesFor(inv.stable_id as string | null),
  });
  snapshot.surchargeCents = quote.cardFeeCents;
  return quote.cardFeeCents > 0 ? quote.totalCents : null;
}

/** Starts a payment. After the invoice-edit migration, the start also refuses a stale quoted balance. */
async function startInvoicePayment(args: Record<string, unknown>, expectedDue: number | null) {
  if (await invoiceEditReady()) {
    return rpc<PayResult & { charge?: ChargeContext }>(supabase, "billing_pay_start_checked", { ...args, p_expected_due: expectedDue });
  }
  return rpc<PayResult & { charge?: ChargeContext }>(supabase, "billing_pay_start", args);
}

export async function payInvoice(opts: {
  invoiceId: string;
  payerId: string | null;
  actorId: string | null;
  channel: Channel;
  method: PayMethod;
  key: string;
  auto?: boolean;
}): Promise<PayResult> {
  const provider = paymentProvider();
  const resolved = await resolve(opts.payerId, opts.channel, opts.method);
  const expectedDue = await currentInvoiceDue(opts.invoiceId);
  const start = await startInvoicePayment({
    p_invoice: opts.invoiceId,
    p_payer: opts.payerId,
    p_channel: opts.channel,
    p_method_id: resolved.methodId,
    p_method: resolved.snapshot,
    p_amount: opts.method.kind === "offline" ? opts.method.amountCents : await chargeAmountFor(opts.invoiceId, opts.channel, resolved.snapshot, expectedDue),
    p_key: opts.key,
    p_actor: opts.actorId,
    p_auto: opts.auto ?? false,
    p_offline_kind: opts.method.kind === "offline" ? opts.method.offlineKind : null,
    p_reference: opts.method.kind === "offline" ? opts.method.reference : null,
    p_provider: provider.name,
    p_test: !provider.live,
  }, expectedDue);
  if (opts.channel === "offline") {
    void announcePaid(start).catch(() => undefined);
    return withPayFees(start);
  }
  // The same attempt again: report how it ended, or (still pending) finish it with the same key. A retried attempt is
  // always sent with the card/bank it started with (never one chosen later), so the processor sees the same request.
  if (start.replayed && start.payment.status !== "pending") return withPayFees(start);
  const started = start.charge;
  if (!started) throw new BillingError(409, "payment_in_progress", "A payment for this bill is already in progress. Wait for it to finish before trying again.");
  // A payment started with a processor that's no longer in use can't be finished from here (the sweep reports it).
  if (started.provider !== provider.name) throw new BillingError(409, "payment_in_progress", "A payment for this bill is already in progress. Wait for it to finish before trying again.");
  const context = await lockPlatformFee(started);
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
  // A webhook or the schedule may already have finished this payment; announce only the first time.
  if (result.payment.status === "succeeded" && !result.already) void announcePaid(result).catch(() => undefined);
  else if (result.payment.status === "failed" && opts.auto) await afterFailure(context.invoiceId, result.payment.failureCode, true).catch(() => undefined);
  return result;
}

/** Guest ACH on a pay link. Creates an unconfirmed bank PaymentIntent; the browser collects the account. */
export async function startGuestBankPayment(opts: { invoiceId: string; payerId: string | null; actorId: string | null; key: string }): Promise<PayResult> {
  const provider = paymentProvider();
  if (!provider.startGuestBank) throw new BillingError(409, "guest_ach_unavailable", "Bank pay from this link isn't available yet.");
  const expectedDue = await currentInvoiceDue(opts.invoiceId);
  const start = await startInvoicePayment({
    p_invoice: opts.invoiceId,
    p_payer: opts.payerId,
    p_channel: "bank",
    p_method_id: null,
    p_method: { type: "bank", brand: "", last4: "", bankName: "", ref: GUEST_ACH_REF },
    p_amount: await chargeAmountFor(opts.invoiceId, "bank", { type: "bank" }, expectedDue),
    p_key: opts.key,
    p_actor: opts.actorId,
    p_auto: false,
    p_offline_kind: null,
    p_reference: null,
    p_provider: provider.name,
    p_test: !provider.live,
  }, expectedDue);
  if (start.replayed && start.payment.status !== "pending") return withPayFees(start);
  const started = start.charge;
  if (!started) throw new BillingError(409, "payment_in_progress", "A payment for this bill is already in progress. Wait for it to finish before trying again.");
  if (started.provider !== provider.name) throw new BillingError(409, "payment_in_progress", "A payment for this bill is already in progress. Wait for it to finish before trying again.");
  if (start.replayed && started.providerRef) {
    const current = await checkPayment(started.paymentId);
    return current;
  }
  const context = await lockPlatformFee(started);
  let outcome: ChargeOutcome;
  try {
    outcome = await provider.startGuestBank({
      idempotencyKey: context.paymentId,
      amountCents: context.amount,
      currency: "usd",
      channel: "bank",
      customerRef: null,
      offSession: false,
      merchant: context.issuer === "stable" ? { ref: context.merchantRef, feeCents: context.fee, statementName: context.statementName ?? "" } : null,
      description: `Stayblz ${context.issuer === "stable" ? "invoice" : "bill"} ${context.invoiceNumber ?? ""}`.trim(),
      metadata: chargeMetadata(context),
    });
  } catch (error) {
    if (error instanceof BillingError) throw error;
    throw new BillingError(503, "payment_unconfirmed", "We couldn't confirm this payment yet. We'll check again in a minute; please don't pay again in the meantime.");
  }
  return finishPayment(context.paymentId, outcome);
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
  const s = await billingSettings();
  const provider = providerFor(c.provider, s.mode === "live");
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
  return withPayFees(result);
}

/** Can a bill be paid by card/bank right now? Stayblz's own bills: yes. A stable's: only once its processor account
 *  takes payments with the processor in use (the same rule billing_pay_start enforces). For the payer's screen. */
export async function canPayOnline(invoice: { issuer: string; stableId: string | null }) {
  if (invoice.issuer !== "stable" || !invoice.stableId) return true;
  const p = paymentProvider();
  const { data } = await supabase.from("billing_merchants").select("status,charges_enabled,provider,test").eq("stable_id", invoice.stableId).maybeSingle();
  return !!data && data.status === "active" && data.charges_enabled === true && data.provider === p.name && data.test === !p.live;
}

/** Subscribe: create the subscription, then pay its first invoice (unless it starts with a free trial). */
export async function subscribe(opts: { accountId: string; planId: string; methodId: string; coupon: string | null; key: string }) {
  const method = await savedMethod(opts.accountId, opts.methodId);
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
    if (outcome.status === "succeeded" && start.merchantRef && provider.returnPlatformFee) {
      const ready = await cardSurchargeReady();
      const { data: paid } = await supabase.from("billing_payments").select("amount_cents").eq("id", opts.paymentId).maybeSingle();
      const charged = Number(paid?.amount_cents ?? 0);
      let surcharge = 0;
      let platform = platformFeeCents(charged);
      if (ready) {
        const extra = await supabase.from("billing_payments").select("platform_fee_cents,surcharge_cents").eq("id", opts.paymentId).maybeSingle();
        const fees = extra.data as { platform_fee_cents?: number; surcharge_cents?: number } | null;
        surcharge = Number(fees?.surcharge_cents ?? 0) || 0;
        platform = Number(fees?.platform_fee_cents ?? 0) || platformFeeCents(Math.max(0, charged - surcharge));
      }
      const back = charged > 0 && platform > 0 ? Math.round((platform * start.refund.amount_cents) / charged) : 0;
      if (back > 0) await provider.returnPlatformFee({ paymentRef: start.paymentRef ?? "", amountCents: back, idempotencyKey: start.refund.id }).catch(() => undefined);
    }
  }
  announceRefund(done, !!start.offline);
  return done;
}

/** Pays out (all of) a stable's available balance to its payout bank account. */
export async function payout(opts: { stableId: string; amountCents: number | null; key: string; actorId: string }) {
  const s = await billingSettings();
  const existing = await supabase.from("billing_payouts").select("id,stable_id,status").eq("idempotency_key", opts.key).maybeSingle();
  if (existing.data && existing.data.stable_id !== opts.stableId) throw new BillingError(409, "idempotency_conflict", "This request was already used for something else. Refresh and try again.");
  let amountCents = opts.amountCents;
  if (!existing.data) {
    const merchant = await supabase.from("billing_merchants").select("payouts_enabled").eq("stable_id", opts.stableId).maybeSingle();
    if (merchant.data?.payouts_enabled === true) {
      const presented = await presentStableBalance(opts.stableId);
      amountCents = opts.amountCents ?? presented.available;
      if (amountCents < 100 && (presented.pending > 0 || !presented.processorBalanceKnown || presented.available < 100)) {
        await requireProcessorAvailable(opts.stableId, Math.max(amountCents, 100));
      }
      await requireProcessorAvailable(opts.stableId, amountCents);
    }
  }
  const start = await rpc<{ payout: { id: string; status: string; amount_cents: number }; replayed: boolean; destinationRef?: string | null; merchantRef?: string | null; provider?: string }>(
    supabase,
    "billing_payout_start",
    { p_stable: opts.stableId, p_amount: amountCents, p_key: opts.key, p_actor: opts.actorId },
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
  clearPayoutBalanceCache(opts.stableId);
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

/** Can this person use a paid feature? Staff can always (to check it); paywalls off = everyone. */
export async function featureAccess(user: { id: string; role: string }, feature: string) {
  try {
    const s = await billingSettings();
    if (!s.enforcePaywalls) return { allowed: true, reason: "open" as const, enforced: false };
    if (user.role === "admin" || user.role === "superadmin") return { allowed: true, reason: "staff" as const, enforced: true };
    const { data, error } = await supabase.rpc("billing_features", { p_account: user.id });
    if (error) throw error;
    const has = Array.isArray(data) && (data as string[]).includes(feature);
    return { allowed: has, reason: has ? ("subscribed" as const) : ("required" as const), enforced: true };
  } catch {
    // Billing unreachable: don't lock paying people out of what they bought (the paywall is off by default anyway).
    return { allowed: true, reason: "unavailable" as const, enforced: false };
  }
}
