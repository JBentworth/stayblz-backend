import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

export async function loadSlotScarcity() {
  const config = await loadChallengeConfig();
  const { data: slots, error } = await supabase
    .from("challenge_stallion_slots")
    .select("id,status")
    .in("status", ["pending", "active", "grace_period"])
    .limit(500);
  throwIfMissing(error);
  const { data: waitlist, error: waitError } = await supabase
    .from("challenge_slot_waitlist")
    .select("id")
    .eq("status", "waiting")
    .limit(1000);
  throwIfMissing(waitError);
  const filled = (slots ?? []).length;
  return {
    filled,
    max: config.maxStallionSlots,
    open: Math.max(0, config.maxStallionSlots - filled),
    waitlistCount: (waitlist ?? []).length,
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
