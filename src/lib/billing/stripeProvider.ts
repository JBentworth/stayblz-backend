import { createHash } from "node:crypto";
import Stripe from "stripe";
import { BillingError, WebhookRejected } from "./errors";
import { FAILURE_WORDS } from "./testProcessor";
import type { ChargeOutcome, ChargeRequest, MerchantState, MethodDetails, PaymentProvider, ProviderEvent, RefundOutcome } from "./provider";

/**
 * Stripe as Stayblz's payment processor (provider.ts is the contract; docs/billing-processor-handoff.md the plan).
 *
 * Online cards (Stripe turns an Apple Pay or Google Pay payment into a card) and US bank accounts (ACH).
 * Card readers are refused in plain words until they're built.
 *
 * Bank payments can come back days later, with a fee and an unpaid stable, so one that would come back isn't sent:
 *  - only accounts the bank itself confirms in Stripe's bank window (instant verification, no typed account numbers);
 *  - before each payment the balance is looked up (checkFunds, Stripe Financial Connections). Too low, or the bank
 *    doesn't share it: nothing is charged and the payer is asked for a card. The balance is compared and forgotten:
 *    never stored, logged or shown. Live mode needs Stripe's Financial Connections registration (balances).
 *
 * How the money moves:
 *  - Stayblz's own sales (plans, featured listings): a normal charge; the money stays with Stayblz.
 *  - A stable's invoice: a destination charge. Stripe sends the whole payment to the stable's Stripe account and takes
 *    Stayblz's fee back (application_fee_amount). Stayblz is the business on the card statement; the stable's
 *    statement name follows it (statement_descriptor_suffix).
 *  - Stables have Accounts v2 "recipient" accounts with the Express dashboard. Stayblz is responsible for their
 *    losses and fees (Stripe requires that for Express); payouts are manual, sent by Stayblz's payout button.
 *
 * Safety rules kept here (provider.ts lists them in full):
 *  - Every call that moves money carries our row id as Stripe's idempotency key, and the same request is sent again
 *    exactly as it was the first time (nothing in a request depends on the time), so a re-send never charges twice.
 *  - A decline or a refused request is an answer: nothing was charged, and the payer gets plain words. A timeout, a
 *    lost connection, a Stripe outage, a rate limit or a clash of keys is NOT an answer: it throws, the payment stays
 *    pending, and Stayblz asks again with the same key.
 *  - Only Stripe ids pass through (checked against Stripe's id format before any call), never card numbers. Nothing
 *    here logs anything: no keys, tokens, client secrets or webhook bodies.
 *  - `live` comes from the secret key itself. Under NODE_ENV=test it never talks to Stripe (tests pass a fake client).
 */

/** The parts of the Stripe client used here. Tests pass a fake with the same shape. */
export type StripeClient = Pick<
  Stripe,
  "customers" | "setupIntents" | "paymentMethods" | "paymentIntents" | "refunds" | "accounts" | "balanceSettings" | "payouts" | "transfers" | "charges" | "financialConnections" | "v2"
>;

/** The Stripe API version this file is written and tested against. Changing it means checking every call again. */
const API_VERSION = "2026-11-18.endive";

const PAYMENT_METHOD = /^pm_[A-Za-z0-9]{8,250}$/;
const PAYMENT_INTENT = /^pi_[A-Za-z0-9]{8,250}$/;
const CUSTOMER = /^cus_[A-Za-z0-9]{8,250}$/;
const ACCOUNT = /^acct_[A-Za-z0-9]{8,250}$/;
const REFUND = /^(re|pyr)_[A-Za-z0-9]{8,250}$/;
const PAYOUT = /^po_[A-Za-z0-9]{8,250}$/;
const TRANSFER = /^tr_[A-Za-z0-9]{8,250}$/;
const BANK_LINK = /^fca_[A-Za-z0-9]{8,250}$/;
const ANY_ID = /^[a-z]{2,8}_[A-Za-z0-9]{8,250}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isId = (pattern: RegExp, value: unknown): value is string => typeof value === "string" && pattern.test(value);
/** A Stripe code or field name for the server log (never a message, which can repeat what someone typed). */
const short40 = (text: string | undefined) => String(text ?? "").replace(/[^a-z0-9_.[\]]/gi, "").slice(0, 40);
const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const day = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString().slice(0, 10);

/* ---------- Plain words (shown to people; never Stripe's own text) ---------- */

// Same sentences as the Stayblz test processor, so the website reads the same with either processor.
const CHECK_WORDS = {
  authentication_required: "Your bank needs you to confirm this payment. Pay it yourself from Billing to confirm it.",
  authentication_failed: "The payment wasn't confirmed with your bank.",
  authentication_timeout: "The payment wasn't confirmed in time. Nothing was charged.",
};

type Failure = { failureCode: string; failureMessage: string };

/** A card decline → plain words. Lost, stolen and "fraudulent" declines read as a plain decline on purpose. */
function declineWords(code: string | null | undefined): Failure | null {
  switch (code) {
    case "insufficient_funds":
      return { failureCode: "insufficient_funds", failureMessage: FAILURE_WORDS.insufficient_funds };
    case "expired_card":
      return { failureCode: "expired_card", failureMessage: FAILURE_WORDS.expired_card };
    case "incorrect_cvc":
    case "invalid_cvc":
      return { failureCode: "incorrect_cvc", failureMessage: "The card's security code is wrong. Check it and try again." };
    case "incorrect_number":
    case "invalid_number":
      return { failureCode: "incorrect_number", failureMessage: "The card number is wrong. Check it and try again." };
    case "incorrect_zip":
      return { failureCode: "incorrect_zip", failureMessage: "The ZIP code doesn't match the card. Check it and try again." };
    case "invalid_expiry_month":
    case "invalid_expiry_year":
      return { failureCode: "incorrect_expiry", failureMessage: "The card's expiry date is wrong. Check it and try again." };
    case "processing_error":
    case "try_again_later":
    case "issuer_not_available":
    case "reenter_transaction":
      return { failureCode: "processing_error", failureMessage: FAILURE_WORDS.processing_error };
    case "authentication_required":
      return { failureCode: "authentication_required", failureMessage: CHECK_WORDS.authentication_required };
    case "payment_intent_authentication_failure":
      return { failureCode: "authentication_failed", failureMessage: CHECK_WORDS.authentication_failed };
    case "card_velocity_exceeded":
    case "withdrawal_count_limit_exceeded":
      return { failureCode: "card_declined", failureMessage: "The card's limit has been reached. Try another card or contact your bank." };
    case "card_not_supported":
    case "currency_not_supported":
    case "transaction_not_allowed":
    case "not_permitted":
    case "service_not_allowed":
      return { failureCode: "card_declined", failureMessage: "This card can't be used for this payment. Try another card." };
    default:
      return null;
  }
}

const DECLINED: Failure = { failureCode: "card_declined", failureMessage: FAILURE_WORDS.card_declined };

const BANK_CLOSED: Failure = { failureCode: "account_closed", failureMessage: FAILURE_WORDS.account_closed };
const BANK_BLOCKED: Failure = { failureCode: "bank_blocked", failureMessage: "The bank doesn't allow payments from this account. Connect another bank account or use a card." };
const BANK_LOW: Failure = { failureCode: "insufficient_funds", failureMessage: "There isn't enough money in this bank account for this payment, so nothing was charged. Use a card instead." };
const BANK_UNCHECKED: Failure = {
  failureCode: "balance_unavailable",
  failureMessage: "Your bank didn't let us check this account, so nothing was charged. Use a card instead, or remove the bank account and connect it again.",
};

/** Why a bank payment failed or came back → plain words. */
function bankDeclined(...codes: (string | null | undefined)[]): Failure {
  for (const code of codes) {
    switch (code) {
      case "insufficient_funds":
        return { failureCode: "insufficient_funds", failureMessage: "There wasn't enough money in the bank account." };
      case "account_closed":
      case "bank_account_closed":
        return BANK_CLOSED;
      case "no_account":
      case "invalid_account_number":
      case "bank_account_unusable":
      case "bank_account_restricted":
      case "bank_account_frozen":
      case "bank_account_invalid_details":
      case "tokenized_account_number_deactivated":
      case "payment_method_bank_account_blocked":
        return BANK_BLOCKED;
      case "debit_not_authorized":
        return { failureCode: "debit_not_authorized", failureMessage: "The bank says this payment wasn't allowed. Use a card, or connect another bank account." };
      case "processing_error":
        return { failureCode: "processing_error", failureMessage: "The bank payment couldn't be taken right now. Try again in a moment." };
    }
  }
  return { failureCode: "bank_declined", failureMessage: "The bank didn't accept this payment. Use a card, or try another bank account." };
}

/** The most specific words for a decline: the bank's reason first, then Stripe's code, then a plain decline. */
function declined(...codes: (string | null | undefined)[]): Failure {
  for (const code of codes) {
    const words = declineWords(code);
    if (words) return words;
  }
  return DECLINED;
}

/** A charge Stripe refused before trying the card or bank (nothing was charged). */
function refusedWords(e: StripeErrorLike, bank: boolean): Failure {
  const param = typeof e.param === "string" ? e.param : "";
  const way = bank ? "bank account" : "card";
  if (e.code === "amount_too_small") return { failureCode: "amount_too_small", failureMessage: `This amount is too small to pay by ${way}.` };
  if (e.code === "amount_too_large") return { failureCode: "amount_too_large", failureMessage: `This amount is too large to pay by ${way} in one payment.` };
  if (bank && e.code === "payment_method_bank_account_blocked") return BANK_BLOCKED;
  if (param.includes("moto"))
    return { failureCode: "card_by_phone_off", failureMessage: "Card payments taken over the phone aren't switched on yet. Send the client a payment link instead." };
  if (param.startsWith("transfer_data") || param === "application_fee_amount" || e.code === "insufficient_capabilities_for_transfer")
    return { failureCode: "merchant_not_ready", failureMessage: "This stable can't take card payments yet. The stable's owner needs to finish setting up payments." };
  if (param === "payment_method" || e.code === "resource_missing" || e.code === "payment_method_unexpected_state")
    return { failureCode: "invalid_method", failureMessage: bank ? BANK_UNUSABLE : CARD_UNUSABLE };
  return { failureCode: "processing_error", failureMessage: "The payment couldn't be started, and nothing was charged. Try again in a moment." };
}

function refundWords(code: string | null | undefined): string {
  switch (code) {
    case "charge_disputed":
    case "charge_for_pending_refund_disputed":
      return "This payment is disputed, so it can't be refunded now.";
    case "charge_already_refunded":
      return "This payment has already been refunded in full.";
    case "amount_too_large":
      return "The refund is more than what's left of this payment.";
    case "expired_or_canceled_card":
    case "lost_or_stolen_card":
      return "The refund couldn't reach the card. Contact the client to return the money another way.";
    case "insufficient_funds":
    case "balance_insufficient":
      return "There isn't enough money in the Stripe balance to send this refund yet. Try again later.";
    default:
      return "The refund couldn't be sent. Try again later.";
  }
}

function payoutWords(code: string | null | undefined): string {
  switch (code) {
    case "balance_insufficient":
    case "insufficient_funds":
      return "There isn't enough available in the stable's Stripe balance yet. Card payments become available for payout after a few days.";
    case "payouts_not_allowed":
    case "account_invalid":
      return "Stripe hasn't switched on payouts for this stable yet. Finish setting up with Stripe first.";
    case "account_closed":
    case "account_frozen":
    case "bank_account_restricted":
    case "could_not_process":
    case "debit_not_authorized":
    case "incorrect_account_holder_name":
    case "invalid_account_number":
    case "invalid_currency":
    case "no_account":
      return "The bank refused the payout. Check the payout bank account in Stripe.";
    default:
      return "The payout didn't go through. Try again later.";
  }
}

function moveWords(code: string | null | undefined, side: "stable" | "stayblz"): string {
  if (code === "balance_insufficient" || code === "insufficient_funds")
    return side === "stable" ? "There isn't enough money in the stable's Stripe balance yet." : "There isn't enough money in Stayblz's Stripe balance yet.";
  return "Stripe refused the move.";
}

/** What a stable still has to do, from Stripe's list of missing details. */
function requirementWords(field: string): string {
  if (field === "external_account") return "Add a bank account for payouts";
  if (field.startsWith("tos_acceptance")) return "Accept Stripe's terms";
  if (field.startsWith("business_profile")) return "Describe the business (website or what it sells)";
  if (field === "business_type") return "Choose the type of business";
  if (field === "company.tax_id") return "Add the business's tax ID (EIN)";
  if (field.startsWith("company.verification")) return "Upload a document that proves the business is registered";
  if (field.startsWith("company.")) return "Add the business details";
  if (field.includes("verification.document") || field.includes("verification.additional_document")) return "Upload a photo ID for the owner";
  if (field.includes("id_number") || field.includes("ssn_last_4")) return "Confirm the owner's identity (Social Security number)";
  if (/^(individual|representative|owners|directors|executives|relationship|person_)/.test(field)) return "Add the owner's personal details";
  return "Finish setting up with Stripe";
}

/* ---------- Stripe objects → Stayblz's shapes ---------- */

const CANCELABLE = new Set(["requires_payment_method", "requires_confirmation", "requires_action"]);

/** A PaymentIntent as Stayblz sees it. `offSession`: nobody is there for a bank check, so one fails the payment. */
function mapIntent(pi: Stripe.PaymentIntent, offSession: boolean): ChargeOutcome {
  const providerRef = pi.id;
  const failed = (...codes: (string | null | undefined)[]) => (isBankPayment(pi) ? bankDeclined(...codes) : declined(...codes));
  switch (pi.status) {
    case "succeeded":
      return { status: "succeeded", providerRef };
    case "processing":
    // Never asked for (Stripe captures card payments itself); if it ever happens, the money isn't taken yet.
    // falls through
    case "requires_capture":
      return { status: "processing", providerRef };
    case "requires_action":
      if (offSession || !pi.client_secret) return { status: "failed", providerRef, ...declined("authentication_required") };
      return { status: "requires_action", providerRef, clientSecret: pi.client_secret };
    case "canceled":
      return pi.cancellation_reason === "abandoned"
        ? { status: "failed", providerRef, failureCode: "authentication_timeout", failureMessage: CHECK_WORDS.authentication_timeout }
        : { status: "failed", providerRef, failureCode: "canceled", failureMessage: "The payment was called off. Nothing was charged." };
    default: {
      // requires_payment_method (declined, or the bank check failed) or requires_confirmation (never confirmed).
      const last = pi.last_payment_error;
      if (!last) return { status: "failed", providerRef, failureCode: "processing_error", failureMessage: "The payment didn't go through, and nothing was charged. Try again." };
      return { status: "failed", providerRef, ...failed(last.decline_code, last.code) };
    }
  }
}

/** Was this payment made from a bank account? (It decides the words for a failure.) */
function isBankPayment(pi: Stripe.PaymentIntent) {
  const last = pi.last_payment_error;
  const types = pi.payment_method_types;
  return (last?.payment_method_type ?? last?.payment_method?.type) === "us_bank_account" || (Array.isArray(types) && types.length === 1 && types[0] === "us_bank_account");
}

function mapRefund(re: Stripe.Refund): RefundOutcome {
  if (re.status === "succeeded") return { status: "succeeded", providerRef: re.id };
  if (re.status === "failed" || re.status === "canceled") return { status: "failed", providerRef: re.id, message: refundWords(re.failure_reason) };
  return { status: "pending", providerRef: re.id };
}

function bankDetails(bank: NonNullable<Stripe.PaymentMethod["us_bank_account"]>): MethodDetails {
  return {
    type: "bank",
    brand: "",
    last4: String(bank.last4 ?? ""),
    bankName: String(bank.bank_name ?? "Bank account").slice(0, 80),
    expMonth: null,
    expYear: null,
  };
}

function cardDetails(card: Stripe.PaymentMethod.Card): MethodDetails {
  return {
    type: "card",
    brand: String(card.brand ?? "").slice(0, 20),
    last4: String(card.last4 ?? ""),
    bankName: "",
    expMonth: Number.isInteger(card.exp_month) ? card.exp_month : null,
    expYear: Number.isInteger(card.exp_year) ? card.exp_year : null,
  };
}

/** A stable's Stripe account (read with the v1 API, which also reads v2 accounts). */
function merchantState(account: Stripe.Account): MerchantState {
  const req = account.requirements;
  const words = new Set<string>();
  if (req?.disabled_reason?.startsWith("rejected")) words.add("Stripe can't accept this account. Contact Stayblz support");
  for (const field of [...(req?.past_due ?? []), ...(req?.currently_due ?? [])]) words.add(requirementWords(String(field)));
  if (words.size === 0 && (req?.pending_verification?.length ?? 0) > 0) words.add("Stripe is checking the details. This usually takes a day or two");
  const banks = account.external_accounts?.data ?? [];
  const bank = banks.find((b) => "default_for_currency" in b && b.default_for_currency) ?? banks[0];
  let payout: MerchantState["payout"] = null;
  if (bank?.object === "bank_account") payout = { bankName: String(bank.bank_name ?? "Bank account").slice(0, 80), last4: String(bank.last4 ?? "").slice(-4) };
  else if (bank?.object === "card") payout = { bankName: `${String(bank.brand ?? "Debit")} debit card`.slice(0, 80), last4: String(bank.last4 ?? "").slice(-4) };
  return {
    // Destination charges need the stable's account to receive transfers (v2 "stripe_transfers" = v1 "transfers").
    chargesEnabled: account.capabilities?.transfers === "active",
    payoutsEnabled: account.payouts_enabled === true,
    requirements: [...words].slice(0, 20),
    payout,
  };
}

const DISPUTE_STATUS: Record<string, "needs_response" | "under_review" | "won" | "lost" | "closed"> = {
  warning_needs_response: "needs_response",
  needs_response: "needs_response",
  warning_under_review: "under_review",
  under_review: "under_review",
  won: "won",
  lost: "lost",
  warning_closed: "closed",
  prevented: "closed",
};

/* ---------- Errors ---------- */

interface StripeErrorLike {
  type?: string;
  statusCode?: number;
  code?: string;
  decline_code?: string;
  param?: string;
  payment_intent?: { id?: unknown } | null;
}

const asStripeError = (e: unknown): StripeErrorLike | null =>
  e && typeof e === "object" && typeof (e as StripeErrorLike).type === "string" && (e as StripeErrorLike).type!.startsWith("Stripe") ? (e as StripeErrorLike) : null;

/** Stripe said no for certain (a decline, or a request it refused). Anything else is "we don't know". */
function refusal(e: unknown): StripeErrorLike | null {
  const err = asStripeError(e);
  if (!err) return null;
  if (err.code === "idempotency_key_in_use" || err.code === "lock_timeout" || err.code === "rate_limit") return null;
  if (err.type === "StripeCardError") return err;
  const definite = err.type === "StripeInvalidRequestError" || err.type === "StripePermissionError" || err.type === "StripeAuthenticationError";
  return definite && [400, 401, 403, 404].includes(err.statusCode ?? 0) ? err : null;
}

/** Stripe doesn't have that card (or it belongs to another Stripe account). Stayblz's own key being refused isn't
 *  the card's fault: that throws, and the payer is told billing is unavailable. */
const notFound = (e: unknown) => {
  const no = refusal(e);
  return !!no && no.type !== "StripeCardError" && no.type !== "StripeAuthenticationError";
};

/* ---------- Settings ---------- */

interface StripeSettings {
  secretKey: string;
  publishableKey: string;
  webhookSecrets: string[];
  live: boolean;
}

/** Reads and checks the settings. Error messages name settings, never their values. */
function readSettings(env: NodeJS.ProcessEnv): StripeSettings {
  const secretKey = (env.STRIPE_SECRET_KEY ?? "").trim();
  const publishableKey = (env.STRIPE_PUBLISHABLE_KEY ?? "").trim();
  const webhook = (env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  const connectWebhook = (env.STRIPE_CONNECT_WEBHOOK_SECRET ?? "").trim();
  const key = /^(sk|rk)_(test|live)_[A-Za-z0-9]{10,}$/.exec(secretKey);
  if (!key) throw new Error("STRIPE_SECRET_KEY is missing or isn't a Stripe secret key");
  const pk = /^pk_(test|live)_[A-Za-z0-9]{10,}$/.exec(publishableKey);
  if (!pk) throw new Error("STRIPE_PUBLISHABLE_KEY is missing or isn't a Stripe publishable key");
  if (pk[1] !== key[2]) throw new Error("STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY are from different modes (test and live)");
  if (!/^whsec_[A-Za-z0-9]{10,}$/.test(webhook)) throw new Error("STRIPE_WEBHOOK_SECRET is missing or isn't a Stripe webhook secret");
  if (connectWebhook && !/^whsec_[A-Za-z0-9]{10,}$/.test(connectWebhook)) throw new Error("STRIPE_CONNECT_WEBHOOK_SECRET isn't a Stripe webhook secret");
  return { secretKey, publishableKey, webhookSecrets: connectWebhook && connectWebhook !== webhook ? [webhook, connectWebhook] : [webhook], live: key[2] === "live" };
}

/* ---------- The provider ---------- */

/**
 * Settings (server .env only): STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET (the webhook for
 * Stayblz's own account) and STRIPE_CONNECT_WEBHOOK_SECRET (the webhook for stables' accounts; can be left out when
 * one secret signs both, as with `stripe listen`). Throws when they're missing or don't fit together.
 */
export function stripeProvider(options: { env?: NodeJS.ProcessEnv; client?: StripeClient; wait?: (ms: number) => Promise<void> } = {}): PaymentProvider {
  const env = options.env ?? process.env;
  const settings = readSettings(env);
  if (!options.client && env.NODE_ENV === "test") throw new Error("Stripe is switched off in automated tests");
  const stripe: StripeClient = options.client ?? new Stripe(settings.secretKey, { apiVersion: API_VERSION, maxNetworkRetries: 2, timeout: 30_000 });
  const live = settings.live;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  /** What the browser's bank window needs. Stripe refuses it until bank payments (and balance checks) are switched on. */
  async function bankSetup(customer: string) {
    try {
      const setup = await stripe.setupIntents.create({
        customer,
        usage: "off_session",
        allowed_payment_method_types: ["us_bank_account"],
        payment_method_options: {
          us_bank_account: { financial_connections: { permissions: ["payment_method", "balances"], prefetch: ["balances"] }, verification_method: "instant" },
        },
      });
      return { clientSecret: setup.client_secret };
    } catch (e) {
      const no = refusal(e);
      if (!no || no.type === "StripeAuthenticationError") throw e;
      // The reason goes to the server log (a Stripe code, nothing personal); people are sent to a card.
      console.error(`[billing] Stripe refused a bank setup: ${short40(no.type)} ${short40(no.code)} ${short40(no.param)}`.trim());
      throw new BillingError(409, "bank_unavailable", "Bank accounts can't be added right now. Use a card instead.");
    }
  }

  /** Gives up on a payment Stayblz has recorded as failed, so nobody can finish it later. Best effort. */
  async function callOff(pi: Stripe.PaymentIntent) {
    if (!CANCELABLE.has(pi.status)) return;
    await stripe.paymentIntents.cancel(pi.id).catch(() => undefined);
  }

  const provider: PaymentProvider = {
    name: "stripe",
    live,
    label: "Stripe",
    payoutBankInStayblz: false,

    publicConfig() {
      return { provider: "stripe", live, label: "Stripe", publishableKey: settings.publishableKey, payoutBankInStayblz: false };
    },

    /* ---- People who pay ---- */

    async createCustomer({ accountId, email, name }) {
      if (!UUID.test(accountId)) throw new Error("not a Stayblz account id");
      const params: Stripe.CustomerCreateParams = {
        ...(email ? { email: email.slice(0, 254) } : {}),
        ...(name ? { name: name.slice(0, 120) } : {}),
        metadata: { accountId },
      };
      // Same account and details = the same customer, even if two tabs ask at once.
      const customer = await stripe.customers.create(params, { idempotencyKey: `stayblz-customer-${accountId}-${short(JSON.stringify(params))}` });
      return customer.id;
    },

    async startSetup({ customerRef, type }) {
      if (!isId(CUSTOMER, customerRef)) throw new Error("not a Stripe customer");
      // This Stripe SDK names the list allowed_payment_method_types. A US bank uses Stripe's bank window, which the
      // browser finishes with collectBankAccountForSetup.
      if (type === "bank") return bankSetup(customerRef);
      const setup = await stripe.setupIntents.create({ customer: customerRef, usage: "off_session", allowed_payment_method_types: ["card"] });
      return { clientSecret: setup.client_secret };
    },

    async startGuestSetup({ guestOf, email, name }) {
      if (!UUID.test(guestOf)) throw new Error("not a Stayblz invoice id");
      // Stripe only charges a bank account later if it belongs to a customer, so someone paying by link gets one for this
      // bill alone. Stripe also emails them the bank authorization there.
      const params: Stripe.CustomerCreateParams = { email: email.slice(0, 254), name: name.slice(0, 120), metadata: { stayblzGuest: guestOf } };
      const customer = await stripe.customers.create(params, { idempotencyKey: `stayblz-guest-${guestOf}-${short(JSON.stringify(params))}` });
      return bankSetup(customer.id);
    },

    async saveMethod({ customerRef, token, type }) {
      const unusable = { ok: false as const, code: "invalid_method", message: type === "bank" ? "This bank account can't be used. Check the details and try again." : "This card can't be used. Check the details and try again." };
      if (type !== "card" && type !== "bank") return unusable;
      if (!isId(PAYMENT_METHOD, token) || !isId(CUSTOMER, customerRef)) return unusable;
      let pm: Stripe.PaymentMethod;
      try {
        pm = await stripe.paymentMethods.retrieve(token);
      } catch (e) {
        if (notFound(e)) return unusable;
        throw e;
      }
      if (type === "bank") {
        if (pm.type !== "us_bank_account" || !pm.us_bank_account) return unusable;
        const verified = (pm.us_bank_account as { status?: string | null }).status;
        if (verified && verified !== "verified" && verified !== "validated")
          return { ok: false, code: "invalid_method", message: "This bank account isn't verified yet. Finish the bank's check, then save it." };
      } else if (pm.type !== "card" || !pm.card) return unusable;
      const owner = typeof pm.customer === "string" ? pm.customer : (pm.customer?.id ?? null);
      // Someone else's card (or a card from another Stripe account) is never saved here.
      if (owner && owner !== customerRef) return unusable;
      if (!owner) {
        try {
          pm = await stripe.paymentMethods.attach(pm.id, { customer: customerRef });
        } catch (e) {
          const no = refusal(e);
          if (no?.type === "StripeCardError") {
            const words = declined(no.decline_code, no.code);
            return { ok: false, code: words.failureCode, message: words.failureMessage };
          }
          if (notFound(e)) return unusable;
          throw e;
        }
        if (type === "card" && !pm.card) return unusable;
        if (type === "bank" && !pm.us_bank_account) return unusable;
      }
      return { ok: true, ref: pm.id, details: type === "bank" ? bankDetails(pm.us_bank_account!) : cardDetails(pm.card!) };
    },

    async describe({ token, type, guestOf }) {
      if ((type !== "card" && type !== "bank") || !isId(PAYMENT_METHOD, token)) return null;
      let pm: Stripe.PaymentMethod;
      try {
        pm = await stripe.paymentMethods.retrieve(token);
      } catch (e) {
        if (notFound(e)) return null;
        throw e;
      }
      if (type === "bank") {
        // A bank connected on a pay link belongs to the customer startGuestSetup made for that bill, and pays only it.
        if (pm.type !== "us_bank_account" || !pm.us_bank_account || !guestOf) return null;
        const owner = typeof pm.customer === "string" ? pm.customer : pm.customer?.id;
        if (!isId(CUSTOMER, owner)) return null;
        const customer = await stripe.customers.retrieve(owner);
        if (customer.deleted || customer.metadata?.stayblzGuest !== guestOf) return null;
        return { ...bankDetails(pm.us_bank_account), customerRef: owner };
      }
      // A one-off card is fresh from the browser: one already saved to a customer isn't accepted as a one-off token.
      if (pm.customer) return null;
      if (pm.type !== "card" || !pm.card) return null;
      return cardDetails(pm.card);
    },

    async removeMethod({ ref }) {
      if (!isId(PAYMENT_METHOD, ref)) return;
      try {
        await stripe.paymentMethods.detach(ref);
      } catch (e) {
        if (notFound(e)) return; // already removed at Stripe
        throw e;
      }
    },

    /* ---- Money in ---- */

    async checkFunds({ ref, amountCents }) {
      const no = (f: Failure) => ({ ok: false as const, code: f.failureCode, message: f.failureMessage });
      if (!isId(PAYMENT_METHOD, ref)) return no(BANK_BLOCKED);
      let pm: Stripe.PaymentMethod;
      try {
        pm = await stripe.paymentMethods.retrieve(ref);
      } catch (e) {
        if (notFound(e)) return no(BANK_BLOCKED);
        throw e;
      }
      const bank = pm.type === "us_bank_account" ? pm.us_bank_account : null;
      if (!bank) return no(BANK_BLOCKED);
      // Stripe remembers accounts a bank has refused before.
      const blocked = bank.status_details?.blocked;
      if (blocked) return no(blocked.reason === "bank_account_closed" ? BANK_CLOSED : BANK_BLOCKED);
      const balance = isId(BANK_LINK, bank.financial_connections_account) ? await bankBalance(stripe, bank.financial_connections_account, wait) : null;
      if (balance === null) return no(BANK_UNCHECKED);
      return balance >= amountCents ? { ok: true } : no(BANK_LOW);
    },

    async availableOn({ paymentRef }) {
      if (!isId(PAYMENT_INTENT, paymentRef)) throw new Error("not a Stripe payment");
      const pi = await stripe.paymentIntents.retrieve(paymentRef, { expand: ["latest_charge.transfer"] });
      const charge = pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge : null;
      const transfer = charge?.transfer && typeof charge.transfer === "object" ? charge.transfer : null;
      const account = typeof transfer?.destination === "string" ? transfer.destination : transfer?.destination?.id;
      const received = typeof transfer?.destination_payment === "string" ? transfer.destination_payment : transfer?.destination_payment?.id;
      if (!isId(ACCOUNT, account) || !isId(ANY_ID, received)) return null;
      // The money as it arrived on the stable's own Stripe balance: that's the date its payout can use it.
      const arrived = await stripe.charges.retrieve(received, { expand: ["balance_transaction"] }, { stripeAccount: account });
      const bt = arrived.balance_transaction && typeof arrived.balance_transaction === "object" ? arrived.balance_transaction : null;
      return bt && Number.isInteger(bt.available_on) && bt.available_on > 0 ? new Date(bt.available_on * 1000).toISOString() : null;
    },

    async charge(request: ChargeRequest) {
      const problem = chargeProblem(request);
      if (problem) return { status: "failed", providerRef: "", ...problem };
      try {
        const pi = await stripe.paymentIntents.create(paymentParams(request), { idempotencyKey: `stayblz-pay-${request.idempotencyKey}` });
        return mapIntent(pi, request.offSession);
      } catch (e) {
        return chargeRefused(e, request.method.type === "bank");
      }
    },

    async retrieve(providerRef) {
      if (!isId(PAYMENT_INTENT, providerRef)) throw new Error("not a Stripe payment");
      const pi = await stripe.paymentIntents.retrieve(providerRef);
      const outcome = mapIntent(pi, false);
      // A payment Stayblz now records as failed can't be finished later in an old browser tab.
      if (outcome.status === "failed") await callOff(pi);
      return outcome;
    },

    async findCharge({ paymentId, customerRef, createdAt }) {
      // Our own id only ever goes into Stripe's search, and only after this check.
      if (!UUID.test(paymentId)) throw new Error("not a Stayblz payment id");
      const found = await intentsForPayment(stripe, paymentId, customerRef, createdAt);
      if (found.length === 0) return null;
      const rank = (pi: Stripe.PaymentIntent) => ["succeeded", "processing", "requires_capture", "requires_action"].indexOf(pi.status) + 1 || 9;
      const best = [...found].sort((a, b) => rank(a) - rank(b))[0];
      // At least 12 hours old: nobody is waiting on a bank check any more, so it's called off first.
      if (best.status === "requires_action") return provider.cancel(best.id);
      const outcome = mapIntent(best, true);
      if (outcome.status === "failed") await callOff(best);
      return outcome;
    },

    async cancel(providerRef) {
      if (!isId(PAYMENT_INTENT, providerRef)) throw new Error("not a Stripe payment");
      try {
        return mapIntent(await stripe.paymentIntents.cancel(providerRef, { cancellation_reason: "abandoned" }), false);
      } catch (e) {
        // Already finished (paid, processing or cancelled): how it stands now.
        if (!refusal(e)) throw e;
        return mapIntent(await stripe.paymentIntents.retrieve(providerRef), false);
      }
    },

    /* ---- Money back ---- */

    async refund({ paymentRef, amountCents, idempotencyKey, merchantRef }) {
      if (!isId(PAYMENT_INTENT, paymentRef)) return { status: "failed", providerRef: null, message: "This payment can't be refunded through Stripe." };
      if (!Number.isInteger(amountCents) || amountCents < 1) return { status: "failed", providerRef: null, message: "The refund amount isn't valid." };
      const params: Stripe.RefundCreateParams = {
        payment_intent: paymentRef,
        amount: amountCents,
        metadata: { refundId: idempotencyKey },
        // A stable's payment: the refund comes back out of the stable's account, and Stayblz keeps its fee.
        ...(merchantRef ? { reverse_transfer: true, refund_application_fee: false } : {}),
      };
      try {
        return mapRefund(await stripe.refunds.create(params, { idempotencyKey: `stayblz-refund-${idempotencyKey}` }));
      } catch (e) {
        const no = refusal(e);
        if (!no) throw e;
        return { status: "failed", providerRef: null, message: refundWords(no.code) };
      }
    },

    async retrieveRefund(providerRef) {
      if (!isId(REFUND, providerRef)) throw new Error("not a Stripe refund");
      return mapRefund(await stripe.refunds.retrieve(providerRef));
    },

    async findRefund({ paymentRef, idempotencyKey }) {
      if (!UUID.test(idempotencyKey)) throw new Error("not a Stayblz refund id");
      // refund() sends nothing for a payment that isn't Stripe's, so there's nothing to find.
      if (!isId(PAYMENT_INTENT, paymentRef)) return null;
      // The payment's refunds, listed exactly (not a search, so a refund made a moment ago is there too).
      let after: string | undefined;
      for (let page = 0; page < 10; page++) {
        const list = await stripe.refunds.list({ payment_intent: paymentRef, limit: 100, ...(after ? { starting_after: after } : {}) });
        const mine = list.data.find((re) => re.metadata?.refundId === idempotencyKey);
        if (mine) return mapRefund(mine);
        after = list.data.at(-1)?.id;
        if (!list.has_more || !after) return null;
      }
      throw new Error("too many refunds to check");
    },

    /* ---- Stables ---- */

    async createMerchant({ stableId, legalName, businessType, email }) {
      if (!UUID.test(stableId)) throw new Error("not a Stayblz stable id");
      const params: Stripe.V2.Core.AccountCreateParams = {
        display_name: legalName.slice(0, 120),
        ...(email ? { contact_email: email } : {}),
        dashboard: "express",
        identity: { country: "us", entity_type: businessType },
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
        // Express needs Stayblz to be responsible for the stable's losses and Stripe fees. Set once; can't change.
        defaults: { currency: "usd", responsibilities: { fees_collector: "application", losses_collector: "application" } },
        metadata: { stableId },
      };
      // A double click (or a retry after a lost answer) gets the same account back, not a second one.
      const account = await stripe.v2.core.accounts.create(params, { idempotencyKey: `stayblz-stable-${stableId}-${short(JSON.stringify(params))}` });
      // Stayblz decides when a stable is paid out (its payout button), so Stripe never pays out by itself.
      await stripe.balanceSettings.update({ payments: { payouts: { schedule: { interval: "manual" } } } }, { stripeAccount: account.id });
      return { ref: account.id, state: merchantState(await stripe.accounts.retrieve(account.id)) };
    },

    async onboardingLink({ merchantRef, returnUrl, refreshUrl }) {
      if (!isId(ACCOUNT, merchantRef)) throw new Error("not a Stripe account");
      const link = await stripe.v2.core.accountLinks.create({
        account: merchantRef,
        use_case: { type: "account_onboarding", account_onboarding: { refresh_url: refreshUrl, return_url: returnUrl } },
      });
      return link.url;
    },

    async merchantStatus(merchantRef) {
      if (!isId(ACCOUNT, merchantRef)) throw new Error("not a Stripe account");
      return merchantState(await stripe.accounts.retrieve(merchantRef));
    },

    async payout({ merchantRef, amountCents, idempotencyKey }) {
      if (!isId(ACCOUNT, merchantRef)) return { ok: false, providerRef: null, message: "This stable hasn't finished setting up payouts with Stripe." };
      if (!Number.isInteger(amountCents) || amountCents < 1) return { ok: false, providerRef: null, message: "The payout amount isn't valid." };
      try {
        const po = await stripe.payouts.create(
          { amount: amountCents, currency: "usd", metadata: { payoutId: idempotencyKey } },
          { stripeAccount: merchantRef, idempotencyKey: `stayblz-payout-${idempotencyKey}` },
        );
        if (po.status === "failed" || po.status === "canceled") return { ok: false, providerRef: po.id, message: payoutWords(po.failure_code) };
        return { ok: true, providerRef: po.id, arrivesOn: Number.isInteger(po.arrival_date) ? day(po.arrival_date) : null };
      } catch (e) {
        const no = refusal(e);
        if (!no) throw e;
        return { ok: false, providerRef: null, message: payoutWords(no.code) };
      }
    },

    /**
     * Stripe takes a disputed destination charge (and its fee) from Stayblz's balance; Stayblz's books take the disputed
     * payment from the stable (the fee is Stayblz's). This makes the stable's Stripe account match, ONE movement per
     * call (Stayblz records each one, so a movement that went through is never sent again, whatever happens to the rest):
     *   recover: a reversal of the payment's transfer, as far as it goes; when nothing is left to reverse, a debit of
     *            the stable's account for the rest, which Stripe refuses when the stable's balance is too low (then
     *            nothing has moved).
     *   return:  a transfer from Stayblz's balance to the stable's account.
     * The idempotency keys come from our move's id, and a movement this move already made is found again first (by the
     * move's id in Stripe), so a re-send after a lost answer never moves money twice, even after Stripe forgot the key.
     */
    async moveDisputeFunds(move) {
      if (!UUID.test(move.idempotencyKey) || !isId(ACCOUNT, move.merchantRef) || !Number.isInteger(move.amountCents) || move.amountCents < 1)
        throw new Error("not a valid dispute move");
      return move.direction === "return" ? returnDisputeFunds(stripe, move) : recoverDisputeFunds(stripe, move);
    },

    /* ---- Webhooks ---- */

    parseWebhook(rawBody, headers) {
      const header = headers["stripe-signature"];
      if (typeof header !== "string" || header.length < 10 || header.length > 4000) throw new WebhookRejected("signature");
      let event: Stripe.Event | null = null;
      // Stayblz's own account and the stables' accounts can have separate webhook secrets: either one proves it.
      for (const secret of settings.webhookSecrets) {
        try {
          event = Stripe.webhooks.constructEvent(rawBody, header, secret);
          break;
        } catch (e) {
          if (asStripeError(e)?.type === "StripeSignatureVerificationError") continue;
          throw new WebhookRejected("body");
        }
      }
      if (!event) throw new WebhookRejected("signature");
      if (typeof event.id !== "string" || typeof event.type !== "string" || !event.data || typeof event.data.object !== "object" || event.data.object === null)
        throw new WebhookRejected("shape");
      return toProviderEvent(event);
    },
  };
  return provider;
}

/** The stable's statement name after "STAYBLZ* " on a card statement: plain letters, numbers and spaces only. */
function descriptorSuffix(name: string): string | null {
  const clean = String(name ?? "")
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9 .,&-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 22)
    .trim();
  return clean.length >= 2 && /[A-Za-z]/.test(clean) ? clean : null;
}

/* ---------- Charges ---------- */

const NOT_STARTED = "The payment couldn't be started, and nothing was charged.";
const CARD_UNUSABLE = "This card can't be used. Add it again or try another card.";
const BANK_UNUSABLE = "This bank account can't be used. Connect it again or use a card.";
const STABLE_NOT_READY = "This stable can't take card payments yet. The stable's owner needs to finish setting up payments.";

/** Why a charge can't go to Stripe at all (then nothing is sent), or null when it can. */
function chargeProblem(request: ChargeRequest): Failure | null {
  const bank = request.method.type === "bank";
  if (bank && request.channel !== "bank") return { failureCode: "invalid_method", failureMessage: "Use this bank account only for a bank payment." };
  if (!bank && request.method.type !== "card") return { failureCode: "invalid_method", failureMessage: "This payment method can't be used." };
  if (!bank && request.channel === "bank") return { failureCode: "invalid_method", failureMessage: "A card can't be used for a bank payment." };
  if (request.channel === "reader") return { failureCode: "invalid_method", failureMessage: "Card readers aren't available yet." };
  const unusable: Failure = { failureCode: "invalid_method", failureMessage: bank ? BANK_UNUSABLE : CARD_UNUSABLE };
  if (!isId(PAYMENT_METHOD, request.method.ref)) return unusable;
  if (request.customerRef !== null && !isId(CUSTOMER, request.customerRef)) return unusable;
  if (!Number.isInteger(request.amountCents) || request.amountCents < 1) return { failureCode: "processing_error", failureMessage: NOT_STARTED };
  const merchant = request.merchant;
  if (!merchant) return null;
  if (!isId(ACCOUNT, merchant.ref)) return { failureCode: "merchant_not_ready", failureMessage: STABLE_NOT_READY };
  const fee = merchant.feeCents;
  if (!Number.isInteger(fee) || fee < 0 || fee >= request.amountCents) return { failureCode: "processing_error", failureMessage: NOT_STARTED };
  return null;
}

/** Stripe's request for a charge. The same ChargeRequest always gives the same parameters (no clock, no randomness),
 *  so a re-send under the same idempotency key is the same request. Call only after chargeProblem() said null. */
function paymentParams(request: ChargeRequest): Stripe.PaymentIntentCreateParams {
  const merchant = request.merchant;
  const suffix = merchant ? descriptorSuffix(merchant.statementName) : null;
  const bank = request.method.type === "bank";
  return {
    amount: request.amountCents,
    currency: "usd",
    payment_method: request.method.ref,
    confirm: true,
    // A saved US bank account is charged off session. ACH stays "processing" until the bank settles;
    // payment_intent.processing, payment_intent.succeeded and payment_intent.payment_failed finish it.
    allowed_payment_method_types: [bank ? "us_bank_account" : "card"],
    description: request.description.slice(0, 200),
    metadata: request.metadata,
    ...(request.customerRef ? { customer: request.customerRef } : {}),
    ...(request.receiptEmail ? { receipt_email: request.receiptEmail } : {}),
    ...(bank
      ? { off_session: true }
      : {
          // Nobody at the screen: Stripe declines instead of asking for a bank check. At the screen: the browser's
          // Stripe.js finishes any bank check (HOSTED_ACTIONS.stripe on the website).
          ...(request.offSession ? { off_session: true } : { use_stripe_sdk: true }),
          ...(request.channel === "keyed" ? { payment_method_options: { card: { moto: true } } } : {}),
        }),
    ...(merchant
      ? {
          transfer_data: { destination: merchant.ref as string },
          ...(merchant.feeCents > 0 ? { application_fee_amount: merchant.feeCents } : {}),
          // Cards only: Stripe adds it after Stayblz's own name on a card statement.
          ...(suffix && !bank ? { statement_descriptor_suffix: suffix } : {}),
        }
      : {}),
  };
}

/** A charge Stripe answered with an error: a decline or a refused request → failed (nothing charged); else throws. */
function chargeRefused(e: unknown, bank: boolean): ChargeOutcome {
  const no = refusal(e);
  if (!no) throw e;
  const id = no.payment_intent?.id;
  const providerRef = isId(PAYMENT_INTENT, id) ? id : "";
  if (no.type !== "StripeCardError") return { status: "failed", providerRef, ...refusedWords(no, bank) };
  return { status: "failed", providerRef, ...(bank ? bankDeclined(no.decline_code, no.code) : declined(no.decline_code, no.code)) };
}

/* ---------- A bank account's balance ---------- */

/** A balance looked up this recently is used again (two bills paid one after the other); Stripe charges per lookup. */
const BALANCE_FRESH_SECONDS = 10 * 60;
/** Banks limit how often a balance can be looked up: until the next lookup is allowed, one from today still counts. */
const BALANCE_USABLE_SECONDS = 24 * 60 * 60;
const BALANCE_POLL_MS = 1_500;
const BALANCE_POLLS = 10;

/** How much can be spent from a linked bank account now, in cents; null when the bank doesn't say. The caller compares it
 *  and lets go of it. Throws when Stripe can't be reached. */
async function bankBalance(stripe: StripeClient, id: string, wait: (ms: number) => Promise<void>): Promise<number | null> {
  try {
    let account = await stripe.financialConnections.accounts.retrieve(id);
    if (account.status !== "active" || !account.permissions?.includes("balances")) return null;
    const now = Date.now() / 1000;
    const last = account.balance_refresh;
    const fresh = last?.status === "succeeded" && now - last.last_attempted_at < BALANCE_FRESH_SECONDS;
    if (!fresh && last?.status !== "pending") {
      if (last?.next_refresh_available_at && last.next_refresh_available_at > now)
        return account.balance && now - account.balance.as_of < BALANCE_USABLE_SECONDS ? spendable(account.balance) : null;
      account = await stripe.financialConnections.accounts.refresh(id, { features: ["balance"] });
    }
    for (let i = 0; i < BALANCE_POLLS && account.balance_refresh?.status === "pending"; i++) {
      await wait(BALANCE_POLL_MS);
      account = await stripe.financialConnections.accounts.retrieve(id);
    }
    return account.balance_refresh?.status === "succeeded" && account.balance ? spendable(account.balance) : null;
  } catch (e) {
    const no = refusal(e);
    if (!no || no.type === "StripeAuthenticationError") throw e;
    // The link to the bank ended, or balance checks aren't switched on at Stripe.
    console.error(`[billing] Stripe refused a balance check: ${short40(no.type)} ${short40(no.code)}`.trim());
    return null;
  }
}

/** US dollars that can be spent: "available" (without money still on hold) when the bank gives it, else "current". */
function spendable(balance: Stripe.FinancialConnections.Account.Balance): number | null {
  if (balance.type !== "cash") return null;
  const usd = balance.cash?.available?.usd ?? balance.current?.usd;
  return Number.isInteger(usd) ? (usd as number) : null;
}

/** The PaymentIntents Stayblz made for one payment (by our id in their metadata). `paymentId` is checked by the caller. */
async function intentsForPayment(stripe: StripeClient, paymentId: string, customerRef: string | null, createdAt: string): Promise<Stripe.PaymentIntent[]> {
  const ours = (pi: Stripe.PaymentIntent) => pi.metadata?.paymentId === paymentId;
  if (!customerRef || !isId(CUSTOMER, customerRef)) {
    // A pay link or a card by phone has no customer: Stripe's search, at least 12 hours after, is up to date.
    const result = await stripe.paymentIntents.search({ query: `metadata['paymentId']:'${paymentId}'`, limit: 10 });
    return result.data.filter(ours);
  }
  // A saved card: the customer's payments since an hour before ours, listed exactly.
  const since = Math.floor(new Date(createdAt).getTime() / 1000) - 3600;
  if (!Number.isFinite(since)) throw new Error("no payment time");
  const found: Stripe.PaymentIntent[] = [];
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    const list = await stripe.paymentIntents.list({ customer: customerRef, created: { gte: since }, limit: 100, ...(after ? { starting_after: after } : {}) });
    found.push(...list.data.filter(ours));
    after = list.data.at(-1)?.id;
    if (!list.has_more || !after) return found;
  }
  throw new Error("too many payments to check");
}

/* ---------- Dispute money ---------- */

type DisputeMove = Parameters<NonNullable<PaymentProvider["moveDisputeFunds"]>>[0];
type MoveAnswer = Awaited<ReturnType<NonNullable<PaymentProvider["moveDisputeFunds"]>>>;

/** A won dispute: the money goes back from Stayblz's balance to the stable's account, in one transfer. */
async function returnDisputeFunds(stripe: StripeClient, move: DisputeMove): Promise<MoveAnswer> {
  const group = `stayblz-move-${move.idempotencyKey}`;
  // Made already (an answer that got lost): found by its group, listed exactly.
  const made = await stripe.transfers.list({ destination: move.merchantRef, transfer_group: group, limit: 10 });
  const mine = made.data.find((t) => t.metadata?.stayblzMove === move.idempotencyKey);
  if (mine) return { ok: true, providerRef: mine.id, amountCents: mine.amount };
  try {
    const tr = await stripe.transfers.create(
      {
        amount: move.amountCents,
        currency: "usd",
        destination: move.merchantRef,
        description: "Stayblz: disputed payment returned",
        metadata: { stayblzMove: move.idempotencyKey },
        transfer_group: group,
      },
      { idempotencyKey: group },
    );
    return { ok: true, providerRef: tr.id, amountCents: move.amountCents };
  } catch (e) {
    const no = refusal(e);
    if (!no) throw e;
    return { ok: false, message: moveWords(no.code, "stayblz") };
  }
}

/** The disputed money (and fee) back from the stable's account, one movement per call: the payment's transfer reversed
 *  as far as it goes, else a debit of the stable's account (the part that can be refused for a low balance). */
async function recoverDisputeFunds(stripe: StripeClient, move: DisputeMove): Promise<MoveAnswer> {
  const metadata = { stayblzMove: move.idempotencyKey };
  const description = "Stayblz: disputed payment";
  // Made already (an answer that got lost): never made twice.
  const transfer = await paymentTransfer(stripe, move.paymentRef, move.idempotencyKey);
  if (transfer.reversal) return { ok: true, providerRef: transfer.reversal.id, amountCents: transfer.reversal.amount };
  const debit = await findDebit(stripe, move.idempotencyKey);
  if (debit) return debitAnswer(debit, debit.amount);
  try {
    if (transfer.id && transfer.room > 0) {
      const amount = Math.min(move.amountCents, transfer.room);
      const reversal = await stripe.transfers.createReversal(
        transfer.id,
        { amount, description, metadata },
        { idempotencyKey: `stayblz-move-${move.idempotencyKey}-reversal` },
      );
      return { ok: true, providerRef: reversal.id, amountCents: amount };
    }
    const made = await stripe.charges.create(
      { amount: move.amountCents, currency: "usd", source: move.merchantRef, description, metadata },
      { idempotencyKey: `stayblz-move-${move.idempotencyKey}-debit` },
    );
    return debitAnswer(made, move.amountCents);
  } catch (e) {
    const no = refusal(e);
    if (!no) throw e;
    return { ok: false, message: moveWords(no.code, "stable") };
  }
}

/** A debit of the stable's account: a failed one moved nothing. */
function debitAnswer(debit: Stripe.Charge, amountCents: number): MoveAnswer {
  if (debit.status === "failed") return { ok: false, message: moveWords(debit.failure_code, "stable") };
  return { ok: true, providerRef: debit.id, amountCents };
}

/** A debit this move already made (by the move's id in its metadata; the caller checked the id). Stripe's search can
 *  lag behind by a minute; a debit that recent is still covered by its idempotency key, which Stripe keeps a day. */
async function findDebit(stripe: StripeClient, moveId: string): Promise<Stripe.Charge | null> {
  const found = await stripe.charges.search({ query: `metadata['stayblzMove']:'${moveId}'`, limit: 10 });
  return found.data.find((c) => c.metadata?.stayblzMove === moveId) ?? null;
}

/** The payment's transfer to the stable: a reversal this move already made on it, or how much can still be reversed. */
async function paymentTransfer(stripe: StripeClient, paymentRef: string, moveId: string) {
  const none = { id: null, reversal: null, room: 0 };
  if (!isId(PAYMENT_INTENT, paymentRef)) return none;
  const pi = await stripe.paymentIntents.retrieve(paymentRef, { expand: ["latest_charge"] });
  const charge = pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  const transfer = charge?.transfer;
  const id = typeof transfer === "string" ? transfer : (transfer?.id ?? null);
  if (!isId(TRANSFER, id)) return none;
  const reversal = await findReversal(stripe, id, moveId);
  if (reversal) return { id, reversal, room: 0 };
  const t = await stripe.transfers.retrieve(id);
  return { id, reversal: null, room: Math.max(0, t.amount - t.amount_reversed) };
}

/** A reversal a dispute move already made on this transfer (found by the move's id in its metadata). */
async function findReversal(stripe: StripeClient, transferId: string, moveId: string): Promise<Stripe.TransferReversal | null> {
  let after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const list = await stripe.transfers.listReversals(transferId, { limit: 100, ...(after ? { starting_after: after } : {}) });
    const mine = list.data.find((r) => r.metadata?.stayblzMove === moveId);
    if (mine) return mine;
    after = list.data.at(-1)?.id;
    if (!list.has_more || !after) return null;
  }
  throw new Error("too many reversals to check");
}

/** A checked Stripe event → Stayblz's shape. Events Stayblz doesn't act on (or can't read) are "ignored". */
function toProviderEvent(event: Stripe.Event): ProviderEvent {
  const base = { id: event.id, test: !event.livemode };
  const ignored = (): ProviderEvent => ({ ...base, kind: "ignored", type: event.type });
  const object = event.data.object as unknown as Record<string, unknown>;
  switch (event.type) {
    case "payment_intent.succeeded":
    case "payment_intent.processing":
    case "payment_intent.payment_failed":
    case "payment_intent.canceled": {
      const pi = object as unknown as Stripe.PaymentIntent;
      if (!isId(PAYMENT_INTENT, pi.id)) return ignored();
      const outcome = mapIntent(pi, false);
      // A bank check is finished by the payer's browser; the API's own answer already recorded it.
      if (outcome.status === "requires_action") return ignored();
      const paymentId = typeof pi.metadata?.paymentId === "string" ? pi.metadata.paymentId : null;
      return { ...base, kind: "payment", paymentId, providerRef: pi.id, outcome };
    }
    case "refund.updated":
    case "refund.failed":
    case "charge.refund.updated": {
      const re = object as unknown as Stripe.Refund;
      if (!isId(REFUND, re.id)) return ignored();
      // Only final states: a pending refund is still on its way.
      if (re.status === "succeeded") return { ...base, kind: "refund", providerRef: re.id, ok: true, message: null };
      if (re.status === "failed" || re.status === "canceled") return { ...base, kind: "refund", providerRef: re.id, ok: false, message: refundWords(re.failure_reason) };
      return ignored();
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
    case "charge.dispute.funds_withdrawn":
    case "charge.dispute.funds_reinstated":
      return disputeEvent(base, event.type, object as unknown as Stripe.Dispute) ?? ignored();
    case "account.updated": {
      const account = object as unknown as Stripe.Account;
      if (!isId(ACCOUNT, account.id)) return ignored();
      return { ...base, kind: "merchant", accountRef: account.id, state: merchantState(account) };
    }
    case "payout.paid":
    case "payout.failed":
    case "payout.canceled": {
      const po = object as unknown as Stripe.Payout;
      if (!isId(PAYOUT, po.id)) return ignored();
      const paid = event.type === "payout.paid";
      return { ...base, kind: "payout", providerRef: po.id, status: paid ? "paid" : "failed", message: paid ? null : payoutWords(po.failure_code) };
    }
    default:
      return ignored();
  }
}

/** A dispute (chargeback) event, or null when it isn't one Stayblz can match to a payment. */
function disputeEvent(base: { id: string; test: boolean }, type: string, dp: Stripe.Dispute): ProviderEvent | null {
  const paymentRef = typeof dp.payment_intent === "string" ? dp.payment_intent : (dp.payment_intent?.id ?? null);
  const status = Object.hasOwn(DISPUTE_STATUS, dp.status) ? DISPUTE_STATUS[dp.status] : null;
  if (!isId(ANY_ID, dp.id) || !isId(PAYMENT_INTENT, paymentRef) || !status || !Number.isInteger(dp.amount)) return null;
  const moves = Array.isArray(dp.balance_transactions) ? dp.balance_transactions : [];
  const fee = (bt: Stripe.BalanceTransaction) => (Number.isInteger(bt.fee) ? bt.fee : 0);
  const dueBy = dp.evidence_details?.due_by;
  return {
    ...base,
    kind: "dispute",
    paymentRef,
    disputeRef: dp.id,
    status,
    reason: String(dp.reason ?? "general").slice(0, 60),
    amountCents: dp.amount,
    // Stripe's dispute fee, taken with the disputed money (a returned fee shows as a negative fee).
    feeCents: moves.reduce((sum, bt) => sum + Math.max(0, fee(bt)), 0),
    respondBy: typeof dueBy === "number" && Number.isInteger(dueBy) ? new Date(dueBy * 1000).toISOString() : null,
    fundsWithdrawn: type === "charge.dispute.funds_withdrawn" || moves.some((bt) => bt.amount < 0),
    fundsReturned: type === "charge.dispute.funds_reinstated" || moves.some((bt) => bt.amount > 0),
    feeReturned: moves.some((bt) => fee(bt) < 0),
  };
}
