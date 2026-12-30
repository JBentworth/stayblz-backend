import { testProvider } from "./testProcessor";
import { stripeProvider } from "./stripeProvider";

/**
 * THE ONE PLACE STAYBLZ TALKS TO A PAYMENT PROCESSOR.
 *
 * Routes, SQL and the schedule never call a processor directly: they call this interface. Connecting a real processor
 * (e.g. Stripe Connect) = writing ONE object that implements `PaymentProvider`, adding it to `PROCESSORS` below and
 * setting BILLING_PROVIDER. Everything around it (start → processor → finish, idempotency, one payment in flight,
 * crash recovery, the bank check, webhooks, disputes, refunds, payouts, the test/live interlock) is already built and
 * tested with the Stayblz test processor (testProcessor.ts), which implements every method below.
 * Step-by-step guide: docs/billing-processor-handoff.md.
 *
 * The contract every implementation keeps (the engine relies on each point):
 *  1. IDEMPOTENT: charge / refund / payout / moveDisputeFunds get our row id as `idempotencyKey`. Called again with the
 *     same key they must return the SAME object (never a second charge). Pass it as the processor's idempotency key.
 *     A processor that forgets keys after a while (Stripe: 24 hours at the earliest) must also implement `findCharge`.
 *  2. DECLINES ARE ANSWERS, NOT ERRORS: a declined card is `{ status: "failed", failureCode, failureMessage }`.
 *     `failureMessage` is shown to the payer: plain words, never the processor's raw text or codes.
 *  3. THROW = "WE DON'T KNOW": a network error or timeout must throw. The payment then stays "pending" and the
 *     sweep asks again (same key) a couple of minutes later. Never guess "failed" when you don't know.
 *  4. CARD NUMBERS NEVER REACH STAYBLZ: the browser's hosted fields turn them into a token (e.g. a PaymentMethod id).
 *     Only tokens and the processor's own ids pass through here. Never log tokens, secrets or raw webhook bodies.
 *  5. `live` = real money. It must come from the key itself (e.g. sk_live_ vs sk_test_), never from a separate
 *     setting that could disagree. The database refuses payments whose mode doesn't match billing's mode.
 */

export type MethodType = "card" | "bank";

/** What may be stored and shown about a card or bank account. Never the full number. */
export interface MethodDetails {
  type: MethodType;
  brand: string; // "visa", "mastercard"… ("" for banks)
  last4: string; // exactly 4 digits
  bankName: string; // "" for cards
  expMonth: number | null; // cards only
  expYear: number | null; // cards only, 4 digits
  /** Stripe card.funding: credit, debit, prepaid, or unknown. Missing means unknown, and unknown is not surcharged. */
  funding?: string | null;
  /** Two-letter billing state when the processor has one. */
  billingState?: string | null;
}

export type ChargeOutcome =
  | { status: "succeeded"; providerRef: string }
  /** Accepted, finishing later (bank transfers). The webhook (or the settle sweep via `retrieve`) finishes it. */
  | { status: "processing"; providerRef: string }
  /** The payer's bank wants a check (3-D Secure, bank verification). The browser finishes it with `clientSecret`. */
  | { status: "requires_action"; providerRef: string; clientSecret: string }
  | { status: "failed"; providerRef: string; failureCode: string; failureMessage: string };

export interface ChargeRequest {
  /** Our payment id. Use it as the processor's idempotency key AND put it in the processor's metadata. */
  idempotencyKey: string;
  amountCents: number;
  currency: "usd";
  /** card = online card, bank = ACH, keyed = card typed in by a stable over the phone (MOTO), reader = in person. */
  channel: "card" | "bank" | "keyed" | "reader";
  /** A saved method's processor id, or a one-off token from the browser. */
  method: { ref: string; type: MethodType; expMonth?: number | null; expYear?: number | null };
  /** The payer's processor customer (saved methods only; null for pay links and keyed cards). */
  customerRef: string | null;
  /** true = nobody is at the screen (renewals, autopay, the sweep): a bank check can't be done, so fail with
   *  failureCode "authentication_required" instead of returning requires_action. */
  offSession: boolean;
  /** A stable's invoice: send the money to the stable's processor account and keep Stayblz's fee.
   *  null = Stayblz's own sale (plans, featured listings), the money stays with Stayblz. */
  merchant: { ref: string | null; feeCents: number; statementName: string } | null;
  /** Short text for the processor's dashboard / statement, e.g. "Stayblz invoice BR-0001". */
  description: string;
  /** Put these in the processor's metadata so webhooks can find our rows: paymentId, invoiceId, stableId. */
  metadata: Record<string, string>;
  /** Save this method on the customer for next time. */
  saveForLater?: boolean;
}

export type RefundOutcome =
  | { status: "succeeded"; providerRef: string }
  /** Accepted, finishing later (bank refunds): the webhook or the refund sweep (`retrieveRefund`) finishes it. */
  | { status: "pending"; providerRef: string }
  | { status: "failed"; providerRef: string | null; message: string };

export type PayoutOutcome =
  | { ok: true; providerRef: string; arrivesOn: string | null } // arrivesOn = YYYY-MM-DD if known
  | { ok: false; providerRef: string | null; message: string };

/** A connected account's processor balance. Dates are YYYY-MM-DD from the processor, never a guessed delay. */
export interface ProcessorBalance {
  availableCents: number;
  pendingCents: number;
  /** Earliest pending available_on from the processor, or null when it did not provide one. */
  availableOn: string | null;
  pending: { amountCents: number; availableOn: string | null; netCents: number }[];
  /** True when this account has never had a paid payout. Null when that could not be read. */
  firstPayoutWaiting: boolean | null;
}

/** A stable's account at the processor. requirements = plain words for the owner ("Add a bank account"). */
export interface MerchantState {
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  requirements: string[];
  /** The payout bank as it may be shown (never the full number). */
  payout: { bankName: string; last4: string } | null;
}

/** A webhook event, already checked (signature) and turned into Stayblz's shape. `test` = the processor's test mode. */
export type ProviderEvent =
  | { id: string; test: boolean; kind: "payment"; paymentId: string | null; providerRef: string; outcome: ChargeOutcome }
  | { id: string; test: boolean; kind: "refund"; providerRef: string; ok: boolean; message: string | null }
  | {
      id: string;
      test: boolean;
      kind: "dispute";
      paymentRef: string;
      disputeRef: string;
      status: "needs_response" | "under_review" | "won" | "lost" | "closed";
      reason: string;
      amountCents: number;
      feeCents: number;
      respondBy: string | null;
      /** The processor has taken the money back from us / has given it back. */
      fundsWithdrawn: boolean;
      fundsReturned: boolean;
      feeReturned: boolean;
    }
  | { id: string; test: boolean; kind: "merchant"; accountRef: string; state: MerchantState }
  | { id: string; test: boolean; kind: "payout"; providerRef: string; status: "paid" | "failed"; message: string | null }
  /** Anything Stayblz doesn't act on. Still recorded once, answered 200. */
  | { id: string; test: boolean; kind: "ignored"; type: string };

/** Thrown by parseWebhook when the signature, timestamp or body is wrong. Answered 400, nothing recorded. */
export { WebhookRejected } from "./errors";

/** What a browser may know about the processor. NEVER a secret key. */
export interface ProcessorPublicConfig {
  provider: string;
  live: boolean;
  label: string;
  /** The processor's publishable key for its hosted card fields (null for the test processor). */
  publishableKey: string | null;
  payoutBankInStayblz: boolean;
}

export interface PaymentProvider {
  /** Stored on every row (payments, methods, refunds, payouts, stables). Lowercase, e.g. "test", "stripe". */
  readonly name: string;
  /** Real money. From the key itself (sk_live_…), see contract point 5. */
  readonly live: boolean;
  /** Shown to admins and in setup screens, e.g. "Stripe". */
  readonly label: string;
  /** true: the stable types its payout bank into Stayblz (test processor).
   *  false: the processor's own onboarding collects identity + bank (Stripe Connect). */
  readonly payoutBankInStayblz: boolean;

  publicConfig(): ProcessorPublicConfig;

  /* ---- People who pay ---- */
  /** A processor customer for a Stayblz account (called once per account and mode; the id is stored). */
  createCustomer(input: { accountId: string; email: string; name: string }): Promise<string>;
  /** Saving a card/bank, step 1: what the browser's hosted fields need (e.g. a SetupIntent's client secret). */
  startSetup(input: { customerRef: string; type: MethodType }): Promise<{ clientSecret: string | null }>;
  /** Saving, step 2: the browser's token → attached to the customer; the details come FROM THE PROCESSOR (never
   *  trust brand/last4/expiry sent by the browser). `hint` is only for the test processor (it has no card data). */
  saveMethod(input: {
    customerRef: string;
    token: string;
    type: MethodType;
    hint?: { expMonth: number | null; expYear: number | null };
  }): Promise<{ ok: true; ref: string; details: MethodDetails } | { ok: false; code: string; message: string }>;
  /** A one-off token (pay link without an account, a card typed in by a stable) → what may be shown. Null = unusable. */
  describe(input: { token: string; type: MethodType }): Promise<MethodDetails | null>;
  /** A saved method, including one already attached to a customer. Used to read card funding before a charge. */
  inspectMethod?(ref: string): Promise<MethodDetails | null>;
  /** Removing a saved method. Best effort: Stayblz marks it removed even if this throws. */
  removeMethod(input: { customerRef: string | null; ref: string }): Promise<void>;

  /* ---- Money in ---- */
  charge(request: ChargeRequest): Promise<ChargeOutcome>;
  /** Guest ACH on a pay link: create an unconfirmed PaymentIntent. The browser collects the bank, then retrieve() finishes it. */
  startGuestBank?(request: Omit<ChargeRequest, "method">): Promise<ChargeOutcome>;
  /** The current state of a payment (after a bank check, a "processing" bank transfer, or a lost answer).
   *  `hint` is only read by the test processor (its pretend bank check); real processors ignore it. */
  retrieve(providerRef: string, hint?: { testAction?: "approve" | "fail" }): Promise<ChargeOutcome>;
  /** REQUIRED for a processor that forgets idempotency keys (Stripe: after 24 hours at the earliest); leave it out
   *  only if a key is never forgotten (the test processor). The charge a payment made, found by our payment id
   *  (`charge` put it in the processor's metadata); null = the processor never received that payment. A payment that
   *  never got an answer is sent again with the same key for RESEND_WINDOW_MS (schedule.ts, 12 hours); after that the
   *  sweep asks this instead, so a forgotten key can't turn a re-send into a second charge. Throw when you don't know. */
  findCharge?(input: { paymentId: string; customerRef: string | null; createdAt: string }): Promise<ChargeOutcome | null>;
  /** Give up on a payment still waiting for the payer's bank check (after 30 minutes). Returns the final state. */
  cancel(providerRef: string): Promise<ChargeOutcome>;

  /* ---- Money back ---- */
  /** Refund (part of) a payment. A stable's payment (merchantRef set): take it back from the stable's account
   *  (Stripe: reverse_transfer = true). The card processing fee stays with Stayblz (refund_application_fee = false);
   *  returnPlatformFee sends the Stayblz fee back in proportion. */
  returnPlatformFee?(input: { paymentRef: string; amountCents: number; idempotencyKey: string }): Promise<void>;
  refund(input: { paymentRef: string; amountCents: number; idempotencyKey: string; merchantRef: string | null }): Promise<RefundOutcome>;
  retrieveRefund(providerRef: string): Promise<RefundOutcome>;
  /** REQUIRED for a processor that forgets idempotency keys (like `findCharge`). The refund `refund` made under this
   *  idempotencyKey (our refund id), found at the processor; null = it never received that refund. The refund sweep
   *  asks this before sending a never-answered refund again, so a forgotten key can't refund twice. Throw when you
   *  don't know. */
  findRefund?(input: { paymentRef: string; idempotencyKey: string }): Promise<RefundOutcome | null>;

  /* ---- Stables (the people who get paid) ---- */
  /** A processor account for a stable (e.g. a Stripe Connect Express account). Called once per stable and mode. */
  createMerchant(input: { stableId: string; legalName: string; businessType: "individual" | "company"; email: string; statementName: string }): Promise<{
    ref: string;
    state: MerchantState;
  }>;
  /** Where the owner finishes the processor's onboarding (identity, bank). null = nothing to do (test processor). */
  onboardingLink(input: { merchantRef: string; returnUrl: string; refreshUrl: string }): Promise<string | null>;
  merchantStatus(merchantRef: string): Promise<MerchantState>;
  /** Live available vs pending funds on the stable's processor account. Throw when the processor cannot be reached.
   *  `fresh` is the payout check: longer timeout, never served from a read cache. */
  readBalance?(input: { merchantRef: string; fresh?: boolean }): Promise<ProcessorBalance>;
  /** Pay a stable's available balance to its bank. destinationRef = the bank typed into Stayblz (test processor);
   *  merchantRef = the stable's processor account (real processors pay out from it). */
  payout(input: { merchantRef: string | null; destinationRef: string | null; amountCents: number; idempotencyKey: string }): Promise<PayoutOutcome>;
  /** REQUIRED for a processor that takes a dispute on a stable's payment from Stayblz's own balance (Stripe
   *  destination charges); leave it out if the processor takes it from the stable's account itself (the test
   *  processor: a stable's money is only in Stayblz's books). Stayblz's books take the disputed money and the dispute
   *  fee from the stable's balance (and give back what a won dispute returns); this makes the stable's processor
   *  account match. "recover" = move amountCents from the stable's account (merchantRef) to Stayblz's; "return" = move
   *  it back. paymentRef = the disputed payment. At most ONE movement of money per call, so an answer is always the
   *  whole truth:
   *    { ok: true, providerRef, amountCents? } = moved amountCents (1..the amount asked; left out = all of it). Less
   *      than asked is fine: Stayblz records it and asks for the rest as a new move.
   *    { ok: false, message } = nothing moved (e.g. the paying side doesn't have the money), in plain words. Tried again
   *      an hour later as a new move with a new key.
   *  Throw when you don't know: sent again with the SAME key a few minutes later, for as long as it takes. Idempotent on
   *  `idempotencyKey` (our row id), and a processor that forgets keys must also find a movement the key already made
   *  before sending again (Stripe: by the key in its metadata). */
  moveDisputeFunds?(input: {
    direction: "recover" | "return";
    merchantRef: string;
    paymentRef: string;
    amountCents: number;
    idempotencyKey: string;
  }): Promise<{ ok: true; providerRef: string; amountCents?: number } | { ok: false; message: string }>;

  /* ---- Webhooks: POST /api/billing/webhook/<name> ---- */
  /** Check the signature (and its timestamp) against the RAW body, then return the event in Stayblz's shape.
   *  Throw WebhookRejected for anything that isn't a genuine, recent event from the processor. */
  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent;
}

/**
 * Processors Stayblz can use. BILLING_PROVIDER picks one (default "test").
 * A factory may throw when its settings are missing: Stayblz then refuses card/bank payments (it never quietly
 * falls back to test money while billing is live; see `paymentProvider`).
 */
const PROCESSORS: Record<string, () => PaymentProvider> = {
  test: () => testProvider,
  // Reads STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET (+ STRIPE_CONNECT_WEBHOOK_SECRET).
  stripe: () => stripeProvider(),
};

let override: PaymentProvider | null = null;
let cached: { name: string; provider: PaymentProvider } | null = null;
let warned = false;

/** The processor in use. Unknown or broken BILLING_PROVIDER → the test processor, and the database's interlock
 *  then refuses every card/bank payment while billing is in live mode (test money can't pay live bills). */
export function paymentProvider(): PaymentProvider {
  if (override) return override;
  const name = (process.env.BILLING_PROVIDER ?? "test").trim().toLowerCase() || "test";
  if (cached?.name === name) return cached.provider;
  const factory = Object.hasOwn(PROCESSORS, name) ? PROCESSORS[name] : null;
  let provider = testProvider;
  if (factory) {
    try {
      provider = factory();
    } catch (error) {
      if (!warned) console.error(`[billing] processor "${name}" isn't set up: ${String((error as Error)?.message ?? error).slice(0, 120)}`);
      warned = true;
    }
  } else if (!warned) {
    console.error(`[billing] unknown BILLING_PROVIDER "${name.slice(0, 30)}"; using the test processor`);
    warned = true;
  }
  cached = { name, provider };
  return provider;
}

/** The processor that made a row (payment, refund, payout). Null = a processor that isn't connected any more:
 *  that row can't be asked about or refunded from here. Test-processor rows stay answerable in test mode only. */
export function providerFor(name: string | null | undefined, liveMode: boolean): PaymentProvider | null {
  const active = paymentProvider();
  if (name === active.name) return active;
  if (name === "test" && !liveMode) return testProvider;
  return null;
}

/** Swappable in tests (e.g. a processor that throws, to check crash recovery). */
export function setPaymentProviderForTests(provider: PaymentProvider | null) {
  override = provider;
}
/** Is a real-money processor connected? The admin "Go live" switch needs it. */
export const liveProviderConfigured = () => paymentProvider().live;
