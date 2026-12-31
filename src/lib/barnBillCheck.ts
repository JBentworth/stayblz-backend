/**
 * Check before bills go out. Logged care, race recaps, and starts are compared
 * with charges so the barn can catch a missing bill before drafts are made.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";

export type BillCheckItem = {
  kind: "missing_charge" | "no_owner" | "no_horse";
  horseId: string | null;
  horseName: string;
  on: string;
  detail: string;
};

const CARE_CATEGORY: Record<string, string> = {
  exam: "vet",
  procedure: "vet",
  xray: "vet",
  vaccine: "vet",
  coggins: "vet",
  health: "vet",
  shoeing: "farrier",
};

function horseName(inventory: unknown) {
  return String((inventory as { horseName?: string } | null)?.horseName ?? "Horse");
}

function day(value: unknown) {
  return String(value ?? "").slice(0, 10);
}

export async function billCheck(stableId: string, through: string) {
  const items: BillCheckItem[] = [];
  const { data: horses } = await supabase.from("member_horses").select("id,inventory,owner_horse_id").eq("stable_id", stableId).limit(500);
  const barnHorses = horses ?? [];
  const names = new Map(barnHorses.map((horse) => [String(horse.id), horseName(horse.inventory)]));
  const ownerHorseToBarn = new Map(
    barnHorses.filter((horse) => horse.owner_horse_id).map((horse) => [String(horse.owner_horse_id), String(horse.id)]),
  );

  const { data: charges } = await supabase
    .from("billing_charges")
    .select("id,horse_id,horse_name,client_id,category,description,service_on,status")
    .eq("stable_id", stableId)
    .lte("service_on", through)
    .limit(2000);
  const chargeRows = charges ?? [];

  const { data: owners } = await supabase.from("billing_horse_owners").select("horse_id").eq("stable_id", stableId);
  const owned = new Set((owners ?? []).map((row) => String(row.horse_id)));

  for (const charge of chargeRows.filter((row) => row.status === "unbilled")) {
    const horseId = charge.horse_id ? String(charge.horse_id) : "";
    if (horseId && !owned.has(horseId) && !charge.client_id) {
      items.push({
        kind: "no_owner",
        horseId,
        horseName: names.get(horseId) || String(charge.horse_name || "Horse"),
        on: day(charge.service_on),
        detail: `${charge.description || "Charge"} has no owner share and no client.`,
      });
    }
    if (!horseId && !charge.client_id) {
      items.push({
        kind: "no_horse",
        horseId: null,
        horseName: String(charge.horse_name || "No horse"),
        on: day(charge.service_on),
        detail: `${charge.description || "Charge"} has no horse and no client.`,
      });
    }
  }

  const recaps = await supabase
    .from("barn_race_recaps")
    .select("horse_id,race_date,track,finish,start_costs,charge_ids")
    .eq("stable_id", stableId)
    .lte("race_date", through)
    .limit(500);
  if (!recaps.error || !schemaMissing(recaps.error)) {
    for (const recap of recaps.data ?? []) {
      const horseId = String(recap.horse_id);
      const on = day(recap.race_date);
      const costs = Array.isArray(recap.start_costs) ? recap.start_costs : [];
      const chargeIds = Array.isArray(recap.charge_ids) ? recap.charge_ids : [];
      if (costs.length && !chargeIds.length) {
        items.push({
          kind: "missing_charge",
          horseId,
          horseName: names.get(horseId) || "Horse",
          on,
          detail: `Race recap ${recap.finish || ""} ${recap.track || ""} has start costs with no charge.`.replace(/\s+/g, " ").trim(),
        });
      }
      const startCharge = chargeRows.some((charge) => String(charge.horse_id) === horseId && day(charge.service_on) === on && (charge.category === "race_fees" || charge.category === "jockey" || /start|entry|jockey/i.test(String(charge.description ?? ""))));
      if (!startCharge && !costs.length) {
        items.push({
          kind: "missing_charge",
          horseId,
          horseName: names.get(horseId) || "Horse",
          on,
          detail: `Race start on ${on} has no entry or jockey charge.`,
        });
      }
    }
  }

  const ownerHorseIds = [...ownerHorseToBarn.keys()];
  if (ownerHorseIds.length) {
    const records = await supabase
      .from("care_records")
      .select("horse_id,kind,record_on,notes")
      .in("horse_id", ownerHorseIds)
      .lte("record_on", through)
      .limit(1000);
    if (!records.error) {
      for (const record of records.data ?? []) {
        const barnHorseId = ownerHorseToBarn.get(String(record.horse_id));
        if (!barnHorseId) continue;
        const category = CARE_CATEGORY[String(record.kind)] || "";
        if (!category) continue;
        const on = day(record.record_on);
        const matched = chargeRows.some((charge) => String(charge.horse_id) === barnHorseId && day(charge.service_on) === on && (charge.category === category || charge.category === "vet" || charge.category === "farrier"));
        if (!matched) {
          items.push({
            kind: "missing_charge",
            horseId: barnHorseId,
            horseName: names.get(barnHorseId) || "Horse",
            on,
            detail: `Logged ${record.kind} on ${on} has no ${category} charge.`,
          });
        }
      }
    }
  }

  return {
    through,
    ready: items.length === 0,
    items: items.slice(0, 80),
    summary: items.length ? `${items.length} item${items.length === 1 ? "" : "s"} to check before bills go out.` : "Logged services and starts match the charges waiting to be billed.",
  };
}
