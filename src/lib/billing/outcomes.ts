import { supabase } from "../supabase";
import { rpc } from "./errors";
import { billingAlert, billingFollow, money, stableStaff } from "./alerts";
import type { PayResult } from "./engine";
import { shortDay } from "../appTime";
import { deliverInvoiceReceipt } from "../invoiceEmail";
import { availabilityNotice, presentStableBalance } from "./payoutBalance";
import { forgetClaimGameStatus } from "../claimGameStatusCache";

/**
 * What happens after a payment, refund, dispute or payout changes state, whoever noticed first: the API call, the
 * schedule or the processor's webhook. All three call these, so people hear the same thing exactly once per change
 * (the SQL functions report a change only the first time).
 */

/** A payment went through (paid in full or in part). */
export async function announcePaid(result: PayResult) {
  const work = announcePaidNow(result);
  billingFollow(work);
  return work;
}

async function announcePaidNow(result: PayResult) {
  const { invoice, payment } = result;
  if (payment.status !== "succeeded") return;
  if (invoice.issuer === "stable" && invoice.stableId) {
    const staff = await stableStaff(invoice.stableId);
    const who = invoice.billTo?.name || "A client";
    void deliverInvoiceReceipt(result).catch(() => undefined);
    let timing = "";
    if (payment.channel !== "offline") {
      try {
        timing = availabilityNotice(await presentStableBalance(invoice.stableId), payment.channel);
      } catch {
        timing = availabilityNotice({ available: 0, pending: 0, availableOn: null, firstPayoutWaiting: null, processorBalanceKnown: false }, payment.channel);
      }
    }
    billingAlert(
      staff,
      result.paid ? "Invoice paid" : "Payment received",
      `${who} paid ${money(payment.amount)} on ${invoice.number}${payment.channel === "offline" ? " (recorded)" : payment.channel === "bank" ? " (bank payment cleared)" : ""}${timing ? `. ${timing}` : ""}`,
      `/workspace/billing/invoices/${invoice.id}?stable=${invoice.stableId}`,
      invoice.id,
    );
    if (payment.auto && invoice.accountId)
      billingAlert(
        [invoice.accountId],
        "Autopay paid a bill",
        `${money(payment.amount)} to ${invoice.stableName ?? "your stable"} for ${invoice.number}`,
        `/billing/invoices/${invoice.id}`,
        invoice.id,
      );
  }
}

/** A bank payment that was "processing" didn't clear. */
export async function bankFailed(result: PayResult) {
  if (result.payment.status !== "failed" || result.payment.channel !== "bank") return;
  const inv = result.invoice;
  if (inv.accountId && !result.payment.auto)
    billingAlert([inv.accountId], "Bank payment didn't clear", `${money(result.payment.amount)} for ${inv.number}: ${result.payment.failureMessage ?? "the bank returned it"}.`, inv.issuer === "stable" ? `/billing/invoices/${inv.id}` : "/billing", inv.id);
  if (inv.issuer === "stable" && inv.stableId) {
    const staff = await stableStaff(inv.stableId);
    billingAlert(staff, "A bank payment was returned", `${inv.billTo?.name || "A client"}'s ${money(result.payment.amount)} for ${inv.number} didn't clear. The invoice is due again.`, `/workspace/billing/invoices/${inv.id}?stable=${inv.stableId}`, inv.id);
  }
}

/** An automatic attempt (renewal, autopay) failed: schedule the retry or end the plan, and tell the payer. */
export async function afterFailure(invoiceId: string, code: string | null, auto: boolean) {
  if (!auto) return;
  const r = await rpc<{ skipped?: boolean; final?: boolean; invoice?: { accountId: string | null; kind: string; number: string; total: number; stableName: string | null; id: string; subscriptionId: string | null }; nextAttemptAt?: string | null }>(
    supabase,
    "billing_collect_failed",
    { p_invoice: invoiceId, p_code: code ?? "declined" },
  );
  if (r.skipped || !r.invoice?.accountId) return;
  forgetClaimGameStatus(r.invoice.accountId);
  const inv = r.invoice;
  const when = r.nextAttemptAt ? shortDay(r.nextAttemptAt) : null;
  // A bank check can't happen while nobody is there: say so, the person can pay it themselves.
  const check = code === "authentication_required" ? " Your bank wants you to confirm it: pay it yourself from Billing." : "";
  if (inv.kind === "subscription") {
    billingAlert(
      [inv.accountId!],
      r.final ? "Your plan has ended" : "Payment didn't go through",
      r.final
        ? `We couldn't charge ${money(inv.total)} after several tries, so the plan was cancelled. You can subscribe again any time.`
        : `We couldn't charge ${money(inv.total)} for your plan. We'll try again on ${when}.${check || " Update your card to keep access."}`,
      "/billing",
      inv.id,
    );
  } else {
    billingAlert(
      [inv.accountId!],
      "Autopay didn't go through",
      r.final
        ? `${inv.number} from ${inv.stableName ?? "your stable"} is still due. Pay it from Billing.`
        : `${inv.number} from ${inv.stableName ?? "your stable"}: we'll try again on ${when}.${check}`,
      `/billing/invoices/${inv.id}`,
      inv.id,
    );
  }
}

/** Any finished payment: the right alerts for how it ended. `auto` = an automatic attempt. */
export async function afterPayment(result: PayResult, auto: boolean) {
  if (result.payment.status === "succeeded") return announcePaid(result);
  if (result.payment.status === "failed") {
    await bankFailed(result);
    await afterFailure(result.invoice.id, result.payment.failureCode, auto);
  }
}

/** Active admins and superadmins (for Stayblz's own sales: disputes, returned refunds). */
export async function billingAdmins(): Promise<string[]> {
  const { data } = await supabase.from("accounts").select("id").in("platform_role", ["admin", "superadmin"]).eq("status", "active").limit(50);
  return (data ?? []).map((a) => a.id as string);
}

/** A chargeback opened, or its result came in. */
export async function announceDispute(r: {
  dispute: { status: string; amount: number; respondBy: string | null };
  opened: boolean;
  stableId: string | null;
  invoiceId: string;
  invoiceNumber: string | null;
}) {
  const { dispute } = r;
  const open = dispute.status === "needs_response" || dispute.status === "under_review";
  if (!r.opened && open) return; // only news: a new dispute, or how it ended
  const title = open ? "A payment was disputed" : dispute.status === "won" ? "Dispute won" : dispute.status === "lost" ? "Dispute lost" : "Dispute closed";
  const by = dispute.respondBy ? ` Reply by ${shortDay(dispute.respondBy)}.` : "";
  const body = open
    ? `The card holder disputed ${money(dispute.amount)} on ${r.invoiceNumber ?? "an invoice"}. The money is held until the card company decides.${by}`
    : dispute.status === "won"
      ? `${money(dispute.amount)} on ${r.invoiceNumber ?? "an invoice"} comes back to the balance.`
      : dispute.status === "lost"
        ? `${money(dispute.amount)} on ${r.invoiceNumber ?? "an invoice"} went back to the card holder.`
        : `The question about ${money(dispute.amount)} on ${r.invoiceNumber ?? "an invoice"} was closed.`;
  if (r.stableId) {
    billingAlert(await stableStaff(r.stableId), title, body, `/workspace/billing/invoices/${r.invoiceId}?stable=${r.stableId}`, r.invoiceId);
  } else {
    billingAlert(await billingAdmins(), title, body, "/admin/billing/payments", r.invoiceId);
  }
}
