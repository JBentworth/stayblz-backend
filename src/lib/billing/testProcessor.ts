import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { WebhookRejected } from "./errors";
import type { ChargeOutcome, ChargeRequest, MerchantState, MethodDetails, PaymentProvider, ProviderEvent, RefundOutcome } from "./provider";

/**
 * The Stayblz test processor: a stand-in for a real payment processor while Billing runs in test mode. It implements
 * the WHOLE PaymentProvider contract (provider.ts), so every path a real processor will take is already exercised:
 * saving cards, one-off tokens, the payer's bank check (3-D Secure), bank transfers that clear later, refunds,
 * stable accounts, payouts and signed webhooks.
 *
 * - Only the published test card / bank numbers below work. The browser turns the number someone types into a test
 *   token (frontend components/billing/testCards.ts) and refuses anything else, so a real card number never leaves
 *   the browser and is never stored. The server only ever accepts the tokens below.
 * - Results are decided by the token and the idempotency key alone: the same key always gives the same reference and
 *   result, like a real processor's retry-safe API. That's what makes "ask again after a crash" safe.
 * - Nothing here moves money. `live` is always false, so billing can never go live on it.
 */

export type Outcome = "ok" | "card_declined" | "insufficient_funds" | "expired_card" | "processing_error" | "account_closed";

interface TestCard {
  brand: "visa" | "mastercard" | "amex" | "discover";
  last4: string;
  /** What happens when this card is charged. */
  charge: Outcome;
  /** The card's bank asks the payer to confirm every online payment (3-D Secure). */
  check?: boolean;
}
interface TestBank {
  last4: string;
  bankName: string;
  /** "ok" clears; "insufficient_funds" fails when it would clear (like an ACH return); account_closed fails at once. */
  charge: Outcome;
}

export const TEST_CARDS: Record<string, TestCard> = {
  tok_visa: { brand: "visa", last4: "4242", charge: "ok" },
  tok_visa_debit: { brand: "visa", last4: "5556", charge: "ok" },
  tok_visa_prepaid: { brand: "visa", last4: "4242", charge: "ok" },
  tok_visa_unknown: { brand: "visa", last4: "4242", charge: "ok" },
  tok_visa_ct: { brand: "visa", last4: "4242", charge: "ok" },
  tok_visa_debit_ct: { brand: "visa", last4: "5556", charge: "ok" },
  tok_mastercard: { brand: "mastercard", last4: "4444", charge: "ok" },
  tok_amex: { brand: "amex", last4: "0005", charge: "ok" },
  tok_discover: { brand: "discover", last4: "1117", charge: "ok" },
  tok_declined: { brand: "visa", last4: "0002", charge: "card_declined" },
  tok_insufficient: { brand: "visa", last4: "9995", charge: "insufficient_funds" },
  tok_expired: { brand: "visa", last4: "0069", charge: "expired_card" },
  tok_error: { brand: "visa", last4: "0119", charge: "processing_error" },
  // Saves fine, then every charge is declined: for trying failed renewals and retries.
  tok_fail_later: { brand: "visa", last4: "0341", charge: "card_declined" },
  // The bank asks the payer to confirm (3-D Secure); automatic charges (renewals, autopay) fail: nobody is there.
  tok_3ds: { brand: "visa", last4: "3155", charge: "ok", check: true },
};

export const TEST_BANKS: Record<string, TestBank> = {
  btok_ok: { last4: "6789", bankName: "Stayblz Test Bank", charge: "ok" },
  btok_insufficient: { last4: "2227", bankName: "Stayblz Test Bank", charge: "insufficient_funds" },
  btok_closed: { last4: "1116", bankName: "Stayblz Test Bank", charge: "account_closed" },
};

/** Tokens that can't even be saved (the card is refused when added). */
const REFUSED_ON_SAVE = new Set(["tok_declined", "tok_expired"]);

export const FAILURE_WORDS: Record<Exclude<Outcome, "ok">, string> = {
  card_declined: "The card was declined.",
  insufficient_funds: "There isn't enough money on this card or account.",
  expired_card: "The card has expired.",
  processing_error: "The card couldn't be charged right now. Try again in a moment.",
  account_closed: "This bank account is closed.",
};
const CHECK_WORDS = {
  authentication_required: "Your bank needs you to confirm this payment. Pay it yourself from Billing to confirm it.",
  authentication_failed: "The payment wasn't confirmed with your bank.",
  authentication_timeout: "The payment wasn't confirmed in time. Nothing was charged.",
};

/** Checks a token and returns what may be shown about it. Null = not a test token we know. */
export function describeToken(token: unknown, type: "card" | "bank"): MethodDetails | null {
  if (typeof token !== "string") return null;
  if (type === "card") {
    const card = Object.hasOwn(TEST_CARDS, token) ? TEST_CARDS[token] : null;
    return card
      ? {
          type,
          brand: card.brand,
          last4: card.last4,
          bankName: "",
          expMonth: null,
          expYear: null,
          funding: token === "tok_visa_debit" || token === "tok_visa_debit_ct" ? "debit" : token === "tok_visa_prepaid" ? "prepaid" : token === "tok_visa_unknown" ? "unknown" : "credit",
          billingState: token === "tok_visa_ct" || token === "tok_visa_debit_ct" ? "CT" : null,
        }
      : null;
  }
  const bank = Object.hasOwn(TEST_BANKS, token) ? TEST_BANKS[token] : null;
  return bank ? { type, brand: "", last4: bank.last4, bankName: bank.bankName, expMonth: null, expYear: null } : null;
}

/** Saving a card: some test cards are refused right away, like a real processor's check. */
export function saveCheck(token: string): Exclude<Outcome, "ok"> | null {
  if (!REFUSED_ON_SAVE.has(token)) return null;
  return token === "tok_expired" ? "expired_card" : "card_declined";
}

const hash = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 24);
const ref = (prefix: string, key: string, suffix = "") => `${prefix}_${hash(key)}${suffix ? `_${suffix}` : ""}`;

export interface ChargeInput {
  token: string;
  type: "card" | "bank";
  amountCents: number;
  idempotencyKey: string;
  /** Card expiry from the saved method (a saved card can expire after it was added). */
  expMonth?: number | null;
  expYear?: number | null;
  offSession?: boolean;
  now?: Date;
}

function expired(expMonth: number | null | undefined, expYear: number | null | undefined, now: Date) {
  if (!expMonth || !expYear) return false;
  // Valid through the last day of the expiry month.
  return now.getUTCFullYear() > expYear || (now.getUTCFullYear() === expYear && now.getUTCMonth() + 1 > expMonth);
}

export function testCharge(input: ChargeInput): ChargeOutcome {
  const now = input.now ?? new Date();
  if (input.type === "card") {
    const card = Object.hasOwn(TEST_CARDS, input.token) ? TEST_CARDS[input.token] : null;
    const providerRef = ref("tpc", input.idempotencyKey);
    if (!card) return { status: "failed", providerRef, failureCode: "invalid_method", failureMessage: "This card can't be used." };
    if (expired(input.expMonth, input.expYear, now))
      return { status: "failed", providerRef, failureCode: "expired_card", failureMessage: FAILURE_WORDS.expired_card };
    if (card.charge !== "ok")
      return { status: "failed", providerRef, failureCode: card.charge, failureMessage: FAILURE_WORDS[card.charge] };
    if (card.check) {
      if (input.offSession)
        return { status: "failed", providerRef, failureCode: "authentication_required", failureMessage: CHECK_WORDS.authentication_required };
      const waiting = `${providerRef}_3ds`;
      return { status: "requires_action", providerRef: waiting, clientSecret: `${waiting}_secret_test` };
    }
    return { status: "succeeded", providerRef };
  }
  const bank = Object.hasOwn(TEST_BANKS, input.token) ? TEST_BANKS[input.token] : null;
  if (!bank)
    return { status: "failed", providerRef: ref("tpb", input.idempotencyKey), failureCode: "invalid_method", failureMessage: "This bank account can't be used." };
  if (bank.charge === "account_closed")
    return { status: "failed", providerRef: ref("tpb", input.idempotencyKey), failureCode: "account_closed", failureMessage: FAILURE_WORDS.account_closed };
  // Bank transfers take time to clear. The reference remembers how this one will end.
  return { status: "processing", providerRef: ref("tpb", input.idempotencyKey, bank.charge === "ok" ? "ok" : "r01") };
}

/** How a payment stands now. A bank check is decided by the browser's test dialog (hint); without one it's still waiting. */
export function testRetrieve(providerRef: string, hint?: { testAction?: "approve" | "fail" }): ChargeOutcome {
  if (/^tpg_[0-9a-f]{24}$/.test(providerRef)) {
    if (hint?.testAction === "approve") return { status: "processing", providerRef: `tpb_${providerRef.slice(4)}_ok` };
    if (hint?.testAction === "fail")
      return { status: "failed", providerRef, failureCode: "authentication_failed", failureMessage: CHECK_WORDS.authentication_failed };
    return { status: "requires_action", providerRef, clientSecret: `${providerRef}_secret_test` };
  }
  if (/^tpc_[0-9a-f]{24}_3ds$/.test(providerRef)) {
    if (hint?.testAction === "approve") return { status: "succeeded", providerRef };
    if (hint?.testAction === "fail")
      return { status: "failed", providerRef, failureCode: "authentication_failed", failureMessage: CHECK_WORDS.authentication_failed };
    return { status: "requires_action", providerRef, clientSecret: `${providerRef}_secret_test` };
  }
  if (/^tpb_[0-9a-f]{24}_ok$/.test(providerRef)) return { status: "succeeded", providerRef };
  if (/^tpb_[0-9a-f]{24}_r01$/.test(providerRef))
    return { status: "failed", providerRef, failureCode: "insufficient_funds", failureMessage: FAILURE_WORDS.insufficient_funds };
  if (/^tpc_[0-9a-f]{24}$/.test(providerRef)) return { status: "succeeded", providerRef };
  return { status: "failed", providerRef, failureCode: "processing_error", failureMessage: FAILURE_WORDS.processing_error };
}

export function testRefund(idempotencyKey: string): RefundOutcome {
  return { status: "succeeded", providerRef: ref("tpr", idempotencyKey) };
}

/** Payouts to the test bank. btok_closed fails (the money returns to the balance). */
export function testPayout(destinationToken: string, idempotencyKey: string, now = new Date()) {
  const bank = Object.hasOwn(TEST_BANKS, destinationToken) ? TEST_BANKS[destinationToken] : null;
  const providerRef = ref("tpo", idempotencyKey);
  if (!bank || bank.charge === "account_closed")
    return { ok: false as const, providerRef, message: "The bank account refused the payout." };
  // Standard payouts land in about two business days.
  const arrives = new Date(now);
  let added = 0;
  while (added < 2) {
    arrives.setUTCDate(arrives.getUTCDate() + 1);
    const day = arrives.getUTCDay();
    if (day !== 0 && day !== 6) added++;
  }
  return { ok: true as const, providerRef, arrivesOn: arrives.toISOString().slice(0, 10) };
}

const READY: MerchantState = { chargesEnabled: true, payoutsEnabled: true, requirements: [], payout: null };

/* ---------- Test webhooks: the same pattern a real processor uses (HMAC of "timestamp.body") ---------- */

export const TEST_SIGNATURE_HEADER = "x-stayblz-test-signature";
const TOLERANCE_SECONDS = 300;

/** Signs a test event body (tests, and anyone trying the webhook path by hand with BILLING_TEST_WEBHOOK_SECRET). */
export function signTestWebhook(body: string, secret: string, at = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac("sha256", secret).update(`${at}.${body}`).digest("hex");
  return `t=${at},v1=${v1}`;
}

function parseTestWebhook(raw: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent {
  const secret = process.env.BILLING_TEST_WEBHOOK_SECRET ?? "";
  // No secret configured = the test webhook is switched off.
  if (secret.length < 16) throw new WebhookRejected("test webhook off");
  const header = headers[TEST_SIGNATURE_HEADER];
  const value = Array.isArray(header) ? header[0] : header;
  const parts = Object.fromEntries(String(value ?? "").split(",").map((p) => p.split("=", 2) as [string, string]));
  const at = Number(parts.t);
  if (!Number.isInteger(at) || Math.abs(Date.now() / 1000 - at) > TOLERANCE_SECONDS) throw new WebhookRejected("timestamp");
  const expected = Buffer.from(createHmac("sha256", secret).update(`${at}.`).update(raw).digest("hex"));
  const given = Buffer.from(String(parts.v1 ?? ""));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new WebhookRejected("signature");
  let event: unknown;
  try {
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new WebhookRejected("body");
  }
  const e = event as { id?: unknown; kind?: unknown };
  if (!e || typeof e.id !== "string" || typeof e.kind !== "string") throw new WebhookRejected("shape");
  // Test events are already in Stayblz's shape; a real processor maps its own event types here.
  return { ...(event as ProviderEvent), test: true };
}

/** The test processor as a PaymentProvider (provider.ts). */
export const testProvider: PaymentProvider = {
  name: "test",
  live: false,
  label: "Stayblz test processor",
  payoutBankInStayblz: true,
  publicConfig() {
    return { provider: "test", live: false, label: "Stayblz test processor", publishableKey: null, payoutBankInStayblz: true };
  },
  async createCustomer(input) {
    return ref("tcus", input.accountId);
  },
  async startSetup() {
    return { clientSecret: null };
  },
  async saveMethod(input) {
    const details = describeToken(input.token, input.type);
    if (!details) return { ok: false, code: "invalid_method", message: "Use one of the Stayblz test cards or banks. Real cards can't be used while billing is in test mode." };
    const refused = input.type === "card" ? saveCheck(input.token) : null;
    if (refused) return { ok: false, code: refused, message: FAILURE_WORDS[refused] };
    // Test tokens carry no expiry, so the browser's (checked) expiry is used. A real processor reads its own.
    return { ok: true, ref: input.token, details: { ...details, expMonth: input.hint?.expMonth ?? null, expYear: input.hint?.expYear ?? null } };
  },
  async describe(input) {
    return describeToken(input.token, input.type);
  },
  async inspectMethod(ref) {
    return describeToken(ref, ref.startsWith("btok_") ? "bank" : "card");
  },
  async removeMethod() {},
  async charge(request: ChargeRequest) {
    return testCharge({
      token: request.method.ref,
      type: request.method.type,
      amountCents: request.amountCents,
      idempotencyKey: request.idempotencyKey,
      expMonth: request.method.expMonth,
      expYear: request.method.expYear,
      offSession: request.offSession,
    });
  },
  async startGuestBank(request) {
    const providerRef = ref("tpg", request.idempotencyKey);
    return { status: "requires_action", providerRef, clientSecret: `${providerRef}_secret_test` };
  },
  async retrieve(providerRef, hint) {
    return testRetrieve(providerRef, hint);
  },
  async cancel(providerRef) {
    const now = testRetrieve(providerRef);
    if (now.status !== "requires_action") return now;
    return { status: "failed", providerRef, failureCode: "authentication_timeout", failureMessage: CHECK_WORDS.authentication_timeout };
  },
  async refund(input) {
    return testRefund(input.idempotencyKey);
  },
  async retrieveRefund(providerRef) {
    return { status: "succeeded", providerRef };
  },
  async createMerchant(input) {
    return { ref: ref("tacct", input.stableId), state: READY };
  },
  async onboardingLink() {
    return null;
  },
  async merchantStatus() {
    return READY;
  },
  async payout(input) {
    return testPayout(input.destinationRef ?? "", input.idempotencyKey);
  },
  parseWebhook: parseTestWebhook,
};
