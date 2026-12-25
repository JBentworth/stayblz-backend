import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { breedMatches, selectWithBreedFallback, type ChallengeBreedFilter } from "./breed";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

export async function loadSlotScarcity(breedFilter: ChallengeBreedFilter = "ALL") {
  const config = await loadChallengeConfig();
  const slots = await selectWithBreedFallback<{
    id: string;
    stallion_name: string;
    equibase_sire_id: string;
    status: string;
    slot_number: number;
  }>(
    "challenge_stallion_slots",
    "id,stallion_name,equibase_sire_id,status,slot_number,breed",
    "id,stallion_name,equibase_sire_id,status,slot_number",
    (query) => query.in("status", ["pending", "active", "grace_period"]).order("slot_number"),
    500,
  );
  const { data: waitlist, error: waitError } = await supabase
    .from("challenge_slot_waitlist")
    .select("id")
    .eq("status", "waiting")
    .limit(1000);
  throwIfMissing(waitError);
  const visible = slots.filter((slot) => breedMatches(slot.breed, breedFilter));
  const filled = slots.length;
  return {
    filled,
    max: config.maxStallionSlots,
    open: Math.max(0, config.maxStallionSlots - filled),
    waitlistCount: (waitlist ?? []).length,
    breed: breedFilter,
    slots: visible.map((slot) => ({
      id: slot.id,
      stallionName: slot.stallion_name,
      equibaseSireId: slot.equibase_sire_id,
      status: slot.status,
      slotNumber: slot.slot_number,
      breed: slot.breed,
    })),
  };
}

export async function nextSlotNumber(): Promise<number> {
  const { data, error } = await supabase
    .from("challenge_stallion_slots")
    .select("slot_number")
    .order("slot_number", { ascending: false })
    .limit(1);
  throwIfMissing(error);
  return ((data ?? [])[0]?.slot_number ?? 0) + 1;
}

export async function addWaitlistEntry(userId: string, stallionName: string, equibaseSireId: string) {
  const { data, error } = await supabase
    .from("challenge_slot_waitlist")
    .insert({
      user_id: userId,
      stallion_name: stallionName,
      equibase_sire_id: equibaseSireId,
      status: "waiting",
    })
    .select("id")
    .single();
  throwIfMissing(error);
  if (!data) throw new ChallengeUnavailable();
  return data.id as string;
}
