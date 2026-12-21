import { supabase } from "../supabase";
import type { PaymentProvider } from "./provider";
import { rpc } from "./errors";
import { billingAlert, money } from "./alerts";
import { billingAdmins } from "./outcomes";

/**
 * Disputes on a stable's payment, with a processor that takes the money from Stayblz's own balance (Stripe destination
 * charges, `provider.moveDisputeFunds`): keeps the stable's processor account in step with Stayblz's books
 * (migrations 202612120004_billing_dispute_transfers.sql and 202612140004_billing_dispute_retries.sql).
 *
 * The books already took the disputed money from the stable's balance, or gave it back (Stayblz pays the fee). SQL works out the
 * one move that brings the processor in step (from the books, never from the event), records it, and leases it; this
 * sends it with the row's id as the idempotency key and records the answer.
 *   - processor moved it all    → done
 *   - processor moved part      → done for that part; the rest is a new move, sent straight after
 *   - processor said no         → declined (nothing moved); an hour later a new move (new key) takes its place;
 *                                 admins are told once while it's stuck
 *   - no answer (it threw)      → still pending; the schedule sends it again with the same key after the lease
 * Called by the dispute webhook (right away) and by the schedule (every minute, for anything not in step yet).
 */

type NextMove =
  | { skipped: string }
  | {
      transfer: { id: string; direction: "recover" | "return"; amount: number; attempts: number };
      merchantRef: string;
      paymentRef: string | null;
      disputeId: string;
      stableId: string;
    };

export type DisputeTransferResult = "done" | "declined" | "no_answer" | "nothing_to_do";
type MoveAnswer = Awaited<ReturnType<NonNullable<PaymentProvider["moveDisputeFunds"]>>>;

/** Moves per call: a recover takes at most two (the payment's transfer, then the rest from the stable's balance). */
const MAX_STEPS = 3;

/** "done" when money moved and the processor is now in step; otherwise how the last move ended. */
export async function syncDisputeTransfer(provider: PaymentProvider, disputeId: string): Promise<DisputeTransferResult> {
  let moved = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    const result = await moveOnce(provider, disputeId);
    if (result === "nothing_to_do") return moved ? "done" : result;
    if (result !== "done") return result;
    moved = true;
  }
  return "done"; // anything left is picked up by the schedule's next run
}

async function moveOnce(provider: PaymentProvider, disputeId: string): Promise<DisputeTransferResult> {
  if (!provider.moveDisputeFunds) return "nothing_to_do";
  const next = await rpc<NextMove>(supabase, "billing_dispute_transfer_next", { p_dispute: disputeId, p_provider: provider.name, p_test: !provider.live });
  if ("skipped" in next) return "nothing_to_do";
  const { transfer } = next;
  let answer: MoveAnswer;
  try {
    answer = await provider.moveDisputeFunds({
      direction: transfer.direction,
      merchantRef: next.merchantRef,
      paymentRef: next.paymentRef ?? "",
      amountCents: transfer.amount,
      idempotencyKey: transfer.id,
    });
  } catch {
    return "no_answer";
  }
  const done = await rpc<{ status: string; firstDecline: boolean }>(supabase, "billing_dispute_transfer_finish", {
    p_transfer: transfer.id,
    p_ok: answer.ok,
    p_ref: answer.ok ? answer.providerRef : null,
    p_message: answer.ok ? null : answer.message,
    // How much moved (the SQL refuses more than the move, or less than a cent). Left out = all of it.
    p_amount: answer.ok ? (answer.amountCents ?? null) : null,
  });
  if (done.status === "done") return "done";
  if (done.status !== "declined") return "nothing_to_do";
  if (done.firstDecline && !answer.ok) await tellAdmins(provider, transfer, answer.message);
  return "declined";
}

/** The first refusal while a dispute's money is stuck (later tries stay quiet until something has moved). */
async function tellAdmins(provider: PaymentProvider, transfer: { direction: "recover" | "return"; amount: number }, message: string) {
  const where = transfer.direction === "recover" ? `back from the stable's ${provider.label} account` : `to the stable's ${provider.label} account`;
  let why = message.slice(0, 160).trim();
  while (why.endsWith(".")) why = why.slice(0, -1).trimEnd();
  billingAlert(
    await billingAdmins(),
    "Dispute money not moved yet",
    `${money(transfer.amount)} for a disputed payment couldn't be moved ${where} yet${why ? ` (${why})` : ""}. Stayblz tries again every hour.`,
    "/admin/billing/payments",
    null,
  );
}
