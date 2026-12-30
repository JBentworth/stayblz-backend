import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable } from "./config";
import type { NominatedHorse } from "./stayblz";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

export async function loadNominatedHorses(): Promise<NominatedHorse[]> {
  const { data: nominations, error } = await supabase
    .from("challenge_nominations")
    .select("horse_id,foal_year,registration_number,equibase_horse_id,sire_slot_id")
    .limit(2000);
  throwIfMissing(error);
  const horseIds = (nominations ?? []).map((row) => row.horse_id);
  const slotIds = [...new Set((nominations ?? []).map((row) => row.sire_slot_id))];
  const { data: horses, error: horseError } = horseIds.length
    ? await supabase
        .from("owner_horses")
        .select("id,name,foaled_year,sire,registration_number,formfav_key")
        .in("id", horseIds)
        .limit(2000)
    : { data: [], error: null };
  throwIfMissing(horseError);
  const { data: slots, error: slotError } = slotIds.length
    ? await supabase.from("challenge_stallion_slots").select("id,stallion_name").in("id", slotIds).limit(500)
    : { data: [], error: null };
  throwIfMissing(slotError);
  const horseById = new Map((horses ?? []).map((row) => [row.id, row]));
  const slotById = new Map((slots ?? []).map((row) => [row.id, row]));
  return (nominations ?? []).flatMap((nomination) => {
    const horse = horseById.get(nomination.horse_id);
    if (!horse) return [];
    return [
      {
        horseId: horse.id,
        horseName: horse.name,
        foalYear: horse.foaled_year ?? nomination.foal_year,
        sireName: horse.sire || slotById.get(nomination.sire_slot_id)?.stallion_name || "",
        registrationNumber: nomination.registration_number || horse.registration_number || null,
        equibaseHorseId: nomination.equibase_horse_id,
        formfavKey: horse.formfav_key ?? null,
      },
    ];
  });
}
