/**
 * Late fees for barn invoices. Flat or percent, after grace days.
 * A fee is its own invoice line on a separate late-fee invoice, never a card surcharge.
 * Applying a fee waits for owner approval unless a standing rule was already approved.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";
import { denverToday, daysOverdue, money } from "./collectionsMath";

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-late-fees", "[late-fees] tables are not available yet.");
  return true;
}

export function feeCents(balanceCents: number, rule: { kind: string; amount_cents?: number | null; percent_bps?: number | null }) {
  if (rule.kind === "percent") return Math.round(balanceCents * Number(rule.percent_bps || 0) / 10000);
  return Number(rule.amount_cents || 0);
}

export async function loadLateFeeRule(stableId: string) {
  const { data, error } = await supabase.from("barn_late_fee_rules").select("*").eq("stable_id", stableId).maybeSingle();
  if (error && missing(error)) return null;
  if (error) throw error;
  return data;
}

export async function saveLateFeeRule(stableId: string, userId: string, input: { kind: string; amountCents?: number | null; percentBps?: number | null; graceDays: number; standingRule: boolean }) {
  if (input.kind !== "flat" && input.kind !== "percent") throw new BillingError(400, "invalid_input", "Choose a flat fee or a percent.");
  if (input.kind === "flat" && (!Number.isInteger(input.amountCents) || Number(input.amountCents) < 1)) throw new BillingError(400, "invalid_input", "Enter the flat late fee.");
  if (input.kind === "percent" && (!Number.isInteger(input.percentBps) || Number(input.percentBps) < 1)) throw new BillingError(400, "invalid_input", "Enter the late-fee percent.");
  const row = {
    stable_id: stableId,
    kind: input.kind,
    amount_cents: input.kind === "flat" ? input.amountCents : null,
    percent_bps: input.kind === "percent" ? input.percentBps : null,
    grace_days: Math.max(0, Math.min(90, input.graceDays || 0)),
    standing_rule: input.standingRule === true,
    updated_by: userId,
    updated_at: new Date().toISOString(),
  };
  const existing = await loadLateFeeRule(stableId);
  const saved = existing
    ? await supabase.from("barn_late_fee_rules").update(row).eq("stable_id", stableId)
    : await supabase.from("barn_late_fee_rules").insert(row);
  if (saved.error) {
    if (missing(saved.error)) throw new BillingError(503, "late_fees_unavailable", "Late fees aren't ready yet.");
    throw saved.error;
  }
  return row;
}

export async function previewLateFees(stableId: string, today = denverToday()) {
  const rule = await loadLateFeeRule(stableId);
  if (!rule) throw new BillingError(409, "late_fee_missing", "Save a late-fee rule first.");
  const { data: invoices } = await supabase.from("billing_invoices").select("id,number,client_id,total_cents,amount_paid_cents,due_on,bill_to,status").eq("stable_id", stableId).eq("status", "open");
  const { data: applied } = await supabase.from("barn_late_fee_applied").select("invoice_id").eq("stable_id", stableId);
  const done = new Set((applied ?? []).map((row) => String(row.invoice_id)));
  const rows = [];
  for (const invoice of invoices ?? []) {
    if (done.has(String(invoice.id))) continue;
    const dueOn = invoice.due_on ? String(invoice.due_on).slice(0, 10) : "";
    const late = daysOverdue(dueOn, today);
    if (late <= Number(rule.grace_days || 0)) continue;
    const balance = Number(invoice.total_cents) - Number(invoice.amount_paid_cents);
    const amount = feeCents(balance, rule);
    if (amount < 1) continue;
    rows.push({
      invoiceId: String(invoice.id),
      number: String(invoice.number || ""),
      clientId: invoice.client_id ? String(invoice.client_id) : null,
      clientName: String((invoice.bill_to as { name?: string } | null)?.name ?? "Client"),
      lateDays: late,
      amountCents: amount,
      label: `Late fee for invoice ${invoice.number}`,
    });
  }
  return { rule, rows, standingRule: rule.standing_rule === true };
}

export async function applyLateFees(stableId: string, userId: string, approved: boolean) {
  const preview = await previewLateFees(stableId);
  if (!approved && preview.standingRule !== true) {
    throw new BillingError(400, "confirm_required", "Approve the late fees, or save a standing rule first.");
  }
  const created = [];
  for (const row of preview.rows) {
    const invoice = await supabase.from("billing_invoices").insert({
      issuer: "stable",
      stable_id: stableId,
      kind: "stable",
      client_id: row.clientId,
      bill_to: { name: row.clientName },
      status: "open",
      number: `LF-${row.number}`.slice(0, 40),
      subtotal_cents: row.amountCents,
      total_cents: row.amountCents,
      amount_paid_cents: 0,
      memo: `${row.label}. This is a late fee, not a card surcharge.`,
      created_by: userId,
    }).select("id").single();
    if (!invoice.data?.id) continue;
    await supabase.from("billing_invoice_lines").insert({
      invoice_id: invoice.data.id,
      position: 0,
      category: "late_fee",
      description: row.label.slice(0, 200),
      quantity: 1,
      unit_cents: row.amountCents,
      amount_cents: row.amountCents,
    });
    await supabase.from("barn_late_fee_applied").insert({
      invoice_id: row.invoiceId,
      stable_id: stableId,
      fee_invoice_id: invoice.data.id,
      amount_cents: row.amountCents,
    });
    created.push({ invoiceId: row.invoiceId, feeInvoiceId: String(invoice.data.id), amountCents: row.amountCents });
  }
  return { created };
}

export function lateFeeExplanation(rule: { kind: string; amount_cents?: number | null; percent_bps?: number | null; grace_days?: number | null; standing_rule?: boolean | null } | null) {
  if (!rule) return "No late fee is saved. A late fee can be a flat amount or a percent, after grace days. It shows as its own invoice line. It is not a card surcharge.";
  const amount = rule.kind === "percent" ? `${Number(rule.percent_bps) / 100}%` : money(Number(rule.amount_cents));
  return `Late fee: ${amount} after ${rule.grace_days || 0} grace days. It appears as its own line. ${rule.standing_rule ? "The standing rule is approved." : "Each fee waits for your approval."}`;
}
