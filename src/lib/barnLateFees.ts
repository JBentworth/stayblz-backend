/**
 * Late fees for barn invoices. Flat or percent, after grace days.
 * A fee is its own invoice line, never a card surcharge.
 * The owner can put it on its own invoice or on the client's next draft invoice.
 * Applying a fee always waits for owner approval, including when a standing rule is saved.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError, rpc } from "./billing/errors";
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

type SavedLine = {
  category: string;
  description: string;
  quantity: number;
  unitCents: number;
  taxable: boolean;
  horseId?: string | null;
  horseName?: string | null;
};

async function draftLines(invoiceId: string): Promise<SavedLine[]> {
  const { data } = await supabase
    .from("billing_invoice_lines")
    .select("category,description,quantity,unit_cents,horse_id,horse_name")
    .eq("invoice_id", invoiceId)
    .order("position");
  return (data ?? []).map((line) => ({
    category: String(line.category || "other") === "late_fee" ? "other" : String(line.category || "other"),
    description: String(line.description || "Charge"),
    quantity: Number(line.quantity) || 1,
    unitCents: Number(line.unit_cents) || 0,
    taxable: false,
    horseId: line.horse_id ? String(line.horse_id) : null,
    horseName: line.horse_name ? String(line.horse_name) : null,
  }));
}

async function openDraftForClient(stableId: string, clientId: string) {
  const { data } = await supabase
    .from("billing_invoices")
    .select("id,memo,due_on")
    .eq("stable_id", stableId)
    .eq("client_id", clientId)
    .eq("status", "draft")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data;
}

export async function applyLateFees(stableId: string, userId: string, approved: boolean, placement: "separate" | "next_invoice" = "separate") {
  const preview = await previewLateFees(stableId);
  if (!approved) {
    throw new BillingError(400, "confirm_required", "Approve the late fees before they are applied.");
  }
  const created = [];
  for (const row of preview.rows) {
    if (!row.clientId) continue;
    const feeLine: SavedLine = {
      category: "other",
      description: row.label.slice(0, 200),
      quantity: 1,
      unitCents: row.amountCents,
      taxable: false,
    };
    const draft = placement === "next_invoice" ? await openDraftForClient(stableId, row.clientId) : null;
    const existing = draft?.id ? await draftLines(String(draft.id)) : [];
    const invoice = await rpc<{ id?: string }>(supabase, "billing_invoice_save", {
      p_stable: stableId,
      p_actor: userId,
      p_invoice: draft?.id ?? null,
      p_client: row.clientId,
      p_lines: [...existing, feeLine],
      p_memo: draft?.memo || `${row.label}. This is a late fee, not a card surcharge.`,
      p_due_on: draft?.due_on ?? null,
      p_tax_bps: 0,
      p_allow_card: true,
      p_allow_bank: true,
    });
    if (!invoice?.id) continue;
    await supabase.from("billing_invoice_lines").update({ category: "late_fee" }).eq("invoice_id", invoice.id).eq("description", feeLine.description);
    await supabase.from("barn_late_fee_applied").insert({
      invoice_id: row.invoiceId,
      stable_id: stableId,
      fee_invoice_id: invoice.id,
      amount_cents: row.amountCents,
    });
    created.push({ invoiceId: row.invoiceId, feeInvoiceId: String(invoice.id), amountCents: row.amountCents, placement });
  }
  return { created, placement };
}

export function lateFeeExplanation(rule: { kind: string; amount_cents?: number | null; percent_bps?: number | null; grace_days?: number | null; standing_rule?: boolean | null } | null) {
  if (!rule) return "No late fee is saved. A late fee can be a flat amount or a percent, after grace days. It shows as its own invoice line. It is not a card surcharge.";
  const amount = rule.kind === "percent" ? `${Number(rule.percent_bps) / 100}%` : money(Number(rule.amount_cents));
  return `Late fee: ${amount} after ${rule.grace_days || 0} grace days. It appears as its own line, either on its own invoice or on the next draft invoice. Each fee waits for your approval.`;
}
