/**
 * Race-day owner recap. Finish, notes, and an optional photo name stay on the recap.
 * Start costs become unbilled charges only after the barn confirms.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";

export type StartCost = { category: "race_fees" | "jockey" | "transport" | "other"; description: string; amountCents: number };

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-race-recap", "[race-recap] table is not available yet.");
  return true;
}

function horseName(inventory: unknown) {
  return String((inventory as { horseName?: string } | null)?.horseName ?? "Horse");
}

export function normalizeStartCosts(raw: unknown): StartCost[] {
  if (!Array.isArray(raw)) return [];
  const costs: StartCost[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const amountCents = Number(item.amountCents);
    if (!Number.isInteger(amountCents) || amountCents < 1) continue;
    const category = item.category === "jockey" || item.category === "transport" || item.category === "other" ? item.category : "race_fees";
    const description = String(item.description ?? "").trim().slice(0, 200) || "Start cost";
    costs.push({ category, description, amountCents });
  }
  return costs;
}

export async function previewRaceRecap(stableId: string, input: {
  horseId: string;
  raceDate: string;
  track: string;
  finish: string;
  notes: string;
  photoName: string;
  startCosts: unknown;
}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.raceDate)) throw new BillingError(400, "invalid_input", "Use the race date, like 2026-12-01.");
  const { data: horse } = await supabase.from("member_horses").select("id,inventory").eq("id", input.horseId).eq("stable_id", stableId).maybeSingle();
  if (!horse) throw new BillingError(404, "not_found", "That horse is not in this barn.");
  const startCosts = normalizeStartCosts(input.startCosts);
  const name = horseName(horse.inventory);
  const finish = input.finish.trim().slice(0, 40) || "Finish not entered";
  return {
    horseId: input.horseId,
    horseName: name,
    raceDate: input.raceDate,
    track: input.track.trim().slice(0, 80),
    finish,
    notes: input.notes.trim().slice(0, 500),
    photoName: input.photoName.trim().slice(0, 180),
    startCosts,
    startCostCents: startCosts.reduce((sum, row) => sum + row.amountCents, 0),
    note: `${name} finished ${finish}${input.track.trim() ? ` at ${input.track.trim()}` : ""} on ${input.raceDate}. Start costs become unbilled charges after you confirm. Nothing is sent.`,
  };
}

export async function saveRaceRecap(stableId: string, userId: string, input: {
  horseId: string;
  raceDate: string;
  track: string;
  finish: string;
  notes: string;
  photoName: string;
  startCosts: unknown;
  confirm: boolean;
}) {
  if (input.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the race recap before it is saved.");
  const preview = await previewRaceRecap(stableId, input);
  const chargeIds: string[] = [];
  for (const cost of preview.startCosts) {
    const inserted = await supabase.from("billing_charges").insert({
      stable_id: stableId,
      horse_id: preview.horseId,
      horse_name: preview.horseName.slice(0, 120),
      category: cost.category,
      description: `${preview.raceDate} ${preview.track} ${cost.description}`.trim().slice(0, 200),
      quantity: 1,
      unit_cents: cost.amountCents,
      amount_cents: cost.amountCents,
      service_on: preview.raceDate,
      status: "unbilled",
      created_by: userId,
    }).select("id").single();
    if (inserted.error || !inserted.data?.id) {
      if (chargeIds.length) await supabase.from("billing_charges").delete().eq("stable_id", stableId).in("id", chargeIds).eq("status", "unbilled");
      throw inserted.error ?? new BillingError(500, "race_recap_failed", "The start cost could not be saved.");
    }
    chargeIds.push(String(inserted.data.id));
  }
  const saved = await supabase.from("barn_race_recaps").insert({
    stable_id: stableId,
    horse_id: preview.horseId,
    race_date: preview.raceDate,
    track: preview.track,
    finish: preview.finish,
    notes: preview.notes,
    photo_name: preview.photoName,
    start_costs: preview.startCosts,
    charge_ids: chargeIds,
    created_by: userId,
  }).select("id").single();
  if (saved.error) {
    if (chargeIds.length) await supabase.from("billing_charges").delete().eq("stable_id", stableId).in("id", chargeIds).eq("status", "unbilled");
    if (missing(saved.error)) throw new BillingError(503, "race_recap_unavailable", "Race recaps aren't ready yet.");
    throw saved.error;
  }
  return { id: String(saved.data.id), ...preview, chargeIds };
}

export async function listRaceRecaps(stableId: string, horseId: string) {
  const { data, error } = await supabase
    .from("barn_race_recaps")
    .select("id,race_date,track,finish,notes,photo_name,start_costs,charge_ids")
    .eq("stable_id", stableId)
    .eq("horse_id", horseId)
    .order("race_date", { ascending: false })
    .limit(40);
  if (error && missing(error)) return [];
  if (error) throw error;
  return (data ?? []).map((row) => ({
    id: String(row.id),
    raceDate: String(row.race_date).slice(0, 10),
    track: String(row.track ?? ""),
    finish: String(row.finish ?? ""),
    notes: String(row.notes ?? ""),
    photoName: String(row.photo_name ?? ""),
    startCosts: Array.isArray(row.start_costs) ? row.start_costs : [],
    billed: Array.isArray(row.charge_ids) && row.charge_ids.length > 0,
  }));
}
