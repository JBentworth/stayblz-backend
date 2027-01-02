import { supabase } from "../supabase";
import { BillingError, rpc } from "./errors";
import { paymentProvider, providerFor, type ProcessorBalance } from "./provider";
import { logStripeSetupFailure } from "./stripeSetupError";

let billingModeCache: { at: number; mode: "test" | "live" } | null = null;

async function billingMode(): Promise<"test" | "live"> {
  if (billingModeCache && Date.now() - billingModeCache.at < 15_000) return billingModeCache.mode;
  const { data } = await supabase.from("billing_settings").select("mode").eq("id", true).maybeSingle();
  const mode = data?.mode === "live" ? "live" : "test";
  billingModeCache = { at: Date.now(), mode };
  return mode;
}

const READ_CACHE_MS = 15_000;
const READ_DEADLINE_MS = 2_500;
const FIRST_PAYOUT_PLAUSIBLE_DAYS = 14;
type ProcessorRead = { known: boolean; balance: ProcessorBalance | null; needsProcessor: boolean; permissionDenied?: boolean };

export function isStripePermissionRefusal(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { statusCode?: unknown; status?: unknown; type?: unknown; code?: unknown; message?: unknown };
  const status = typeof e.statusCode === "number" ? e.statusCode : typeof e.status === "number" ? e.status : 0;
  const type = String(e.type ?? "");
  const code = String(e.code ?? "");
  const message = String(e.message ?? "");
  if (status === 403) return true;
  if (type === "StripePermissionError") return true;
  if (/permission|not_allowed|more_permissions/i.test(code)) return true;
  return /permission|not have permission|does not have access/i.test(message) && status >= 400 && status < 500;
}
const readCache = new Map<string, { at: number; value: ProcessorRead }>();

export function clearPayoutBalanceCache(stableId?: string) {
  if (stableId) readCache.delete(stableId);
  else readCache.clear();
}

async function withReadDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("payout_read_timeout")), READ_DEADLINE_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function firstPaymentAt(payments: { channel?: string; createdAt?: string }[]): string | null {
  const times = payments.filter((payment) => payment.channel !== "offline" && payment.createdAt).map((payment) => String(payment.createdAt)).sort();
  return times[0] ?? null;
}

/** First-payout copy is only honest while that wait is still plausible. */
export function plausibleFirstPayoutWaiting(noPaidPayout: boolean | null, firstPaidAt: string | null, availableOn: string | null, now = Date.now()): boolean | null {
  if (noPaidPayout === null) return null;
  if (!noPaidPayout) return false;
  if (firstPaidAt) {
    const ageDays = (now - Date.parse(firstPaidAt)) / 86_400_000;
    if (Number.isFinite(ageDays) && ageDays <= FIRST_PAYOUT_PLAUSIBLE_DAYS) return true;
  }
  if (availableOn) {
    const daysUntil = (Date.parse(`${availableOn}T00:00:00Z`) - now) / 86_400_000;
    if (Number.isFinite(daysUntil) && daysUntil >= 4) return true;
  }
  return false;
}

export function addPaymentPayoutFields<T extends Record<string, unknown>>(
  original: T,
  extra?: { breakdown?: FeeBreakdown; payoutStatus?: PayoutStatus; availableOn?: string | null; fee?: number; net?: number } | null,
): T & { breakdown?: FeeBreakdown; payoutStatus?: PayoutStatus; availableOn?: string | null; feeCents?: number; netCents?: number } {
  if (!extra) return original;
  return {
    ...original,
    ...(original.feeCents === undefined && extra.fee != null ? { feeCents: extra.fee } : {}),
    ...(original.netCents === undefined && extra.net != null ? { netCents: extra.net } : {}),
    breakdown: extra.breakdown,
    payoutStatus: extra.payoutStatus,
    availableOn: extra.availableOn ?? null,
  };
}

export function mergeOverviewBalance(original: LedgerBalance, presented: PresentedBalance): PresentedBalance {
  return {
    ...original,
    available: presented.available,
    pending: presented.pending,
    availableOn: presented.availableOn,
    firstPayoutWaiting: presented.firstPayoutWaiting,
    processorBalanceKnown: presented.processorBalanceKnown,
    processorBalanceFallback: presented.processorBalanceFallback,
    breakdown: presented.breakdown,
  };
}

/**
 * Barn Office payout figures. The ledger is the books. Stripe's connected-account balance is what can
 * actually be paid out. Available never exceeds Stripe. Pending money keeps Stripe's available_on when
 * Stripe provided one. Dates are never guessed from a 2-day or 7-day rule.
 */

export type PayoutStatus = "pending" | "available" | "paid_out" | "offline" | "refunded" | "disputed";

export interface FeeBreakdown {
  invoiceAmount: number;
  cardFeePaid: number;
  processingFee: number | null;
  stayblzFee: number | null;
  combinedFee: number | null;
  barnKeeps: number;
  refunded: number;
  disputed: number;
  remaining: number;
  splitKnown: boolean;
}

export interface LedgerBalance {
  available: number;
  pending: number;
  gross: number;
  fees: number;
  refunds: number;
  disputes?: number;
  paidOut: number;
  test?: boolean;
}

export interface PresentedBalance extends LedgerBalance {
  availableOn: string | null;
  firstPayoutWaiting: boolean | null;
  processorBalanceKnown: boolean;
  processorBalanceFallback: boolean;
  breakdown: FeeBreakdown;
}

type PaymentRow = {
  id: string;
  invoiceId?: string;
  amount: number;
  fee: number;
  net: number;
  refunded?: number;
  cardFee?: number;
  platformFee?: number;
  invoiceAmount?: number;
  channel?: string;
  status?: string;
  createdAt?: string;
  test?: boolean;
  dispute?: { status?: string; amount?: number; fee?: number } | null;
  invoiceNumber?: string;
  client?: string;
};

const n = (value: unknown) => (Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0);

/** Last-30-day barn net after processing and the Stayblz fee, matching Payouts. */
export function paid30NetCents(payments: PaymentRow[], fromDay: string): number {
  return (Array.isArray(payments) ? payments : [])
    .filter((payment) => payment.status === "succeeded" && String(payment.createdAt ?? "").slice(0, 10) >= fromDay)
    .reduce((sum, payment) => sum + paymentBreakdown(payment).remaining, 0);
}

export function paymentBreakdown(payment: PaymentRow): FeeBreakdown {
  const amount = n(payment.amount);
  const fee = n(payment.fee);
  const refunded = n(payment.refunded);
  const cardFeePaid = Math.max(0, n(payment.cardFee));
  const invoiceAmount = payment.invoiceAmount != null ? n(payment.invoiceAmount) : Math.max(0, amount - cardFeePaid);
  const platform = payment.platformFee != null ? n(payment.platformFee) : 0;
  const splitKnown = fee === 0 || platform > 0 || (invoiceAmount <= 1 && platform === 0 && fee > 0);
  const stayblzFee = splitKnown ? platform : null;
  const processingFee = splitKnown ? Math.max(0, fee - platform) : null;
  const combinedFee = splitKnown ? null : fee;
  const barnKeeps = amount - fee;
  const disputed = disputeHold(payment);
  const remaining = Math.max(0, barnKeeps - refunded - disputed);
  return {
    invoiceAmount,
    cardFeePaid,
    processingFee,
    stayblzFee,
    combinedFee,
    barnKeeps,
    refunded,
    disputed,
    remaining,
    splitKnown,
  };
}

function disputeHold(payment: PaymentRow): number {
  const dispute = payment.dispute;
  if (!dispute) return 0;
  const status = String(dispute.status ?? "");
  if (status === "won" || status === "closed") return 0;
  return Math.max(0, n(dispute.amount) + n(dispute.fee));
}

function sumBreakdown(rows: FeeBreakdown[]): FeeBreakdown {
  const splitKnown = rows.every((row) => row.splitKnown);
  const invoiceAmount = rows.reduce((sum, row) => sum + row.invoiceAmount, 0);
  const cardFeePaid = rows.reduce((sum, row) => sum + row.cardFeePaid, 0);
  const barnKeeps = rows.reduce((sum, row) => sum + row.barnKeeps, 0);
  const refunded = rows.reduce((sum, row) => sum + row.refunded, 0);
  const disputed = rows.reduce((sum, row) => sum + row.disputed, 0);
  const remaining = rows.reduce((sum, row) => sum + row.remaining, 0);
  if (!splitKnown) {
    const combinedFee = rows.reduce((sum, row) => sum + (row.splitKnown ? (row.processingFee ?? 0) + (row.stayblzFee ?? 0) : row.combinedFee ?? 0), 0);
    return { invoiceAmount, cardFeePaid, processingFee: null, stayblzFee: null, combinedFee, barnKeeps, refunded, disputed, remaining, splitKnown: false };
  }
  return {
    invoiceAmount,
    cardFeePaid,
    processingFee: rows.reduce((sum, row) => sum + (row.processingFee ?? 0), 0),
    stayblzFee: rows.reduce((sum, row) => sum + (row.stayblzFee ?? 0), 0),
    combinedFee: null,
    barnKeeps,
    refunded,
    disputed,
    remaining,
    splitKnown: true,
  };
}

async function merchantFor(stableId: string) {
  const { data } = await supabase.from("billing_merchants").select("account_ref,provider,test,payouts_enabled").eq("stable_id", stableId).maybeSingle();
  return data as { account_ref: string | null; provider: string; test: boolean; payouts_enabled: boolean } | null;
}

async function loadPayments(stableId: string, testMode: boolean): Promise<PaymentRow[]> {
  const payments = await rpc<PaymentRow[]>(supabase, "billing_stable_payments", { p_stable: stableId, p_limit: 5000, p_from: null, p_to: null });
  return (payments ?? []).filter((payment) => payment.status === "succeeded" && payment.test === testMode);
}

async function loadPayouts(stableId: string) {
  const { data, error } = await supabase
    .from("billing_payouts")
    .select("id,amount_cents,status,destination,arrives_on,failure_message,created_at,test")
    .eq("stable_id", stableId)
    .order("created_at", { ascending: true })
    .limit(500);
  if (error) throw error;
  return (data ?? []) as {
    id: string;
    amount_cents: number;
    status: string;
    destination: unknown;
    arrives_on: string | null;
    failure_message: string | null;
    created_at: string;
    test: boolean;
  }[];
}

async function ledgerAvailableAt(stableId: string): Promise<Map<string, string>> {
  const { data } = await supabase.from("billing_ledger").select("payment_id,available_at,entry").eq("stable_id", stableId).eq("holder", "stable").eq("entry", "payment");
  const map = new Map<string, string>();
  for (const row of data ?? []) {
    if (row.payment_id && row.available_at) map.set(String(row.payment_id), String(row.available_at));
  }
  return map;
}

function matchAvailableOn(remaining: number, pending: ProcessorBalance["pending"], used: Set<number>): string | null {
  const hits = pending
    .map((txn, index) => ({ txn, index }))
    .filter(({ txn, index }) => !used.has(index) && (txn.netCents === remaining || txn.amountCents === remaining) && txn.availableOn);
  if (hits.length !== 1) return null;
  used.add(hits[0].index);
  return hits[0].txn.availableOn;
}

export async function readProcessorBalance(stableId: string, opts: { fresh?: boolean } = {}): Promise<ProcessorRead> {
  if (!opts.fresh) {
    const hit = readCache.get(stableId);
    if (hit && Date.now() - hit.at < READ_CACHE_MS) return hit.value;
  }
  const mode = await billingMode();
  const merchant = await merchantFor(stableId);
  const provider = merchant ? providerFor(merchant.provider, mode === "live") : paymentProvider();
  if (!provider?.readBalance) return { known: true, balance: null, needsProcessor: false, permissionDenied: false };
  if (!merchant?.account_ref) return { known: false, balance: null, needsProcessor: true, permissionDenied: false };
  try {
    const read = provider.readBalance({ merchantRef: merchant.account_ref, fresh: opts.fresh === true });
    const balance = opts.fresh ? await read : await withReadDeadline(read);
    const value = { known: true, balance, needsProcessor: true, permissionDenied: false };
    if (!opts.fresh) readCache.set(stableId, { at: Date.now(), value });
    return value;
  } catch (error) {
    logStripeSetupFailure("balance read", error);
    const permissionDenied = isStripePermissionRefusal(error);
    if (permissionDenied) {
      console.error("[billing] Stripe balance read refused for permissions; using the ledger for payouts until the key can read connected-account balances");
    }
    return { known: false, balance: null, needsProcessor: true, permissionDenied };
  }
}

export async function presentStableBalance(stableId: string, opts: { fresh?: boolean; skipProcessor?: boolean } = {}): Promise<PresentedBalance> {
  const modeP = billingMode();
  const [ledger, payments] = await Promise.all([
    rpc<LedgerBalance>(supabase, "billing_balance", { p_stable: stableId }),
    modeP.then((mode) => loadPayments(stableId, mode === "test")),
  ]);
  const online = payments.filter((payment) => payment.channel !== "offline");
  const breakdown = sumBreakdown(online.map(paymentBreakdown));
  const processor = opts.skipProcessor || online.length === 0
    ? { known: true, balance: null, needsProcessor: false, permissionDenied: false }
    : await readProcessorBalance(stableId, { fresh: opts.fresh });
  const held = n(ledger.available) + n(ledger.pending);
  let available = n(ledger.available);
  let pending = n(ledger.pending);
  let availableOn: string | null = null;
  let firstPayoutWaiting: boolean | null = processor.needsProcessor ? null : false;
  const permissionFallback = processor.needsProcessor && !processor.known && processor.permissionDenied === true;
  if (processor.needsProcessor && !processor.known && !permissionFallback) {
    available = 0;
    pending = held;
  } else if (permissionFallback) {
    available = n(ledger.available);
    pending = n(ledger.pending);
    if (pending > 0) {
      const times = [...(await ledgerAvailableAt(stableId)).values()].filter((at) => new Date(at).getTime() > Date.now()).sort();
      availableOn = times[0] ? times[0].slice(0, 10) : null;
    }
  } else if (processor.balance) {
    available = Math.min(n(ledger.available), processor.balance.availableCents);
    pending = Math.max(0, held - available);
    availableOn = pending > 0 ? processor.balance.availableOn : null;
    firstPayoutWaiting = plausibleFirstPayoutWaiting(processor.balance.firstPayoutWaiting, firstPaymentAt(online), availableOn);
  } else if (pending > 0) {
    const times = [...(await ledgerAvailableAt(stableId)).values()].filter((at) => new Date(at).getTime() > Date.now()).sort();
    availableOn = times[0] ? times[0].slice(0, 10) : null;
  }
  return {
    ...ledger,
    available,
    pending,
    availableOn,
    firstPayoutWaiting,
    processorBalanceKnown: processor.known,
    processorBalanceFallback: permissionFallback,
    breakdown,
  };
}

export async function requireProcessorAvailable(stableId: string, amountCents: number) {
  const presented = await presentStableBalance(stableId, { fresh: true });
  const processor = await readProcessorBalance(stableId, { fresh: true });
  if (processor.needsProcessor && !processor.known && !processor.permissionDenied) {
    throw new BillingError(503, "payout_balance_unavailable", "We couldn't check the barn's Stripe balance. Try again in a minute. Nothing was paid out.");
  }
  if (amountCents > presented.available) {
    const when = presented.availableOn ? ` Stripe expects this money to become available on ${presented.availableOn}.` : "";
    const first = presented.firstPayoutWaiting ? " The first payout on a new Stripe account usually takes about 7 days." : "";
    throw new BillingError(
      409,
      "insufficient_balance",
      `This money isn't available to pay out yet. Card payments stay pending until Stripe releases them.${when}${first}`,
    );
  }
  return presented;
}

type Covered = { paymentId: string; invoiceNumber: string | null; amount: number };

export async function presentPayoutsPage(stableId: string, opts: { skipProcessor?: boolean } = {}) {
  const [balance, payments, payouts, availableAt, processor] = await Promise.all([
    presentStableBalance(stableId, { skipProcessor: opts.skipProcessor }),
    loadPayments(stableId, (await billingMode()) === "test"),
    loadPayouts(stableId),
    ledgerAvailableAt(stableId),
    opts.skipProcessor ? Promise.resolve({ known: true, balance: null, needsProcessor: false, permissionDenied: false }) : readProcessorBalance(stableId),
  ]);
  const decorated = decoratePayments(payments, payouts, availableAt, processor, balance);
  const payoutViews = decoratePayouts(payouts, decorated);
  return { balance, payments: decorated, payouts: payoutViews };
}

export function decoratePayments(
  payments: PaymentRow[],
  payouts: { id: string; amount_cents: number; status: string; created_at: string }[],
  availableAt: Map<string, string>,
  processor: { known: boolean; balance: ProcessorBalance | null; needsProcessor: boolean; permissionDenied?: boolean },
  balance: PresentedBalance,
) {
  const online = payments
    .filter((payment) => payment.channel !== "offline")
    .slice()
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
  const remaining = new Map(online.map((payment) => [payment.id, paymentBreakdown(payment).remaining]));
  const coveredBy = new Map<string, Covered[]>();
  for (const payout of payouts.filter((row) => row.status === "paid")) {
    let left = n(payout.amount_cents);
    const covered: Covered[] = [];
    for (const payment of online) {
      if (left <= 0) break;
      const have = remaining.get(payment.id) ?? 0;
      if (have <= 0) continue;
      const take = Math.min(have, left);
      remaining.set(payment.id, have - take);
      left -= take;
      covered.push({ paymentId: payment.id, invoiceNumber: payment.invoiceNumber ?? null, amount: take });
    }
    coveredBy.set(payout.id, left === 0 ? covered : []);
  }
  const usedTx = new Set<number>();
  const ledgerFallback = processor.needsProcessor && !processor.known && processor.permissionDenied === true;
  let stripeLeft = processor.balance ? processor.balance.availableCents : processor.needsProcessor && !processor.known && !ledgerFallback ? 0 : Number.POSITIVE_INFINITY;
  const statusById = new Map<string, { payoutStatus: PayoutStatus; availableOn: string | null }>();
  for (const payment of online) {
    const left = remaining.get(payment.id) ?? 0;
    const original = paymentBreakdown(payment);
    if (original.remaining <= 0 && original.refunded > 0 && original.disputed === 0) {
      statusById.set(payment.id, { payoutStatus: "refunded", availableOn: null });
      continue;
    }
    if (original.remaining <= 0 && original.disputed > 0) {
      statusById.set(payment.id, { payoutStatus: "disputed", availableOn: null });
      continue;
    }
    if (left <= 0) {
      statusById.set(payment.id, { payoutStatus: "paid_out", availableOn: null });
      continue;
    }
    const ledgerReady = !availableAt.get(payment.id) || new Date(availableAt.get(payment.id)!).getTime() <= Date.now();
    if (processor.needsProcessor && !processor.known && !ledgerFallback) {
      statusById.set(payment.id, { payoutStatus: "pending", availableOn: null });
      continue;
    }
    if (ledgerReady && stripeLeft >= left) {
      stripeLeft -= left;
      statusById.set(payment.id, { payoutStatus: "available", availableOn: null });
      continue;
    }
    const matched = processor.balance ? matchAvailableOn(left, processor.balance.pending, usedTx) : null;
    const ledgerDay = availableAt.get(payment.id)?.slice(0, 10) ?? null;
    statusById.set(payment.id, {
      payoutStatus: "pending",
      availableOn: matched ?? (processor.balance ? processor.balance.availableOn : ledgerDay) ?? balance.availableOn,
    });
  }
  return payments.map((payment) => {
    const breakdown = paymentBreakdown(payment);
    if (payment.channel === "offline") {
      return { ...payment, createdAt: payment.createdAt ?? null, feeCents: payment.fee, netCents: payment.net, breakdown, payoutStatus: "offline" as const, availableOn: null };
    }
    const state = statusById.get(payment.id) ?? { payoutStatus: "pending" as const, availableOn: balance.availableOn };
    return { ...payment, createdAt: payment.createdAt ?? null, feeCents: payment.fee, netCents: payment.net, breakdown, payoutStatus: state.payoutStatus, availableOn: state.availableOn };
  });
}

export function decoratePayouts(
  payouts: {
    id: string;
    amount_cents: number;
    status: string;
    destination: unknown;
    arrives_on: string | null;
    failure_message: string | null;
    created_at: string;
    test: boolean;
  }[],
  payments: ReturnType<typeof decoratePayments>,
) {
  const paid = payouts.filter((row) => row.status === "paid");
  const remaining = new Map(payments.filter((p) => p.channel !== "offline").map((p) => [p.id, p.breakdown.remaining]));
  const orderedPayments = payments
    .filter((p) => p.channel !== "offline")
    .slice()
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
  const coverage = new Map<string, { coveredKnown: boolean; payments: (Covered & { breakdown: FeeBreakdown })[] }>();
  for (const payout of paid.slice().sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    let left = n(payout.amount_cents);
    const covered: (Covered & { breakdown: FeeBreakdown })[] = [];
    for (const payment of orderedPayments) {
      if (left <= 0) break;
      const have = remaining.get(payment.id) ?? 0;
      if (have <= 0) continue;
      const take = Math.min(have, left);
      remaining.set(payment.id, have - take);
      left -= take;
      covered.push({ paymentId: payment.id, invoiceNumber: payment.invoiceNumber ?? null, amount: take, breakdown: payment.breakdown });
    }
    coverage.set(payout.id, { coveredKnown: left === 0, payments: left === 0 ? covered : [] });
  }
  return payouts
    .slice()
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((p) => {
      const cover = coverage.get(p.id);
      const included = cover?.payments ?? [];
      const breakdown = included.length ? sumBreakdown(included.map((row) => row.breakdown)) : null;
      return {
        id: p.id,
        amount: p.amount_cents,
        status: p.status,
        destination: p.destination,
        arrivesOn: p.arrives_on,
        failureMessage: p.failure_message,
        createdAt: p.created_at,
        test: p.test,
        coveredKnown: p.status === "paid" ? cover?.coveredKnown === true : false,
        payments: included,
        breakdown,
        netDeposit: p.amount_cents,
      };
    });
}

export async function paymentDetail(stableId: string, paymentId: string) {
  const page = await presentPayoutsPage(stableId);
  const payment = page.payments.find((row) => row.id === paymentId);
  if (!payment) throw new BillingError(404, "payment_not_found", "That payment wasn't found.");
  return payment;
}

export async function payoutDetail(stableId: string, payoutId: string) {
  const page = await presentPayoutsPage(stableId);
  const payout = page.payouts.find((row) => row.id === payoutId);
  if (!payout) throw new BillingError(404, "payout_not_found", "That payout wasn't found.");
  return payout;
}

export function availabilityNotice(
  balance: Pick<PresentedBalance, "available" | "pending" | "availableOn" | "firstPayoutWaiting" | "processorBalanceKnown">,
  channel?: string,
) {
  if (channel === "offline") return "";
  const parts: string[] = [];
  if (balance.availableOn) parts.push(`This money is expected to be available for payout on ${balance.availableOn}.`);
  else if (balance.processorBalanceKnown && balance.pending <= 0 && balance.available > 0) parts.push("This money is available to pay out.");
  else if (balance.processorBalanceKnown) parts.push("Card payments become available for payout after Stripe settles them.");
  else parts.push("We'll show when this money can be paid out once Stripe confirms it.");
  if (balance.firstPayoutWaiting) parts.push("The first payout on a new Stripe account usually takes about 7 days.");
  return parts.join(" ");
}
