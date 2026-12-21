import { supabase } from "../supabase";
import { rpc } from "./errors";
import { billingAlert, money, stableStaff } from "./alerts";
import type { PayResult } from "./engine";
import { payoutDate } from "./availability";
import { payoutDay, shortDay } from "../appTime";

/**
 * What happens after a payment, refund, dispute or payout changes state, whoever noticed first: the API call, the
 * schedule or the processor's webhook. All three call these, so people hear the same thing exactly once per change
 * (the SQL functions report a change only the first time).
 */

/** A payment went through (paid in full or in part). */
export async function announcePaid(result: PayResult) {
  const { invoice, payment } = result;
  if (payment.status !== "succeeded") return;
  if (invoice.issuer === "stable" && invoice.stableId) {
    const staff = await stableStaff(invoice.stableId);
    const who = invoice.billTo?.name || "A client";
    // With a real processor: the day this money can be paid out, if it says so right away.
    const ready = payment.channel !== "offline" && payment.availablePending ? await payoutDate(payment.id) : null;
    billingAlert(
      staff,
      result.paid ? "Invoice paid" : "Payment received",
      `${who} paid ${money(payment.amount)} on ${invoice.number}${payment.channel === "offline" ? " (recorded)" : payment.channel === "bank" ? " (bank payment cleared)" : ""}${ready ? `. Ready to pay out on ${payoutDay(ready)}.` : ""}`,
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

/** Why a saved bank account couldn't even be tried (the balance check before a bank payment, or an earlier bounce). */
export const BANK_PROBLEMS = new Set(["account_closed", "bank_blocked", "balance_unavailable", "method_blocked", "debit_not_authorized", "bank_declined"]);

/** An automatic attempt (renewal, autopay) failed: schedule the retry or end the plan, and tell the payer. */
export async function afterFailure(invoiceId: string, code: string | null, auto: boolean) {
  if (!auto) return;
  const r = await rpc<{ skipped?: boolean; final?: boolean; invoice?: { accountId: string | null; kind: string; number: string; total: number; stableName: string | null; id: string; subscriptionId: string | null }; nextAttemptAt?: string | null }>(
    supabase,
    "billing_collect_failed",
    { p_invoice: invoiceId, p_code: code ?? "declined" },
  );
  if (r.skipped || !r.invoice?.accountId) return;
  const inv = r.invoice;
  const when = r.nextAttemptAt ? shortDay(r.nextAttemptAt) : null;
  // What the person can do about it, when there's something particular.
  const check =
    code === "authentication_required"
      ? " Your bank wants you to confirm it: pay it yourself from Billing."
      : code && BANK_PROBLEMS.has(code)
        ? " Your bank account can't be used for it: add a card, or connect a working bank account, in Billing."
        : code === "insufficient_funds"
          ? " There wasn't enough money: add some, or use another card, before then."
          : "";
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

/** What a dispute did to one of Stayblz's own sales (SQL billing_disputed_sale). */
export interface DisputedSale {
  kind?: "plan" | "purchase";
  /** The plan, or what was left of the featured days, ended. */
  ended?: boolean;
  plan?: string | null;
  /** The plan stays on until then, and won't renew. */
  until?: string | null;
}

/** A chargeback opened, or its result came in. */
export async function announceDispute(r: {
  dispute: { status: string; amount: number; respondBy: string | null };
  opened: boolean;
  changed?: boolean;
  stableId: string | null;
  accountId?: string | null;
  invoiceId: string;
  invoiceNumber: string | null;
  sale?: DisputedSale;
}) {
  const { dispute } = r;
  const open = dispute.status === "needs_response" || dispute.status === "under_review";
  if (!r.opened && (open || r.changed === false)) return; // only news: a new dispute, or how it ended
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
    const fee = open ? " Stayblz pays the dispute fee." : "";
    billingAlert(await stableStaff(r.stableId), title, body + fee, `/workspace/billing/invoices/${r.invoiceId}?stable=${r.stableId}`, r.invoiceId);
    return;
  }
  const blocked = open || dispute.status === "lost" ? " They can't buy from Stayblz until an admin allows it (Billing, Blocked from buying)." : "";
  billingAlert(await billingAdmins(), title, body + blocked, "/admin/billing/payments", r.invoiceId);
  if (!r.accountId) return;
  // Settled, but another of their payments may still be disputed: then they still can't buy.
  const blockedStill = open || dispute.status === "lost" || (await rpc<boolean>(supabase, "billing_buying_blocked", { p_account: r.accountId }).catch(() => true));
  tellBuyer(r.accountId, { ...dispute, open, blockedStill }, r.sale ?? {}, r.invoiceNumber, r.invoiceId);
}

/** The person whose payment to Stayblz was disputed: what happens to what they bought, and how to fix it. */
function tellBuyer(accountId: string, dispute: { status: string; amount: number; open: boolean; blockedStill: boolean }, sale: DisputedSale, number: string | null, invoiceId: string) {
  const what = `${money(dispute.amount)}${number ? ` for ${number}` : ""}`;
  const plan = sale.plan ?? "Your plan";
  const effect = sale.ended
    ? sale.kind === "purchase"
      ? " The rest of your featured days has ended."
      : ` ${plan} has ended.`
    : sale.until
      ? ` ${plan} stays on until ${shortDay(sale.until)} and won't renew.`
      : "";
  if (dispute.open)
    billingAlert(
      [accountId],
      "Your payment was disputed",
      `Your payment of ${what} was disputed with the bank or card company.${effect} You can't buy from Stayblz until it's settled. If this is a mistake, contact Stayblz support.`,
      "/billing",
      invoiceId,
    );
  else if (dispute.status === "lost")
    billingAlert([accountId], "Your disputed payment was returned", `${what} went back to you.${effect} To buy from Stayblz again, contact Stayblz support.`, "/billing", invoiceId);
  else {
    const next = dispute.blockedStill
      ? "To buy from Stayblz again, contact Stayblz support."
      : "You can buy from Stayblz again. If your plan is set to end, you can keep it in Billing.";
    billingAlert([accountId], "Your dispute is settled", `The dispute about ${what} is closed. ${next}`, "/billing", invoiceId);
  }
}
