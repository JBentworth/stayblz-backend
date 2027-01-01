import { supabase } from "../supabase";
import { paymentProvider, providerFor, type PaymentProvider, type RefundOutcome } from "./provider";
import { rpc } from "./errors";
import { announceRefund, billingSettings, chargeRequest, finishPayment, GUEST_ACH_REF, lockPlatformFee, payInvoice, type ChargeContext, type PaymentOutcome } from "./engine";
import { platformFeeConfig } from "./platformFee";
import { afterFailure, afterPayment } from "./outcomes";
import { billingAlert, money } from "./alerts";
import { syncDisputeTransfer } from "./disputeTransfers";
import { shortDay } from "../appTime";
import { recordDueSmsNumberFees } from "../smsNumbers";
import { forgetClaimGameStatus } from "../claimGameStatusCache";

/**
 * The billing schedule (every minute while the server is awake, and once when it starts):
 *   1. reconcile  payments left "pending": a crash between the processor and finish (ask again with the same key,
 *                 or look it up once the key may be forgotten), or a payer who never finished their bank check
 *                 (given up after 30 minutes)
 *   2. settle     bank transfers whose clearing time has come (backup for the processor's webhook)
 *   3. refunds    refunds still pending (backup for the webhook; one never answered is looked up, and re-sent
 *                 with the same key only if the processor never received it)
 *   4. disputes   a stable's processor account brought in step with the books after a dispute (processors that take
 *                 disputes from Stayblz's balance only; see disputeTransfers.ts)
 *   5. cycle      renewals: end what was cancelled, open the next period's invoice, trial reminders
 *   6. collect    charge invoices due for automatic payment (renewals, client autopay), retry failures
 *
 * The server may sleep or restart; on waking the schedule catches up (everything is "due at or before now").
 * Each step claims its rows with a lease in SQL, so two runs at once never handle the same payment.
 * Rows made by a processor that isn't connected any more can't be asked about: they're counted as errors and logged.
 */
type StaleRow = ChargeContext & { id: string };

const report = () => ({ reconciled: 0, settled: 0, refunds: 0, disputeTransfers: 0, renewalsOpened: 0, ended: 0, collected: 0, failed: 0, errors: 0 });
export type SweepReport = ReturnType<typeof report>;

/** How long a payer has to finish their bank check before the payment is called off. */
export const ACTION_TIMEOUT_MS = 30 * 60_000;

/** How long a payment that never got an answer is sent again with the same key. Processors forget keys after a while
 *  (Stripe: 24 hours at the earliest), and a forgotten key would make a re-send a second charge; so after this the
 *  sweep looks the payment up instead (`provider.findCharge`). Half of Stripe's minimum, to stay well clear of it. */
export const RESEND_WINDOW_MS = 12 * 60 * 60_000;

/** A payment the processor never received (it found nothing under our id): failed, nothing charged. */
const NEVER_RECEIVED: PaymentOutcome = {
  status: "failed",
  providerRef: null,
  failureCode: "processing_error",
  failureMessage: "The payment didn't go through, and nothing was charged. Try again.",
};

/** A pending payment the processor never answered (a crash or a lost connection between charge and finish). */
async function neverAnswered(provider: PaymentProvider, p: StaleRow): Promise<PaymentOutcome> {
  // The processor may have forgotten the key by now: look the payment up, never send it again.
  if (provider.findCharge && Date.now() - new Date(p.createdAt).getTime() >= RESEND_WINDOW_MS)
    return (await provider.findCharge({ paymentId: p.paymentId, customerRef: p.customerRef, createdAt: p.createdAt })) ?? NEVER_RECEIVED;
  // The same request with the same key (never a second charge). It must be the SAME request as the first try,
  // off-session flag included (p.auto, as payInvoice sent it): a processor that gets a different request under a used
  // key refuses it instead of answering, and the payment would stay pending until the key is forgotten.
  const ready = await lockPlatformFee(p);
  if (ready.methodRef === GUEST_ACH_REF && provider.startGuestBank) {
    return provider.startGuestBank({
      idempotencyKey: ready.paymentId,
      amountCents: ready.amount,
      currency: "usd",
      channel: "bank",
      customerRef: null,
      offSession: false,
      merchant: ready.issuer === "stable" ? { ref: ready.merchantRef, feeCents: ready.fee, statementName: ready.statementName ?? "" } : null,
      description: `Stayblz ${ready.issuer === "stable" ? "invoice" : "bill"} ${ready.invoiceNumber ?? ""}`.trim(),
      metadata: {
        paymentId: ready.paymentId,
        invoiceId: ready.invoiceId,
        ...(ready.stableId ? { stableId: ready.stableId } : {}),
        ...(ready.issuer === "stable" ? { stayblz_fee_cents: String(ready.fee), fee_bps: String(platformFeeConfig().platformBps) } : {}),
      },
    });
  }
  return provider.charge(chargeRequest(ready, ready.auto));
}

async function reconcile(out: SweepReport) {
  const s = await billingSettings();
  const stale = await rpc<StaleRow[]>(supabase, "billing_stale_claim", { p_limit: 20 });
  for (const p of stale) {
    try {
      const provider = providerFor(p.provider, s.mode === "live");
      if (!provider) {
        out.errors++;
        console.error(`[billing] pending payment ${p.id} belongs to processor "${p.provider}", which isn't connected`);
        continue;
      }
      let outcome: PaymentOutcome;
      if (p.providerRef) {
        // The processor answered before (e.g. waiting for the bank check): ask how it stands now.
        outcome = await provider.retrieve(p.providerRef);
        if (outcome.status === "requires_action") {
          if (Date.now() - new Date(p.createdAt).getTime() < ACTION_TIMEOUT_MS) continue;
          outcome = await provider.cancel(p.providerRef);
          if (outcome.status === "requires_action") continue;
        }
      } else {
        outcome = await neverAnswered(provider, p);
      }
      const result = await finishPayment(p.id, outcome);
      out.reconciled++;
      if (result.payment.status !== "pending") await afterPayment(result, p.auto);
    } catch {
      out.errors++;
    }
  }
}

async function settle(out: SweepReport) {
  const s = await billingSettings();
  const due = await rpc<{ id: string; providerRef: string | null; provider: string; auto: boolean; invoiceId: string }[]>(supabase, "billing_settle_claim", { p_limit: 20 });
  for (const p of due) {
    try {
      const provider = providerFor(p.provider, s.mode === "live");
      if (!provider || !p.providerRef) {
        out.errors++;
        continue;
      }
      const outcome = await provider.retrieve(p.providerRef);
      if (outcome.status === "processing" || outcome.status === "requires_action") continue;
      const result = await finishPayment(p.id, outcome);
      out.settled++;
      await afterPayment(result, p.auto);
    } catch {
      out.errors++;
    }
  }
}

type StaleRefund = { id: string; provider: string; providerRef: string | null; amount: number; paymentRef: string | null; merchantRef: string | null };

/** A refund the processor never answered. It may have been made anyway, and the processor may have forgotten the key
 *  since (Stripe: after a day at the earliest), so it's looked up first (`provider.findRefund`); only a refund the
 *  processor never received is sent again (same key, same request). */
async function refundNeverAnswered(provider: PaymentProvider, r: StaleRefund): Promise<RefundOutcome> {
  const paymentRef = r.paymentRef ?? "";
  const found = provider.findRefund ? await provider.findRefund({ paymentRef, idempotencyKey: r.id }) : null;
  return found ?? provider.refund({ paymentRef, amountCents: r.amount, idempotencyKey: r.id, merchantRef: r.merchantRef });
}

async function refunds(out: SweepReport) {
  const s = await billingSettings();
  const pending = await rpc<StaleRefund[]>(
    supabase,
    "billing_refund_stale_claim",
    { p_limit: 20 },
  );
  for (const r of pending) {
    try {
      const provider = providerFor(r.provider, s.mode === "live");
      if (!provider) {
        out.errors++;
        continue;
      }
      const outcome = r.providerRef ? await provider.retrieveRefund(r.providerRef) : await refundNeverAnswered(provider, r);
      if (outcome.status === "pending") {
        await rpc(supabase, "billing_refund_pending", { p_refund: r.id, p_ref: outcome.providerRef });
        continue;
      }
      const done = await rpc<{ refund: { status: string; amount_cents: number }; invoice?: { accountId: string | null; id: string; number: string | null } }>(
        supabase,
        "billing_refund_finish",
        { p_refund: r.id, p_ok: outcome.status === "succeeded", p_ref: outcome.providerRef, p_message: outcome.status === "failed" ? outcome.message : null },
      );
      out.refunds++;
      announceRefund(done as never, false);
    } catch {
      out.errors++;
    }
  }
}

async function disputes(out: SweepReport) {
  const provider = paymentProvider();
  if (!provider.moveDisputeFunds) return;
  const ids = await rpc<string[]>(supabase, "billing_dispute_transfer_claim", { p_provider: provider.name, p_test: !provider.live, p_limit: 20 });
  for (const id of ids) {
    try {
      const result = await syncDisputeTransfer(provider, id);
      if (result === "done") out.disputeTransfers++;
      else if (result === "no_answer") out.errors++;
    } catch {
      out.errors++;
    }
  }
}

async function cycle(out: SweepReport) {
  const r = await rpc<{ created: { accountId?: string }[]; ended: { accountId?: string }[]; trialsEnding: { accountId: string; trialEnd: string; amount: number }[] }>(supabase, "billing_cycle", { p_limit: 100 });
  out.renewalsOpened += r.created.length;
  out.ended += r.ended.length;
  for (const row of [...r.created, ...r.ended]) forgetClaimGameStatus(row.accountId);
  for (const t of r.trialsEnding)
    billingAlert(
      [t.accountId],
      "Your free trial ends soon",
      `It ends on ${shortDay(t.trialEnd)}. Then ${money(t.amount)} is charged unless you cancel.`,
      "/billing",
      null,
    );
}

async function smsNumberFees(_out: SweepReport) {
  await recordDueSmsNumberFees();
}

async function collect(out: SweepReport) {
  const due = await rpc<{ invoiceId: string; accountId: string | null; attempts: number; method: { id: string; type: "card" | "bank" } | null }[]>(
    supabase,
    "billing_collect_claim",
    { p_limit: 20 },
  );
  for (const item of due) {
    try {
      if (!item.method || !item.accountId) {
        await afterFailure(item.invoiceId, "no_payment_method", true);
        out.failed++;
        continue;
      }
      const result = await payInvoice({
        invoiceId: item.invoiceId,
        payerId: item.accountId,
        actorId: null,
        channel: item.method.type === "bank" ? "bank" : "card",
        method: { kind: "saved", methodId: item.method.id },
        key: `auto-${item.invoiceId}-${item.attempts}`,
        auto: true,
      });
      // payInvoice already scheduled the retry / sent the alerts for a failure.
      if (result.payment.status === "failed") out.failed++;
      else out.collected++;
    } catch (error) {
      const code = (error as { code?: string }).code;
      // The card was removed, or was saved with a processor no longer in use: a failed try (not for "in progress").
      if (code === "method_not_found" || code === "method_other_processor") {
        await afterFailure(item.invoiceId, "no_payment_method", true).catch(() => undefined);
        out.failed++;
      } else out.errors++;
    }
  }
}

let running: Promise<SweepReport> | null = null;
/** One full pass. Concurrent calls share the pass already running. */
export function runBillingSweep(): Promise<SweepReport> {
  if (running) return running;
  running = (async () => {
    const out = report();
    for (const step of [reconcile, settle, refunds, disputes, cycle, collect, smsNumberFees]) {
      try {
        await step(out);
      } catch (error) {
        out.errors++;
        console.error(`[billing] ${step.name} failed: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
      }
    }
    return out;
  })().finally(() => {
    running = null;
  });
  return running;
}

let timer: NodeJS.Timeout | null = null;
export function startBillingSchedule(everyMs = 60_000) {
  if (timer || process.env.BILLING_SCHEDULE === "off") return false;
  const tick = () => void runBillingSweep().catch(() => undefined);
  setTimeout(tick, 5_000).unref();
  timer = setInterval(tick, everyMs);
  timer.unref();
  return true;
}
