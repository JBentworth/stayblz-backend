import { testProvider } from "./testProcessor";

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
 *  1. IDEMPOTENT: charge / refund / payout get our row id as `idempotencyKey`. Called again with the same key they
 *     must return the SAME object (never a second charge). Pass it as the processor's idempotency key.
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
}

export type RefundOutcome =
  | { status: "succeeded"; providerRef: string }
  /** Accepted, finishing later (bank refunds): the webhook or the refund sweep (`retrieveRefund`) finishes it. */
  | { status: "pending"; providerRef: string }
  | { status: "failed"; providerRef: string | null; message: string };

export type PayoutOutcome =
  | { ok: true; providerRef: string; arrivesOn: string | null } // arrivesOn = YYYY-MM-DD if known
  | { ok: false; providerRef: string | null; message: string };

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
  /** Removing a saved method. Best effort: Stayblz marks it removed even if this throws. */
  removeMethod(input: { customerRef: string | null; ref: string }): Promise<void>;

  /* ---- Money in ---- */
  charge(request: ChargeRequest): Promise<ChargeOutcome>;
  /** The current state of a payment (after a bank check, a "processing" bank transfer, or a lost answer).
   *  `hint` is only read by the test processor (its pretend bank check); real processors ignore it. */
  retrieve(providerRef: string, hint?: { testAction?: "approve" | "fail" }): Promise<ChargeOutcome>;
  /** Give up on a payment still waiting for the payer's bank check (after 30 minutes). Returns the final state. */
  cancel(providerRef: string): Promise<ChargeOutcome>;

  /* ---- Money back ---- */
  /** Refund (part of) a payment. A stable's payment (merchantRef set): take it back from the stable's account
   *  (Stripe: reverse_transfer = true) and keep Stayblz's fee (refund_application_fee = false). */
  refund(input: { paymentRef: string; amountCents: number; idempotencyKey: string; merchantRef: string | null }): Promise<RefundOutcome>;
  retrieveRefund(providerRef: string): Promise<RefundOutcome>;

  /* ---- Stables (the people who get paid) ---- */
  /** A processor account for a stable (e.g. a Stripe Connect Express account). Called once per stable and mode. */
  createMerchant(input: { stableId: string; legalName: string; businessType: "individual" | "company"; email: string; statementName: string }): Promise<{
    ref: string;
    state: MerchantState;
  }>;
  /** Where the owner finishes the processor's onboarding (identity, bank). null = nothing to do (test processor). */
  onboardingLink(input: { merchantRef: string; returnUrl: string; refreshUrl: string }): Promise<string | null>;
  merchantStatus(merchantRef: string): Promise<MerchantState>;
  /** Pay a stable's available balance to its bank. destinationRef = the bank typed into Stayblz (test processor);
   *  merchantRef = the stable's processor account (real processors pay out from it). */
  payout(input: { merchantRef: string | null; destinationRef: string | null; amountCents: number; idempotencyKey: string }): Promise<PayoutOutcome>;

  /* ---- Webhooks: POST /api/billing/webhook/<name> ---- */
  /** Check the signature (and its timestamp) against the RAW body, then return the event in Stayblz's shape.
   *  Throw WebhookRejected for anything that isn't a genuine, recent event from the processor. */
  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent;
}

/**
 * Processors Stayblz can use. BILLING_PROVIDER picks one (default "test"). A real processor goes here, e.g.
 *   stripe: () => stripeProvider(),   // reads STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET / STRIPE_PUBLISHABLE_KEY
 * A factory may throw when its settings are missing: Stayblz then refuses card/bank payments (it never quietly
 * falls back to test money while billing is live; see `paymentProvider`).
 */
const PROCESSORS: Record<string, () => PaymentProvider> = {
  test: () => testProvider,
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
