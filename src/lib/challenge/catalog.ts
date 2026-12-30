import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { isPlaceholderHorseName } from "../inventoryMares";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { horseAge } from "./divisions";
import { CHALLENGE_BREEDS, selectWithBreedFallback } from "./breed";
import { CHALLENGE_DIVISIONS } from "./types";
import { claimedFoundingSlotCount, nextSlotNumber } from "./slots";
import { currentWaveForNextSlot, foundingSlotsRemaining, waveScheduleFromConfig } from "./waves";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

/** Case-insensitive catalog key: trim, collapse spaces, and fold case. */
export function catalogHorseNameKey(name: string | null | undefined) {
  return (name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/** Drop placeholder names, keep one horse per folded name, then sort A–Z. */
export function prepareCatalogHorses<T extends { horseName?: string | null; alreadyNominated?: boolean }>(horses: T[]): T[] {
  const kept = new Map<string, T>();
  for (const horse of horses) {
    if (isPlaceholderHorseName(horse.horseName)) continue;
    const key = catalogHorseNameKey(horse.horseName);
    if (!key) continue;
    const existing = kept.get(key);
    if (!existing) {
      kept.set(key, horse);
      continue;
    }
    if (!existing.alreadyNominated && horse.alreadyNominated) kept.set(key, horse);
  }
  return [...kept.values()].sort((a, b) =>
    String(a.horseName ?? "").localeCompare(String(b.horseName ?? ""), undefined, { sensitivity: "base" }),
  );
}

function ageCategoryFor(foalYear: number | null, quarter: string) {
  if (!foalYear) return null;
  const age = horseAge(foalYear, quarter);
  if (age <= 0) return "weanling";
  if (age === 1) return "yearling";
  if (age === 2) return "2yo";
  if (age === 3) return "3yo";
  if (age >= 4) return "4yo_plus";
  return null;
}

export async function loadNominationCatalog(userId: string) {
  const config = await loadChallengeConfig();
  const { data: horses, error } = await supabase
    .from("owner_horses")
    .select("id,name,sex,foaled_year,sire,dam,dam_sire,registration_number")
    .eq("owner_id", userId)
    .limit(500);
  throwIfMissing(error);

  const horseIds = (horses ?? []).map((row) => row.id);
  const { data: nominations, error: nomError } = horseIds.length
    ? await supabase.from("challenge_nominations").select("horse_id,registration_number").in("horse_id", horseIds).limit(500)
    : { data: [], error: null };
  throwIfMissing(nomError);
  const nominated = new Set((nominations ?? []).map((row) => row.horse_id));

  const slots = await selectWithBreedFallback<{
    id: string;
    stallion_name: string;
    equibase_sire_id: string;
    status: string;
    annual_fee_paid: boolean;
  }>(
    "challenge_stallion_slots",
    "id,stallion_name,equibase_sire_id,status,annual_fee_paid,breed",
    "id,stallion_name,equibase_sire_id,status,annual_fee_paid",
    (query) => query.in("status", ["active", "grace_period"]),
    500,
  );

  return {
    quarter: config.activeQuarter,
    horses: prepareCatalogHorses(
      (horses ?? []).map((horse) => {
        const foalYear = horse.foaled_year ?? null;
        const registrationNumber = String(horse.registration_number ?? "").trim() || null;
        const alreadyNominated = nominated.has(horse.id);
        return {
          horseId: horse.id,
          horseName: horse.name,
          foalYear,
          sex: horse.sex || null,
          registrationNumber,
          damName: horse.dam || null,
          sireName: horse.sire || null,
          damSire: horse.dam_sire || null,
          ageCategory: ageCategoryFor(foalYear, config.activeQuarter),
          alreadyNominated,
          eligibleToNominate: !alreadyNominated,
        };
      }),
    ),
    slots: slots.map((slot) => ({
      id: slot.id,
      sireSlotId: slot.id,
      stallionName: slot.stallion_name,
      equibaseSireId: slot.equibase_sire_id,
      sireId: slot.equibase_sire_id,
      status: slot.status,
      breed: slot.breed,
    })),
  };
}

export async function loadPublicFeeConfig(breed: "QH" | "TB" = "QH") {
  const config = await loadChallengeConfig();
  let foundingClaimed = 0;
  let nextSlot = 1;
  try {
    const [claimed, next] = await Promise.all([
      claimedFoundingSlotCount(config.foundingWaveSlots, breed),
      nextSlotNumber(breed),
    ]);
    foundingClaimed = claimed;
    nextSlot = next;
  } catch (error) {
    if (!(error instanceof ChallengeUnavailable)) throw error;
  }
  const remaining = foundingSlotsRemaining(foundingClaimed, config.foundingWaveSlots);
  return {
    breed,
    maxStallionSlots: config.foundingWaveSlots,
    uncappedStallions: true,
    stallionAnnualFee: config.stallionAnnualFee,
    weanlingFee: config.weanlingFee,
    yearlingFee: config.yearlingFee,
    twoYoEntryFee: config.twoYoEntryFee,
    quarterlySustainingFee: config.quarterlySustainingFee,
    foundingWaveFee: config.founding1Fee,
    founding1Fee: config.founding1Fee,
    founding2Fee: config.founding2Fee,
    founding3Fee: config.founding3Fee,
    growthWaveFee: config.growthWaveFee,
    openWaveFee: config.openWaveFee,
    waveLadder: waveScheduleFromConfig(config).waveLadder,
    smallBookMultiplier: config.smallBookMultiplier,
    midBookMultiplier: config.midBookMultiplier,
    commercialBookMultiplier: config.commercialBookMultiplier,
    foundingWaveSlots: config.foundingWaveSlots,
    growthWaveEnd: config.growthWaveEnd,
    foundingSlotsRemaining: remaining,
    currentWave: currentWaveForNextSlot(nextSlot, config),
    nextSlotNumber: nextSlot,
    feeSchedule: waveScheduleFromConfig(config),
    pursePoolSplit: config.pursePoolSplit,
    adminReserveSplit: config.adminReserveSplit,
    ownerPayoutPct: config.ownerPayoutPct,
    breederPayoutPct: config.breederPayoutPct,
    stallionPayoutPct: config.stallionPayoutPct,
    trainerPayoutPct: config.trainerPayoutPct,
    jockeyPayoutPct: config.jockeyPayoutPct,
    activeQuarter: config.activeQuarter,
    rules: config.rules,
    excludedStates: config.excludedStates,
    activeRulesVersion: config.activeRulesVersion,
    supportedBreeds: [...CHALLENGE_BREEDS],
    divisions: [...CHALLENGE_DIVISIONS],
  };
}
