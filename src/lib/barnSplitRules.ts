/** Charge-type split rules and dated owner-share changes. */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";

const CATEGORIES = new Set(["training", "board", "vet", "farrier", "transport", "race_fees", "jockey", "supplies", "breeding", "sale", "other", "credit"]);

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-split-rules", "[split-rules] tables are not available yet.");
  return true;
}

export async function listSplitRules(stableId: string) {
  const { data, error } = await supabase.from("barn_charge_split_rules").select("category,mode,client_id").eq("stable_id", stableId).order("category");
  if (error && missing(error)) return [];
  if (error) throw error;
  return (data ?? []).map((row) => ({ category: String(row.category), mode: String(row.mode), clientId: row.client_id ? String(row.client_id) : null }));
}

export async function saveSplitRule(stableId: string, userId: string, input: { category: string; mode: string; clientId: string | null; confirm: boolean }) {
  if (input.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the split rule before it is saved.");
  if (!CATEGORIES.has(input.category)) throw new BillingError(400, "invalid_input", "Choose a charge type.");
  if (input.mode !== "shares" && input.mode !== "client") throw new BillingError(400, "invalid_input", "Split by owner shares, or bill one client.");
  if (input.mode === "client" && !input.clientId) throw new BillingError(400, "invalid_input", "Choose the client who pays this charge type.");
  const row = {
    stable_id: stableId,
    category: input.category,
    mode: input.mode,
    client_id: input.mode === "client" ? input.clientId : null,
    updated_by: userId,
    updated_at: new Date().toISOString(),
  };
  const saved = await supabase.from("barn_charge_split_rules").upsert(row, { onConflict: "stable_id,category" }).select("category,mode,client_id").maybeSingle();
  if (saved.error && missing(saved.error)) throw new BillingError(503, "split_rules_unavailable", "Split rules aren't ready yet.");
  if (saved.error) throw saved.error;
  return { category: input.category, mode: input.mode, clientId: input.mode === "client" ? input.clientId : null };
}

export async function listShareChanges(stableId: string, horseId: string) {
  const { data, error } = await supabase
    .from("barn_horse_share_changes")
    .select("id,effective_on,owners")
    .eq("stable_id", stableId)
    .eq("horse_id", horseId)
    .order("effective_on", { ascending: false })
    .limit(40);
  if (error && missing(error)) return [];
  if (error) throw error;
  return (data ?? []).map((row) => ({ id: String(row.id), effectiveOn: String(row.effective_on).slice(0, 10), owners: Array.isArray(row.owners) ? row.owners : [] }));
}

export async function saveShareChange(stableId: string, userId: string, horseId: string, input: { effectiveOn: string; owners: { clientId: string; shareBps: number }[]; confirm: boolean }) {
  if (input.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the dated share change before it is saved.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveOn)) throw new BillingError(400, "invalid_input", "Use the date the new shares start, like 2026-12-01.");
  if (!input.owners.length || input.owners.length > 20) throw new BillingError(400, "invalid_input", "Add at least one owner share.");
  const total = input.owners.reduce((sum, row) => sum + row.shareBps, 0);
  if (total > 10000) throw new BillingError(400, "invalid_input", "Shares can't add up to more than 100%.");
  const horse = await supabase.from("member_horses").select("id").eq("id", horseId).eq("stable_id", stableId).maybeSingle();
  if (!horse.data) throw new BillingError(404, "horse_not_found", "That horse is not in this barn.");
  const owners = input.owners.map((row) => ({ clientId: row.clientId, shareBps: row.shareBps }));
  const saved = await supabase.from("barn_horse_share_changes").upsert({
    stable_id: stableId,
    horse_id: horseId,
    effective_on: input.effectiveOn,
    owners,
    created_by: userId,
  }, { onConflict: "horse_id,effective_on" }).select("id,effective_on,owners").maybeSingle();
  if (saved.error && missing(saved.error)) throw new BillingError(503, "split_rules_unavailable", "Dated share changes aren't ready yet.");
  if (saved.error) throw saved.error;
  return { id: String(saved.data?.id ?? ""), effectiveOn: input.effectiveOn, owners };
}
