import { breedCode } from "./careNetwork";
import { normalizeHorseName } from "./workoutMatch";
import { featureOn } from "./features";
import { supabase } from "./supabase";
import { indexBreed, splitHorseNames } from "./workoutIndexPlan";

export { displayHorseName, splitHorseNames, indexBreed, planWorkoutIndex } from "./workoutIndexPlan";
export type { IndexName, IndexPlan } from "./workoutIndexPlan";

export async function rememberWorkoutHorse(input: { linkId: string; name: string; source: string; clipBreed: string; alreadyLinked?: boolean }) {
  if (!featureOn("workoutHorseIndex") || input.alreadyLinked) return;
  const breed = indexBreed(input.source, input.clipBreed);
  const parts = splitHorseNames(input.name);
  const name = parts[0];
  if (!name) return;
  const nameKey = normalizeHorseName(name);
  const { data: owners } = await supabase.from("owner_horses").select("id,name,breed").limit(2000);
  const owner = (owners ?? []).find((horse) => normalizeHorseName(horse.name as string) === nameKey && (breedCode(horse.breed as string) ?? "") === breed);
  if (owner) {
    await supabase.from("workout_clip_horses").update({
      match_status: "suggested",
      owner_horse_id: owner.id,
      confidence: 0.8,
      second_key: "name",
    }).eq("id", input.linkId);
    return;
  }
  const existing = await supabase.from("workout_index_horses").select("id").eq("name_key", nameKey).eq("breed", breed).maybeSingle();
  let indexId = existing.data?.id as string | undefined;
  if (!indexId) {
    const inserted = await supabase.from("workout_index_horses").insert({
      name: name.slice(0, 80),
      name_key: nameKey,
      breed,
      source: "workout_ingest",
      status: "unclaimed",
    }).select("id").single();
    indexId = inserted.data?.id as string | undefined;
  }
  if (indexId) await supabase.from("workout_clip_horses").update({ workout_index_horse_id: indexId }).eq("id", input.linkId);
}

/** A Stayblz horse was created or claimed. Suggest the workout stub; do not confirm it. */
export async function suggestIndexForOwnerHorse(horse: { id: string; name: string; breed: string }) {
  if (!featureOn("workoutHorseIndex")) return 0;
  const breed = breedCode(horse.breed) ?? "";
  const nameKey = normalizeHorseName(horse.name);
  if (!nameKey) return 0;
  const stub = await supabase.from("workout_index_horses").select("id").eq("name_key", nameKey).eq("breed", breed).eq("status", "unclaimed").maybeSingle();
  if (!stub.data) return 0;
  const { data } = await supabase
    .from("workout_clip_horses")
    .update({ match_status: "suggested", owner_horse_id: horse.id, confidence: 0.8, second_key: "name" })
    .eq("workout_index_horse_id", stub.data.id)
    .neq("match_status", "confirmed")
    .select("id");
  return (data ?? []).length;
}

export async function confirmIndexHorse(indexId: string, ownerHorseId: string) {
  await supabase.from("workout_clip_horses").update({
    match_status: "confirmed",
    owner_horse_id: ownerHorseId,
    confidence: 1,
    second_key: "owner",
  }).eq("workout_index_horse_id", indexId);
  await supabase.from("workout_index_horses").update({ status: "retired", redirect_horse_id: ownerHorseId }).eq("id", indexId);
}
