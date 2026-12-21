import { breedCode } from "./careNetwork";
import { featureOn } from "./features";
import { supabase } from "./supabase";
import { cleanHorseLabel, compactKey, editDistance, indexBreed, splitHorseNames } from "./workoutIndexPlan";

export { displayHorseName, splitHorseNames, indexBreed, planWorkoutIndex, cleanHorseLabel, compactKey } from "./workoutIndexPlan";
export type { IndexName, IndexPlan, IndexStub } from "./workoutIndexPlan";

/** Stubs come only from a listing that names the horse. A YouTube title waits for a person to confirm it. */
export async function rememberWorkoutHorse(input: { linkId: string; name: string; source: string; clipBreed: string; alreadyLinked?: boolean }) {
  if (!featureOn("workoutHorseIndex") || input.source !== "losalamitos") return;
  const current = await supabase.from("workout_clip_horses").select("match_status,owner_horse_id,workout_index_horse_id").eq("id", input.linkId).maybeSingle();
  const confirmed = current.data?.match_status === "confirmed";
  if (input.alreadyLinked && !confirmed) return;
  const parts = splitHorseNames(input.name);
  const cleaned = cleanHorseLabel(parts[0] ?? "");
  const name = cleaned.name;
  if (!name) return;
  const breed = cleaned.breed ?? indexBreed(input.source, input.clipBreed);
  const nameKey = compactKey(name);
  const { data: owners } = await supabase.from("owner_horses").select("id,name,breed").limit(2000);
  const owner = (owners ?? []).find((horse) => compactKey(horse.name as string) === nameKey && (breedCode(horse.breed as string) ?? "") === breed);
  if (owner && !confirmed) {
    await supabase.from("workout_clip_horses").update({
      match_status: "suggested",
      owner_horse_id: owner.id,
      confidence: 0.8,
      second_key: "name",
    }).eq("id", input.linkId).neq("match_status", "confirmed");
    return;
  }
  if (confirmed && current.data?.owner_horse_id) {
    await redirectWorkoutIndexHorse({
      name,
      breed,
      ownerHorseId: current.data.owner_horse_id as string,
      linkId: input.linkId,
    });
    return;
  }
  const { data: existingRows } = await supabase.from("workout_index_horses").select("id,name,name_key,aliases").eq("breed", breed).eq("status", "unclaimed").limit(2000);
  const existing = (existingRows ?? []) as { id: string; name: string; name_key: string; aliases: string[] | null }[];
  const exact = existing.find((stub) => stub.name_key === nameKey || (stub.aliases ?? []).some((alias) => compactKey(alias) === nameKey));
  if (exact) {
    const aliases = exact.aliases ?? [];
    if (exact.name !== name && !aliases.includes(name)) {
      await supabase.from("workout_index_horses").update({ aliases: [...aliases, name] }).eq("id", exact.id);
    }
    await supabase.from("workout_clip_horses").update({ workout_index_horse_id: exact.id }).eq("id", input.linkId);
    return;
  }
  const near = existing.find((stub) => editDistance(stub.name_key, nameKey) <= 2);
  if (near) {
    await supabase.from("workout_index_reviews").upsert({
      name: name.slice(0, 80),
      name_key: nameKey,
      breed,
      near_name: near.name,
      near_key: near.name_key,
      status: "pending",
    }, { onConflict: "name_key,breed" });
    return;
  }
  const inserted = await supabase.from("workout_index_horses").insert({
    name: name.slice(0, 80),
    name_key: nameKey,
    breed,
    aliases: [],
    source: "workout_ingest",
    status: "unclaimed",
  }).select("id").single();
  if (inserted.data?.id) await supabase.from("workout_clip_horses").update({ workout_index_horse_id: inserted.data.id }).eq("id", input.linkId);
}

/** A Stayblz horse was created or claimed. Suggest the workout stub; do not confirm it. */
export async function suggestIndexForOwnerHorse(horse: { id: string; name: string; breed: string }) {
  if (!featureOn("workoutHorseIndex")) return 0;
  const breed = breedCode(horse.breed) ?? "";
  const nameKey = compactKey(horse.name);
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

/** Point a workout stub at the Stayblz horse an ingest match confirmed. Confirmed clip links stay as stored. */
export async function redirectWorkoutIndexHorse(input: { name: string; breed: string; ownerHorseId: string; linkId: string }) {
  if (!featureOn("workoutHorseIndex")) return;
  const nameKey = compactKey(input.name);
  const { data: rows } = await supabase.from("workout_index_horses").select("id,name,name_key,aliases,redirect_horse_id").eq("breed", input.breed).limit(2000);
  const stubs = (rows ?? []) as { id: string; name: string; name_key: string; aliases: string[] | null; redirect_horse_id: string | null }[];
  const stub = stubs.find((row) => row.name_key === nameKey || (row.aliases ?? []).some((alias) => compactKey(alias) === nameKey));
  if (stub) {
    if (!stub.redirect_horse_id) {
      await supabase.from("workout_index_horses").update({ redirect_horse_id: input.ownerHorseId }).eq("id", stub.id);
    }
    await supabase.from("workout_clip_horses").update({ workout_index_horse_id: stub.id }).eq("id", input.linkId);
    return;
  }
  const inserted = await supabase.from("workout_index_horses").insert({
    name: input.name.slice(0, 80),
    name_key: nameKey,
    breed: input.breed,
    aliases: [],
    source: "workout_ingest",
    status: "unclaimed",
    redirect_horse_id: input.ownerHorseId,
  }).select("id").single();
  if (inserted.data?.id) await supabase.from("workout_clip_horses").update({ workout_index_horse_id: inserted.data.id }).eq("id", input.linkId);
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
