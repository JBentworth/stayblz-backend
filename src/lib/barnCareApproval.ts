/**
 * Vet and farrier owner approval. A threshold of 0 leaves today's pass-through save.
 * Above the threshold, the bill waits for owner approval unless the barn records an emergency.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";
import { savePassThrough } from "./barnPassThrough";

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-care-approval", "[care-approval] tables are not available yet.");
  return true;
}

export async function loadCareThreshold(stableId: string) {
  const { data, error } = await supabase.from("barn_care_approval_settings").select("threshold_cents").eq("stable_id", stableId).maybeSingle();
  if (error && missing(error)) return 0;
  if (error) throw error;
  return Number(data?.threshold_cents ?? 0);
}

export async function saveCareThreshold(stableId: string, userId: string, thresholdCents: number, confirm: boolean) {
  if (confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the approval threshold before it is saved.");
  if (!Number.isInteger(thresholdCents) || thresholdCents < 0) throw new BillingError(400, "invalid_input", "Enter the approval amount.");
  const row = {
    stable_id: stableId,
    threshold_cents: thresholdCents,
    updated_by: userId,
    updated_at: new Date().toISOString(),
  };
  const existing = await supabase.from("barn_care_approval_settings").select("stable_id").eq("stable_id", stableId).maybeSingle();
  if (existing.error && missing(existing.error)) throw new BillingError(503, "care_approval_unavailable", "Care approvals aren't ready yet.");
  if (existing.error) throw existing.error;
  const saved = existing.data
    ? await supabase.from("barn_care_approval_settings").update(row).eq("stable_id", stableId)
    : await supabase.from("barn_care_approval_settings").insert(row);
  if (saved.error) {
    if (missing(saved.error)) throw new BillingError(503, "care_approval_unavailable", "Care approvals aren't ready yet.");
    throw saved.error;
  }
  return { thresholdCents };
}

export function needsCareApproval(category: string, costCents: number, thresholdCents: number) {
  if (thresholdCents <= 0) return false;
  if (category !== "vet" && category !== "farrier") return false;
  return costCents > thresholdCents;
}

export async function holdOrSaveCareBill(input: {
  stableId: string;
  userId: string;
  horseId: string | null;
  horseName: string;
  category: string;
  description: string;
  costCents: number;
  markupBps: number;
  emergency?: boolean;
  emergencyReason?: string;
  receipt?: { fileName: string; contentType: string; bytes: Buffer } | null;
}) {
  const threshold = await loadCareThreshold(input.stableId);
  if (input.emergency === true && needsCareApproval(input.category, input.costCents, threshold) && !String(input.emergencyReason ?? "").trim()) {
    throw new BillingError(400, "invalid_input", "Write why this was an emergency.");
  }
  if (!needsCareApproval(input.category, input.costCents, threshold) || input.emergency === true) {
    const saved = await savePassThrough(input);
    if (input.emergency === true && needsCareApproval(input.category, input.costCents, threshold)) {
      const reason = String(input.emergencyReason ?? "").trim();
      await supabase.from("barn_care_approvals").insert({
        stable_id: input.stableId,
        horse_id: input.horseId,
        horse_name: input.horseName.slice(0, 120),
        category: input.category === "farrier" ? "farrier" : "vet",
        description: input.description.slice(0, 200),
        cost_cents: input.costCents,
        markup_bps: input.markupBps || 0,
        status: "emergency",
        charge_id: saved.chargeId,
        emergency_reason: reason.slice(0, 200),
        created_by: input.userId,
        decided_by: input.userId,
        decided_at: new Date().toISOString(),
      });
    }
    return { ...saved, held: false, approvalId: null as string | null };
  }
  const held = await supabase.from("barn_care_approvals").insert({
    stable_id: input.stableId,
    horse_id: input.horseId,
    horse_name: input.horseName.slice(0, 120),
    category: input.category === "farrier" ? "farrier" : "vet",
    description: input.description.slice(0, 200),
    cost_cents: input.costCents,
    markup_bps: input.markupBps || 0,
    status: "pending",
    created_by: input.userId,
  }).select("id").single();
  if (held.error) {
    if (missing(held.error)) throw new BillingError(503, "care_approval_unavailable", "Care approvals aren't ready yet.");
    throw held.error;
  }
  return { chargeId: null as string | null, amountCents: input.costCents, markupBps: input.markupBps || 0, held: true, approvalId: String(held.data.id) };
}

export async function listCareApprovals(stableId: string) {
  const { data, error } = await supabase.from("barn_care_approvals").select("*").eq("stable_id", stableId).order("created_at", { ascending: false }).limit(50);
  if (error && missing(error)) return [];
  if (error) throw error;
  return (data ?? []).map((row) => ({
    id: String(row.id),
    horseName: String(row.horse_name ?? ""),
    category: String(row.category),
    description: String(row.description),
    costCents: Number(row.cost_cents),
    status: String(row.status),
    emergencyReason: String(row.emergency_reason ?? ""),
    chargeId: row.charge_id ? String(row.charge_id) : null,
  }));
}

export async function approveCareBill(stableId: string, userId: string, approvalId: string, confirm: boolean) {
  if (confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the owner approval before the bill is saved.");
  const { data, error } = await supabase.from("barn_care_approvals").select("*").eq("id", approvalId).eq("stable_id", stableId).maybeSingle();
  if (error && missing(error)) throw new BillingError(503, "care_approval_unavailable", "Care approvals aren't ready yet.");
  if (error) throw error;
  if (!data) throw new BillingError(404, "not_found", "That approval wasn't found.");
  if (data.status !== "pending") throw new BillingError(409, "already_decided", "That bill is already decided.");
  const saved = await savePassThrough({
    stableId,
    userId,
    horseId: data.horse_id ? String(data.horse_id) : null,
    horseName: String(data.horse_name ?? ""),
    category: String(data.category),
    description: String(data.description),
    costCents: Number(data.cost_cents),
    markupBps: Number(data.markup_bps) || 0,
  });
  const marked = await supabase.from("barn_care_approvals").update({
    status: "approved",
    charge_id: saved.chargeId,
    decided_by: userId,
    decided_at: new Date().toISOString(),
  }).eq("id", approvalId).eq("stable_id", stableId).eq("status", "pending");
  if (marked.error) throw marked.error;
  return { ...saved, approvalId, held: false };
}
