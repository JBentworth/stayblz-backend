/**
 * Purse ledger. Trainer percent defaults to 10%. Partner nets follow ownership shares.
 * Stayblz race results store the race purse, not each horse's earnings, so the barn enters earnings.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";

export function splitPurse(earningsCents: number, trainerBps: number, stakeBps: number, shares: { clientId: string; name: string; shareBps: number }[]) {
  if (!Number.isInteger(earningsCents) || earningsCents < 0) throw new BillingError(400, "invalid_input", "Enter the horse's earnings.");
  const trainer = Math.max(0, Math.min(10000, trainerBps));
  const stake = Math.max(0, Math.min(10000, stakeBps));
  if (trainer + stake > 10000) throw new BillingError(400, "invalid_input", "Trainer percent and barn stake cannot exceed 100%.");
  const trainerCents = Math.round(earningsCents * trainer / 10000);
  const stakeCents = Math.round(earningsCents * stake / 10000);
  const netCents = earningsCents - trainerCents - stakeCents;
  const partners = shares.map((share) => ({
    clientId: share.clientId,
    name: share.name,
    shareBps: share.shareBps,
    netCents: Math.round(netCents * share.shareBps / 10000),
  }));
  return { earningsCents, trainerCents, stakeCents, netCents, partners };
}

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-purse", "[purse] tables are not available yet.");
  return true;
}

export async function loadPurseSettings(stableId: string) {
  const { data, error } = await supabase.from("barn_purse_settings").select("*").eq("stable_id", stableId).maybeSingle();
  if (error && missing(error)) return { trainer_bps: 1000, barn_stake_bps: 0 };
  if (error) throw error;
  return data ?? { trainer_bps: 1000, barn_stake_bps: 0 };
}

export async function previewPurse(stableId: string, horseId: string, earningsCents: number) {
  const settings = await loadPurseSettings(stableId);
  const { data: horse } = await supabase.from("member_horses").select("id,inventory").eq("id", horseId).eq("stable_id", stableId).maybeSingle();
  if (!horse) throw new BillingError(404, "not_found", "That horse is not in this barn.");
  const { data: owners } = await supabase.from("billing_horse_owners").select("client_id,share_bps").eq("stable_id", stableId).eq("horse_id", horseId);
  const clientIds = (owners ?? []).map((row) => String(row.client_id));
  const { data: clients } = clientIds.length
    ? await supabase.from("billing_clients").select("id,name").in("id", clientIds)
    : { data: [] as { id: string; name: string }[] };
  const names = new Map((clients ?? []).map((row) => [String(row.id), String(row.name)]));
  const shares = (owners ?? []).map((row) => ({
    clientId: String(row.client_id),
    name: names.get(String(row.client_id)) || "Owner",
    shareBps: Number(row.share_bps) || 0,
  }));
  const split = splitPurse(earningsCents, Number(settings.trainer_bps ?? 1000), Number(settings.barn_stake_bps ?? 0), shares);
  const horseName = String((horse.inventory as { horseName?: string } | null)?.horseName ?? "Horse");
  return {
    horseId,
    horseName,
    ...split,
    note: `${horseName} net after the trainer and barn stake is ${(split.netCents / 100).toFixed(2)}. Stayblz race results store the race purse, not this horse's earnings, so enter the earnings from the chart.`,
  };
}

export async function savePurseStart(stableId: string, userId: string, input: {
  horseId: string;
  raceDate: string;
  track: string;
  earningsCents: number;
  creditBill: boolean;
  confirm: boolean;
}) {
  if (input.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the purse split before it is saved.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.raceDate)) throw new BillingError(400, "invalid_input", "Use the race date, like 2026-12-01.");
  const preview = await previewPurse(stableId, input.horseId, input.earningsCents);
  const saved = await supabase.from("barn_purse_starts").insert({
    stable_id: stableId,
    horse_id: input.horseId,
    race_date: input.raceDate,
    track: input.track.slice(0, 80),
    earnings_cents: preview.earningsCents,
    trainer_cents: preview.trainerCents,
    stake_cents: preview.stakeCents,
    net_cents: preview.netCents,
    credit_bill: input.creditBill === true,
    splits: preview.partners,
    created_by: userId,
  }).select("id").single();
  if (saved.error) {
    if (missing(saved.error)) throw new BillingError(503, "purse_unavailable", "The purse ledger isn't ready yet.");
    throw saved.error;
  }
  return { id: saved.data.id, ...preview, creditBill: input.creditBill === true, credited: false };
}
