/**
 * Barn Office Connect / payout readiness. Page loads read the saved merchant row.
 * A live processor check is short-TTL, single-flight, and bounded so a slow Stripe
 * call cannot leave "Checking…" on screen for the 30s client timeout (and retries).
 */
import { supabase } from "../supabase";
import { runAsBackground } from "../dbGate";
import { rpc } from "./errors";
import { paymentProvider } from "./provider";
import { billingErrorFromStripeSetup, logStripeSetupFailure } from "./stripeSetupError";
import type { MerchantState, PaymentProvider } from "./provider";

export const MERCHANT_STATUS_TTL_MS = 20_000;
export const MERCHANT_STATUS_TIMEOUT_MS = 2_000;

type MerchantRow = {
  stable_id?: string;
  account_ref?: string | null;
  provider?: string | null;
  test?: boolean | null;
  status?: string | null;
  charges_enabled?: boolean | null;
  payouts_enabled?: boolean | null;
  status_checked_at?: string | null;
};

const inflight = new Map<string, Promise<MerchantState>>();

export function merchantStatusFresh(checkedAt: unknown, ttlMs = MERCHANT_STATUS_TTL_MS) {
  if (typeof checkedAt !== "string" || !checkedAt) return false;
  const at = Date.parse(checkedAt);
  return Number.isFinite(at) && Date.now() - at < ttlMs;
}

export function merchantRefreshAnswer(row: MerchantRow, changed = false) {
  return {
    stableId: row.stable_id,
    status: row.status,
    chargesEnabled: row.charges_enabled === true,
    payoutsEnabled: row.payouts_enabled === true,
    changed,
  };
}

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function liveMerchantStatus(provider: PaymentProvider, accountRef: string) {
  const running = inflight.get(accountRef);
  if (running) return running;
  const work = withTimeout(provider.merchantStatus(accountRef), MERCHANT_STATUS_TIMEOUT_MS + 500, "merchant_status_timeout").finally(() => {
    if (inflight.get(accountRef) === work) inflight.delete(accountRef);
  });
  inflight.set(accountRef, work);
  return work;
}

async function saveMerchantStatus(provider: PaymentProvider, accountRef: string, state: MerchantState) {
  return rpc<{ stableId?: string; status?: string; chargesEnabled?: boolean; payoutsEnabled?: boolean; changed?: boolean; skipped?: string }>(
    supabase,
    "billing_merchant_status",
    {
      p_provider: provider.name,
      p_account_ref: accountRef,
      p_charges: state.chargesEnabled,
      p_payouts: state.payoutsEnabled,
      p_requirements: state.requirements.slice(0, 20),
      p_payout: state.payout,
    },
  );
}

/** Ask the processor and save the answer. Throws the same setup errors as before. */
export async function refreshMerchantFromProcessor(accountRef: string) {
  const provider = paymentProvider();
  let state: MerchantState;
  try {
    state = await liveMerchantStatus(provider, accountRef);
  } catch (error) {
    logStripeSetupFailure("merchantStatus", error);
    throw billingErrorFromStripeSetup(error);
  }
  return saveMerchantStatus(provider, accountRef, state);
}

/**
 * Page-load path: keep serving the saved row. When that row is stale, refresh Stripe
 * in the background so the next read stays accurate without blocking Barn Office.
 */
export function refreshMerchantIfStale(row: MerchantRow | null | undefined) {
  if (!row?.account_ref) return;
  const provider = paymentProvider();
  if (row.provider !== provider.name || row.test !== !provider.live) return;
  if (merchantStatusFresh(row.status_checked_at)) return;
  if (process.env.NODE_ENV === "test" && process.env.MERCHANT_STATUS_REFRESH !== "on") return;
  const accountRef = row.account_ref;
  void runAsBackground(async () => {
    try {
      const state = await liveMerchantStatus(provider, accountRef);
      await saveMerchantStatus(provider, accountRef, state);
    } catch (error) {
      logStripeSetupFailure("merchantStatus", error);
    }
  }).catch(() => undefined);
}

/** Tests. */
export function resetMerchantRefresh() {
  inflight.clear();
}
