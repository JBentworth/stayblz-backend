/**
 * Claim handoff for a barn horse. Stayblz race results currently store the
 * claiming price of a race, not whether a horse was claimed or a claim was voided.
 * The barn enters the claim. Confirm records the status change. Nothing is sent.
 */
import { supabase } from "./supabase";
import { BillingError } from "./billing/errors";
import { recordHorseStatus } from "./barnDayRates";

export type ClaimSignal = {
  claimed: boolean;
  voided: boolean;
  raceDate: string;
  newOwner: string;
  source: "stored_result" | "manual";
};

/** Read a completed claim only when stored race data actually says so. */
export function claimFromStoredResult(row: Record<string, unknown> | null | undefined): ClaimSignal | null {
  if (!row) return null;
  const claimed = row.claimed === true || row.wasClaimed === true || row.claimTaken === true;
  const voided = row.claimVoided === true || row.claim_voided === true;
  if (!claimed && !voided) return null;
  return {
    claimed,
    voided,
    raceDate: String(row.raceDate ?? row.date ?? "").slice(0, 10),
    newOwner: String(row.newOwner ?? row.claimingOwner ?? "").trim(),
    source: "stored_result",
  };
}

export function claimDataNote() {
  return "Stayblz race results store the finish, the connections, and the race purse. They do not store whether a horse was claimed, who claimed it, or whether that claim was voided. Enter the claim here. Race-day purse stays with the connections who started the horse.";
}

export async function previewClaimHandoff(stableId: string, input: {
  horseId: string;
  raceDate: string;
  newOwnerName: string;
  voided?: boolean;
}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.raceDate)) throw new BillingError(400, "invalid_input", "Use the race date, like 2026-12-01.");
  const { data: horse } = await supabase.from("member_horses").select("id,inventory").eq("id", input.horseId).eq("stable_id", stableId).maybeSingle();
  if (!horse) throw new BillingError(404, "not_found", "That horse is not in this barn.");
  const horseName = String((horse.inventory as { horseName?: string } | null)?.horseName ?? "Horse");
  const newOwnerName = input.newOwnerName.trim();
  if (!input.voided && newOwnerName.length < 2) throw new BillingError(400, "invalid_input", "Enter the new owner's name.");
  return {
    horseId: input.horseId,
    horseName,
    raceDate: input.raceDate,
    newOwnerName,
    voided: input.voided === true,
    summary: input.voided
      ? `${horseName}'s claim on ${input.raceDate} is void. Confirm to put the horse back in the barn as of that date. Nothing is sent.`
      : `${horseName} was claimed on ${input.raceDate}. Confirm to stop the old owner's day rate after race day, leave that day's purse with the old connections, and open ${newOwnerName} as the new owner. Nothing is sent.`,
    dataNote: claimDataNote(),
  };
}

export async function applyClaimHandoff(stableId: string, userId: string, input: {
  horseId: string;
  raceDate: string;
  newOwnerName: string;
  voided?: boolean;
  confirm?: boolean;
}) {
  if (input.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the claim handoff before billing changes.");
  const preview = await previewClaimHandoff(stableId, input);
  if (preview.voided) {
    await recordHorseStatus(stableId, userId, preview.horseId, "in_barn", preview.raceDate);
    return { ...preview, status: "in_barn", clientId: null, sent: false };
  }
  await recordHorseStatus(stableId, userId, preview.horseId, "claimed", preview.raceDate);
  const existing = await supabase.from("billing_clients").select("id,name").eq("stable_id", stableId).ilike("name", preview.newOwnerName).limit(1).maybeSingle();
  let clientId = existing.data?.id ? String(existing.data.id) : null;
  if (!clientId) {
    const created = await supabase.from("billing_clients").insert({
      stable_id: stableId,
      name: preview.newOwnerName.slice(0, 120),
      email: "",
      created_by: userId,
    }).select("id").single();
    if (created.error || !created.data?.id) throw created.error ?? new BillingError(500, "client_save_failed", "The new owner could not be saved.");
    clientId = String(created.data.id);
  }
  return { ...preview, status: "claimed", clientId, sent: false };
}
