import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { isUuid } from "../../middleware/stable";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { parseBreedInput, type ChallengeBreed } from "./breed";
import { actorDisplayName, recordChallengeActivity } from "./activity";
import {
  MAX_SWAPS_PER_SEASON,
  parseMaresBred,
  seasonYearFromQuarter,
  swapsUsedThisSeason,
  waveColumnMissing,
} from "./waves";
import { readProvidedSireId, readStallionName, resolveEquibaseSireId } from "./sireId";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

type SlotRow = {
  id: string;
  slot_number: number;
  stallion_name: string;
  equibase_sire_id: string;
  owner_user_id: string | null;
  status: string;
  breed?: string | null;
  wave_tier?: string | null;
  is_founding_slot?: boolean | null;
  locked_renewal_fee?: number | string | null;
  mares_bred_per_year?: number | null;
  swaps_used_this_season?: number | null;
  swap_season_year?: number | null;
  transferable?: boolean | null;
};

async function loadOwnedSlot(slotId: string): Promise<SlotRow | { error: string; status: number; code: string }> {
  if (!isUuid(slotId)) return { error: "That stallion program slot was not found.", status: 404, code: "not_found" };
  const withWave = await supabase
    .from("challenge_stallion_slots")
    .select(
      "id,slot_number,stallion_name,equibase_sire_id,owner_user_id,status,breed,wave_tier,is_founding_slot,locked_renewal_fee,mares_bred_per_year,swaps_used_this_season,swap_season_year,transferable",
    )
    .eq("id", slotId)
    .maybeSingle();
  if (!withWave.error) {
    if (!withWave.data) return { error: "That stallion program slot was not found.", status: 404, code: "not_found" };
    return withWave.data as SlotRow;
  }
  if (waveColumnMissing(withWave.error)) {
    return {
      error: "Stallion swap and transfer need the wave migration.",
      status: 503,
      code: "challenge_unavailable",
    };
  }
  throwIfMissing(withWave.error);
  throw withWave.error;
}

async function resolveTargetAccount(body: Record<string, unknown>): Promise<{ id: string } | { error: string; status: number; code: string }> {
  const toUserId = typeof body.toUserId === "string" ? body.toUserId.trim() : "";
  const toEmail = typeof body.toEmail === "string" ? body.toEmail.trim().toLowerCase() : "";
  if (toUserId) {
    if (!isUuid(toUserId)) return { error: "toUserId must be a Stayblz account id.", status: 400, code: "invalid_transfer" };
    const { data, error } = await supabase.from("accounts").select("id,status").eq("id", toUserId).maybeSingle();
    throwIfMissing(error);
    if (!data) return { error: "That Stayblz account was not found.", status: 404, code: "not_found" };
    return { id: data.id };
  }
  if (toEmail) {
    const { data, error } = await supabase.from("accounts").select("id,email,status").eq("email", toEmail).maybeSingle();
    throwIfMissing(error);
    if (!data) return { error: "That Stayblz account was not found.", status: 404, code: "not_found" };
    return { id: data.id };
  }
  return { error: "toUserId or toEmail is required.", status: 400, code: "invalid_transfer" };
}

export async function swapStallionOnSlot(userId: string, slotId: string, body: Record<string, unknown>) {
  const stallionName = readStallionName(body);
  if (!stallionName) {
    return { error: "stallionName is required.", status: 400, code: "invalid_swap" };
  }
  const equibaseSireId = await resolveEquibaseSireId(stallionName, readProvidedSireId(body));
  const maresProvided = body.maresBredPerYear != null || body.maresBred != null;
  const maresBred = maresProvided ? parseMaresBred(body.maresBredPerYear ?? body.maresBred) : null;
  if (maresProvided && maresBred == null) {
    return { error: "maresBredPerYear must be a whole number of 1 or more.", status: 400, code: "invalid_mares_bred" };
  }
  const breed = body.breed == null || body.breed === "" ? null : parseBreedInput(body.breed);
  if (body.breed != null && body.breed !== "" && !breed) {
    return { error: "breed must be QH or TB.", status: 400, code: "invalid_breed" };
  }

  const slot = await loadOwnedSlot(slotId);
  if ("error" in slot) return slot;
  if (slot.owner_user_id !== userId) {
    return { error: "Only the stallion program slot owner can swap the active stallion.", status: 403, code: "not_owner" };
  }
  if (!["pending", "active", "grace_period"].includes(slot.status)) {
    return { error: "That stallion program slot is not active.", status: 409, code: "slot_inactive" };
  }

  const config = await loadChallengeConfig();
  const season = seasonYearFromQuarter(config.activeQuarter);
  const used = swapsUsedThisSeason(slot.swaps_used_this_season, slot.swap_season_year, season);
  if (used >= MAX_SWAPS_PER_SEASON) {
    return { error: "This stallion program slot already used its one stallion swap this season.", status: 409, code: "swap_limit" };
  }

  const { data: taken, error: takenError } = await supabase
    .from("challenge_stallion_slots")
    .select("id")
    .eq("equibase_sire_id", equibaseSireId)
    .neq("id", slot.id)
    .maybeSingle();
  throwIfMissing(takenError);
  if (taken) return { error: "That stallion is already enrolled on another program slot.", status: 409, code: "sire_taken" };

  const previousName = slot.stallion_name;
  const previousSireId = slot.equibase_sire_id;
  const { data: offspring, error: offspringError } = await supabase
    .from("challenge_nominations")
    .select("id,horse_id")
    .eq("sire_slot_id", slot.id)
    .limit(500);
  throwIfMissing(offspringError);

  const currentBreed: ChallengeBreed = slot.breed === "TB" ? "TB" : "QH";
  if (breed && breed !== currentBreed) {
    return { error: "A stallion swap must stay in the same Challenge breed.", status: 409, code: "breed_mismatch" };
  }

  const patch: Record<string, unknown> = {
    stallion_name: stallionName,
    equibase_sire_id: equibaseSireId,
    swaps_used_this_season: used + 1,
    swap_season_year: season,
  };
  if (maresBred != null) patch.mares_bred_per_year = maresBred;

  const { error: updateError } = await supabase.from("challenge_stallion_slots").update(patch).eq("id", slot.id).eq("owner_user_id", userId);
  throwIfMissing(updateError);

  const slotBreed: ChallengeBreed = currentBreed;
  await recordChallengeActivity({
    eventType: "stallion_swapped",
    breed: slotBreed,
    headline: `Slot #${slot.slot_number} swapped ${previousName} for ${stallionName}. Nominated offspring stay grandfathered.`,
    slotNumber: slot.slot_number,
    stallionName,
    actorDisplay: await actorDisplayName(userId),
  });

  return {
    slotId: slot.id,
    slotNumber: slot.slot_number,
    stallionName,
    equibaseSireId,
    previousStallionName: previousName,
    previousEquibaseSireId: previousSireId,
    swapsUsedThisSeason: used + 1,
    swapsRemainingThisSeason: Math.max(0, MAX_SWAPS_PER_SEASON - (used + 1)),
    grandfatheredNominations: (offspring ?? []).length,
    isFoundingSlot: Boolean(slot.is_founding_slot),
    lockedRenewalFee: slot.locked_renewal_fee == null ? null : Number(slot.locked_renewal_fee),
    waveTier: slot.wave_tier ?? null,
    breed: slotBreed,
  };
}

export async function transferStallionSlot(userId: string, slotId: string, body: Record<string, unknown>) {
  const slot = await loadOwnedSlot(slotId);
  if ("error" in slot) return slot;
  if (slot.owner_user_id !== userId) {
    return { error: "Only the stallion program slot owner can transfer it.", status: 403, code: "not_owner" };
  }
  if (slot.transferable === false) {
    return { error: "That stallion program slot is not transferable.", status: 409, code: "not_transferable" };
  }
  if (!["pending", "active", "grace_period"].includes(slot.status)) {
    return { error: "Only an active stallion program slot can be transferred.", status: 409, code: "slot_inactive" };
  }

  const target = await resolveTargetAccount(body);
  if ("error" in target) return target;
  if (target.id === userId) {
    return { error: "Transfer the stallion program slot to a different Stayblz account.", status: 400, code: "invalid_transfer" };
  }

  const founding = Boolean(slot.is_founding_slot);
  const locked = slot.locked_renewal_fee == null ? null : Number(slot.locked_renewal_fee);
  const { error: updateError } = await supabase
    .from("challenge_stallion_slots")
    .update({ owner_user_id: target.id })
    .eq("id", slot.id)
    .eq("owner_user_id", userId);
  throwIfMissing(updateError);

  const { data: preserved, error: preservedError } = await supabase
    .from("challenge_stallion_slots")
    .select("id,owner_user_id,is_founding_slot,locked_renewal_fee,wave_tier,slot_number,stallion_name,breed")
    .eq("id", slot.id)
    .maybeSingle();
  throwIfMissing(preservedError);

  const slotBreed: ChallengeBreed = preserved?.breed === "TB" || slot.breed === "TB" ? "TB" : "QH";
  await recordChallengeActivity({
    eventType: "slot_transferred",
    breed: slotBreed,
    headline: `Slot #${slot.slot_number} transferred. Founding rate and program rights stay with the stallion program slot.`,
    slotNumber: slot.slot_number,
    stallionName: slot.stallion_name,
    actorDisplay: await actorDisplayName(userId),
  });

  return {
    slotId: slot.id,
    slotNumber: slot.slot_number,
    stallionName: slot.stallion_name,
    fromUserId: userId,
    toUserId: target.id,
    isFoundingSlot: preserved?.is_founding_slot ?? founding,
    lockedRenewalFee: preserved?.locked_renewal_fee == null ? locked : Number(preserved.locked_renewal_fee),
    waveTier: preserved?.wave_tier ?? slot.wave_tier ?? null,
    transferable: true,
    breed: slotBreed,
  };
}
