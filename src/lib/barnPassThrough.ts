/**
 * Vet, farrier, and shipping pass-through charges. The receipt stays on the charge.
 * Markup is optional. Owner shares are applied later when owners are billed.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";
import { denverToday, money } from "./collectionsMath";

const TYPES = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-passthrough", "[pass-through] receipt table is not available yet.");
  return true;
}

export function categoryFromBill(text: string) {
  const folded = text.toLowerCase();
  if (/\bfarrier|shoe/.test(folded)) return "farrier";
  if (/\bship|transport|van\b/.test(folded)) return "transport";
  return "vet";
}

export function parseBillText(text: string, horses: { id: string; name: string }[]) {
  const lines: { horseId: string | null; horseName: string; description: string; costCents: number }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const amount = raw.match(/\$\s*(\d+(?:\.\d{1,2})?)/);
    if (!amount) continue;
    const horse = horses.find((item) => raw.toLowerCase().includes(item.name.toLowerCase()));
    lines.push({
      horseId: horse?.id ?? null,
      horseName: horse?.name ?? "",
      description: raw.replace(/\$\s*\d+(?:\.\d{1,2})?/, "").trim().slice(0, 200) || "Pass-through charge",
      costCents: Math.round(Number(amount[1]) * 100),
    });
  }
  return lines;
}

export function withMarkup(costCents: number, markupBps: number) {
  const bps = Number.isInteger(markupBps) ? Math.max(0, Math.min(10000, markupBps)) : 0;
  return Math.round(costCents * (10000 + bps) / 10000);
}

export async function savePassThrough(input: {
  stableId: string;
  userId: string;
  horseId: string | null;
  horseName: string;
  category: string;
  description: string;
  costCents: number;
  markupBps: number;
  serviceOn?: string;
  receipt?: { fileName: string; contentType: string; bytes: Buffer } | null;
}) {
  if (!Number.isInteger(input.costCents) || input.costCents < 1) throw new BillingError(400, "invalid_input", "Enter the bill amount.");
  const category = ["vet", "farrier", "transport"].includes(input.category) ? input.category : "vet";
  const unit = withMarkup(input.costCents, input.markupBps);
  const inserted = await supabase.from("billing_charges").insert({
    stable_id: input.stableId,
    horse_id: input.horseId,
    horse_name: input.horseName.slice(0, 120),
    category,
    description: input.description.slice(0, 200),
    quantity: 1,
    unit_cents: unit,
    amount_cents: unit,
    cost_cents: input.costCents,
    markup_bps: Math.max(0, input.markupBps || 0),
    service_on: input.serviceOn || denverToday(),
    status: "unbilled",
    created_by: input.userId,
  }).select("id").single();
  if (inserted.error) throw inserted.error;
  if (input.receipt) {
    if (!TYPES.has(input.receipt.contentType)) throw new BillingError(400, "file_type", "Attach a JPG, PNG, WebP, or PDF receipt.");
    if (input.receipt.bytes.length > 2 * 1024 * 1024) throw new BillingError(400, "file_size", "The receipt must be 2 MB or smaller.");
    const saved = await supabase.from("billing_charge_receipts").insert({
      charge_id: inserted.data.id,
      stable_id: input.stableId,
      file_name: input.receipt.fileName.slice(0, 180),
      content_type: input.receipt.contentType,
      bytes_base64: input.receipt.bytes.toString("base64"),
    });
    if (saved.error) {
      if (missing(saved.error)) throw new BillingError(503, "passthrough_unavailable", "Receipts aren't ready yet.");
      throw saved.error;
    }
  }
  return { chargeId: String(inserted.data.id), amountCents: unit, markupBps: input.markupBps || 0 };
}

export async function readReceipt(stableId: string, chargeId: string) {
  const { data, error } = await supabase.from("billing_charge_receipts").select("file_name,content_type,bytes_base64").eq("charge_id", chargeId).eq("stable_id", stableId).maybeSingle();
  if (error) {
    if (missing(error)) throw new BillingError(404, "not_found", "That receipt wasn't found.");
    throw error;
  }
  if (!data) throw new BillingError(404, "not_found", "That receipt wasn't found.");
  return { fileName: String(data.file_name), contentType: String(data.content_type), bytes: Buffer.from(String(data.bytes_base64), "base64") };
}

export function passThroughSummary(lines: { horseName: string; description: string; costCents: number }[], markupBps: number) {
  return lines.map((line) => `${line.horseName || "Barn"}: ${line.description} ${money(withMarkup(line.costCents, markupBps))}`).join("\n");
}
