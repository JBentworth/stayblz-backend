import { supabase } from "../supabase";
import { BillingError } from "./errors";

export interface InvoiceEditPayment {
  status?: string;
  dispute?: { status?: string } | null;
}

export interface InvoiceEditView {
  status?: string;
  paid?: number;
  inFlight?: boolean;
  payments?: InvoiceEditPayment[];
  displayStatus?: string;
}

const REASONS = {
  schema: "Editing a sent invoice isn't available until the database update is applied.",
  paid: "This invoice is paid, so it can't be edited.",
  cancelled: "This invoice was cancelled, so it can't be edited.",
  writtenOff: "This invoice was written off, so it can't be edited.",
  payment: "This invoice has a payment, so it can't be edited.",
  inProgress: "A payment for this invoice is in progress, so it can't be edited.",
  disputed: "This invoice is disputed, so it can't be edited.",
  other: "This invoice can't be edited.",
} as const;

let editReady: boolean | null = null;

/** For tests: forget a cached ready result so a missing-function check can run again. */
export function resetInvoiceEditReadyForTests() {
  if (process.env.NODE_ENV !== "test") return;
  editReady = null;
}

function functionMissing(error: unknown) {
  const message = String((error as { message?: string } | null)?.message ?? "");
  const code = String((error as { code?: string } | null)?.code ?? "");
  return ["PGRST202", "PGRST205", "42883"].includes(code) || (/billing_invoice_edit/.test(message) && /does not exist|Could not find/i.test(message));
}

function functionPresent(error: unknown) {
  if (!error) return true;
  const message = String((error as { message?: string } | null)?.message ?? "");
  return /invoice_not_found|invalid_lines|updated_at_required|invoice_changed/.test(message);
}

/** True once billing_invoice_edit exists. A missing function is not cached, so applying the migration is enough without a restart. */
export async function invoiceEditReady(): Promise<boolean> {
  if (editReady === true) return true;
  const { error } = await supabase.rpc("billing_invoice_edit", {
    p_stable: "00000000-0000-4000-8000-000000000000",
    p_actor: "00000000-0000-4000-8000-000000000000",
    p_invoice: "00000000-0000-4000-8000-000000000000",
    p_lines: [],
    p_memo: "",
    p_due_on: null,
    p_updated_at: null,
  });
  if (functionPresent(error) && !functionMissing(error)) {
    editReady = true;
    return true;
  }
  return false;
}

export function invoiceEditState(invoice: InvoiceEditView, schemaReady: boolean): { canEdit: boolean; editBlockedReason: string | null } {
  if (invoice.status === "draft") return { canEdit: true, editBlockedReason: null };
  if (!schemaReady) return { canEdit: false, editBlockedReason: REASONS.schema };
  const payments = Array.isArray(invoice.payments) ? invoice.payments : [];
  const disputed =
    invoice.displayStatus === "Disputed" ||
    payments.some((p) => p.dispute && (p.dispute.status === "needs_response" || p.dispute.status === "under_review"));
  if (disputed) return { canEdit: false, editBlockedReason: REASONS.disputed };
  if (invoice.inFlight || payments.some((p) => p.status === "pending" || p.status === "processing")) {
    return { canEdit: false, editBlockedReason: REASONS.inProgress };
  }
  if ((invoice.paid ?? 0) > 0 || payments.some((p) => p.status === "succeeded")) {
    return { canEdit: false, editBlockedReason: REASONS.payment };
  }
  if (invoice.status === "paid") return { canEdit: false, editBlockedReason: REASONS.paid };
  if (invoice.status === "void") return { canEdit: false, editBlockedReason: REASONS.cancelled };
  if (invoice.status === "uncollectible") return { canEdit: false, editBlockedReason: REASONS.writtenOff };
  if (invoice.status === "open") return { canEdit: true, editBlockedReason: null };
  return { canEdit: false, editBlockedReason: REASONS.other };
}

export function requireInvoiceEditConfirm(body: Record<string, unknown>) {
  if (body.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm that you want to change this sent invoice.");
}

export function expectedUpdatedAt(body: Record<string, unknown>) {
  const value = body.updatedAt ?? body.expectedUpdatedAt;
  if (typeof value !== "string" || !value.trim()) {
    throw new BillingError(400, "updated_at_required", "Reload the invoice and try again so this edit does not overwrite someone else's change.");
  }
  return value;
}

export function schemaPendingEdit() {
  return new BillingError(503, "schema_pending", REASONS.schema);
}

/** Current unpaid balance, used so a payment started after an edit cannot charge the old quote. */
export async function currentInvoiceDue(invoiceId: string): Promise<number | null> {
  const { data } = await supabase.from("billing_invoices").select("status,total_cents,amount_paid_cents").eq("id", invoiceId).maybeSingle();
  if (!data || data.status !== "open") return null;
  return Math.max(0, Number(data.total_cents) - Number(data.amount_paid_cents));
}
