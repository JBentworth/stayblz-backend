import { supabase } from "../supabase";
import type { PaymentProvider, ProviderEvent } from "./provider";
import { rpc } from "./errors";
import { finishPayment } from "./engine";
import { afterPayment, announceDispute, billingAdmins } from "./outcomes";
import { syncDisputeTransfer } from "./disputeTransfers";
import { billingAlert, money, stableStaff } from "./alerts";
import { isUuid } from "./input";

/**
 * Processor webhook events → Stayblz's books. Every handler is safe to run twice with the same event (the SQL
 * functions only act on a change), events can arrive in any order, and an event about a row Stayblz doesn't have is
 * "ignored" (answered 200 so the processor stops retrying). A thrown error → the processor retries later.
 */
export async function handleProviderEvent(provider: PaymentProvider, event: ProviderEvent): Promise<{ status: "processed" | "ignored"; note: string }> {
  switch (event.kind) {
    case "payment": {
      // Prefer our id from the processor's metadata; fall back to the processor's reference.
      let query = supabase.from("billing_payments").select("id,provider,auto,status").eq("provider", provider.name);
      query = event.paymentId && isUuid(event.paymentId) ? query.eq("id", event.paymentId) : query.eq("provider_ref", event.providerRef);
      const { data: pay, error } = await query.maybeSingle();
      if (error) throw error;
      if (!pay) return { status: "ignored", note: "unknown payment" };
      if (pay.status === "succeeded") return { status: "ignored", note: "already finished" };
      // A failure we recorded can still be followed by a processor success. Finish applies only the remaining balance.
      if (pay.status === "failed" && event.outcome.status !== "succeeded") return { status: "ignored", note: "already finished" };
      const result = await finishPayment(pay.id as string, event.outcome);
      if (result.payment.status !== "pending") await afterPayment(result, pay.auto === true);
      return { status: "processed", note: `payment ${result.payment.status}` };
    }
    case "refund": {
      const r = await rpc<{ skipped?: string; returned?: boolean; refund?: { amount_cents: number }; stableId?: string | null; invoiceId?: string }>(
        supabase,
        "billing_refund_update",
        { p_provider: provider.name, p_ref: event.providerRef, p_ok: event.ok, p_message: event.message },
      );
      if (r.skipped) return { status: "ignored", note: r.skipped };
      if (r.returned && r.refund) {
        const who = r.stableId ? await stableStaff(r.stableId) : await billingAdmins();
        const link = r.stableId ? `/workspace/billing/invoices/${r.invoiceId}?stable=${r.stableId}` : "/admin/billing/payments";
        billingAlert(who, "A refund came back", `A refund of ${money(r.refund.amount_cents)} couldn't reach the card or bank, so the money is back on the balance. Contact the client.`, link, r.invoiceId ?? null);
      }
      return { status: "processed", note: r.returned ? "refund returned" : "refund updated" };
    }
    case "dispute": {
      const r = await rpc<{ skipped?: string; dispute: { id: string; status: string; amount: number; respondBy: string | null }; opened: boolean; stableId: string | null; invoiceId: string; invoiceNumber: string | null }>(
        supabase,
        "billing_dispute_update",
        {
          p_provider: provider.name,
          p_payment_ref: event.paymentRef,
          p_dispute_ref: event.disputeRef,
          p_status: event.status,
          p_reason: event.reason,
          p_amount: event.amountCents,
          p_fee: event.feeCents,
          p_respond_by: event.respondBy,
          p_funds_withdrawn: event.fundsWithdrawn,
          p_funds_returned: event.fundsReturned,
          p_fee_returned: event.feeReturned,
        },
      );
      if (r.skipped) return { status: "ignored", note: r.skipped };
      await announceDispute(r);
      // A stable's dispute, with a processor that took the money from Stayblz's balance: move it from the stable's
      // processor account too. Never fails the webhook (a resend would repeat the alerts above): a move that doesn't go
      // through now is kept, and the schedule finishes it.
      if (r.stableId && provider.moveDisputeFunds) await syncDisputeTransfer(provider, r.dispute.id).catch(() => undefined);
      return { status: "processed", note: `dispute ${r.dispute.status}` };
    }
    case "merchant": {
      const r = await rpc<{ skipped?: string; stableId?: string; changed?: boolean; chargesEnabled?: boolean }>(supabase, "billing_merchant_status", {
        p_provider: provider.name,
        p_account_ref: event.accountRef,
        p_charges: event.state.chargesEnabled,
        p_payouts: event.state.payoutsEnabled,
        p_requirements: event.state.requirements.slice(0, 20).map((x) => String(x).slice(0, 200)),
        p_payout: event.state.payout ? { bankName: String(event.state.payout.bankName).slice(0, 80), last4: String(event.state.payout.last4).slice(-4) } : null,
      });
      if (r.skipped) return { status: "ignored", note: r.skipped };
      if (r.changed && r.stableId)
        billingAlert(
          await stableStaff(r.stableId),
          r.chargesEnabled ? "Payments are switched on" : "Payments are paused",
          r.chargesEnabled
            ? "Your stable can now take card and bank payments through Stayblz."
            : "The payment processor needs more details before your stable can take card and bank payments again. Open Barn office → Settings.",
          `/workspace/billing/settings?stable=${r.stableId}`,
          null,
        );
      return { status: "processed", note: "merchant updated" };
    }
    case "payout": {
      const r = await rpc<{ skipped?: string; returned?: boolean; already?: boolean; payout?: { stable_id: string; amount_cents: number; status: string } }>(supabase, "billing_payout_update", {
        p_provider: provider.name,
        p_ref: event.providerRef,
        p_status: event.status,
        p_message: event.message,
      });
      if (r.skipped) return { status: "ignored", note: r.skipped };
      // Failed now: either a sent payout the bank returned, or a pending one that failed.
      if (r.payout && (r.returned || (!r.already && r.payout.status === "failed")))
        billingAlert(
          await stableStaff(r.payout.stable_id),
          "A payout came back",
          `${money(r.payout.amount_cents)} couldn't be paid into your bank, so it's back on your balance. Check the payout bank in Barn office → Settings.`,
          `/workspace/billing/payouts?stable=${r.payout.stable_id}`,
          null,
        );
      return { status: "processed", note: r.returned ? "payout returned" : "payout updated" };
    }
    default:
      return { status: "ignored", note: `not used: ${String((event as { type?: string }).type ?? "").slice(0, 60)}` };
  }
}
