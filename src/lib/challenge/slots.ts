import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import {
  breedMatches,
  normalizeStoredBreed,
  selectWithBreedFallback,
  type ChallengeBreed,
  type ChallengeBreedFilter,
} from "./breed";
import { challengeReadKey, rememberChallengeRead } from "./readCache";
import {
  MAX_SWAPS_PER_SEASON,
  currentWaveForNextSlot,
  foundingSlotsRemaining,
  quoteStallionPrice,
  seasonYearFromQuarter,
  swapsUsedThisSeason,
  waveColumnMissing,
  waveScheduleFromConfig,
  waveTierForSlot,
  type WaveTier,
} from "./waves";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

type SlotListRow = {
  id: string;
  stallion_name: string;
  equibase_sire_id: string;
  status: string;
  slot_number: number;
  breed?: string;
  wave_tier?: string | null;
  is_founding_slot?: boolean | null;
  locked_renewal_fee?: number | string | null;
  mares_bred_per_year?: number | null;
  transferable?: boolean | null;
};

const SLOT_COLUMNS_WAVE =
  "id,stallion_name,equibase_sire_id,status,slot_number,breed,wave_tier,is_founding_slot,locked_renewal_fee,mares_bred_per_year,transferable";
const SLOT_COLUMNS_BREED = "id,stallion_name,equibase_sire_id,status,slot_number,breed";
const SLOT_COLUMNS_BASE = "id,stallion_name,equibase_sire_id,status,slot_number";
const MY_SLOT_COLUMNS_WAVE =
  "id,stallion_name,equibase_sire_id,status,slot_number,owner_user_id,breed,wave_tier,is_founding_slot,locked_renewal_fee,mares_bred_per_year,swaps_used_this_season,swap_season_year,transferable";
const MY_SLOT_COLUMNS_BREED = "id,stallion_name,equibase_sire_id,status,slot_number,owner_user_id,breed";
const MY_SLOT_COLUMNS_BASE = "id,stallion_name,equibase_sire_id,status,slot_number,owner_user_id";

type MySlotRow = SlotListRow & {
  owner_user_id: string | null;
  swaps_used_this_season?: number | null;
  swap_season_year?: number | null;
};

/** Frontend `/challenge` and `/challenge/payouts` parse these wave ids. */
export function frontendWaveId(tier: WaveTier | string | null | undefined): "early_founding" | "founding_tier2" | "founding_tier3" | "growth" | "open" {
  if (tier === "founding_1" || tier === "founding" || tier === "early_founding") return "early_founding";
  if (tier === "founding_2" || tier === "founding_tier2") return "founding_tier2";
  if (tier === "founding_3" || tier === "founding_tier3") return "founding_tier3";
  if (tier === "growth") return "growth";
  return "open";
}

async function loadAllSlotRowsUncached(): Promise<SlotListRow[]> {
  const withWave = await supabase.from("challenge_stallion_slots").select(SLOT_COLUMNS_WAVE).order("slot_number").limit(5000);
  if (!withWave.error) return (withWave.data ?? []) as SlotListRow[];
  if (!waveColumnMissing(withWave.error) && withWave.error.code !== "42703" && withWave.error.code !== "PGRST204") {
    throwIfMissing(withWave.error);
    throw withWave.error;
  }
  return selectWithBreedFallback<SlotListRow>(
    "challenge_stallion_slots",
    SLOT_COLUMNS_BREED,
    SLOT_COLUMNS_BASE,
    (query) => query.order("slot_number"),
    5000,
  );
}

export async function loadAllSlotRows(): Promise<SlotListRow[]> {
  return rememberChallengeRead(challengeReadKey("slot-rows"), loadAllSlotRowsUncached);
}

function rowsForBreed(rows: SlotListRow[], breed: ChallengeBreed): SlotListRow[] {
  return rows.filter((row) => normalizeStoredBreed(row.breed) === breed);
}

function foundingClaimedFromRows(rows: SlotListRow[], foundingWaveSlots: number): number {
  return rows.filter((row) => row.is_founding_slot === true || Number(row.slot_number) <= foundingWaveSlots).length;
}

function nextSlotFromRows(rows: SlotListRow[]): number {
  return rows.reduce((max, row) => Math.max(max, Number(row.slot_number) || 0), 0) + 1;
}

export async function claimedFoundingSlotCount(foundingWaveSlots: number, breed: ChallengeBreed = "QH"): Promise<number> {
  return foundingClaimedFromRows(rowsForBreed(await loadAllSlotRows(), breed), foundingWaveSlots);
}

export async function loadSlotScarcity(breedFilter: ChallengeBreedFilter = "QH") {
  const [config, allSlots, waitlist] = await Promise.all([
    loadChallengeConfig(),
    loadAllSlotRows(),
    rememberChallengeRead(challengeReadKey("waitlist"), async () => {
      const waiting = await supabase.from("challenge_slot_waitlist").select("id").eq("status", "waiting").limit(1000);
      throwIfMissing(waiting.error);
      return waiting.data ?? [];
    }),
  ]);
  const slots = allSlots.filter((slot) => slot.status === "pending" || slot.status === "active" || slot.status === "grace_period");
  const visible = slots.filter((slot) => breedMatches(slot.breed, breedFilter));
  const programBreed: ChallengeBreed = breedFilter === "TB" ? "TB" : "QH";
  const programRows = breedFilter === "ALL" ? rowsForBreed(allSlots, "QH") : rowsForBreed(allSlots, programBreed);
  const filled = breedFilter === "ALL" ? slots.length : visible.length;
  const nextSlot = nextSlotFromRows(programRows);
  const foundingClaimed = foundingClaimedFromRows(programRows, config.foundingWaveSlots);
  const remaining = foundingSlotsRemaining(foundingClaimed, config.foundingWaveSlots);
  const currentWave = currentWaveForNextSlot(nextSlot, config);
  const programs =
    breedFilter === "ALL"
      ? {
          QH: programWaveSummary(rowsForBreed(allSlots, "QH"), config.foundingWaveSlots, config),
          TB: programWaveSummary(rowsForBreed(allSlots, "TB"), config.foundingWaveSlots, config),
        }
      : undefined;
  return {
    filled,
    max: null,
    open: null,
    uncapped: true,
    waitlistCount: waitlist.length,
    breed: breedFilter,
    foundingWaveSlots: config.foundingWaveSlots,
    foundingSlotsRemaining: remaining,
    currentWave,
    nextSlotNumber: nextSlot,
    feeSchedule: waveScheduleFromConfig(config),
    ...(programs ? { programs, combinedSlots: true } : {}),
    slots: visible.map((slot) => ({
      id: slot.id,
      stallionName: slot.stallion_name,
      equibaseSireId: slot.equibase_sire_id,
      status: slot.status,
      slotNumber: slot.slot_number,
      breed: slot.breed ?? "QH",
      waveTier: (slot.wave_tier as WaveTier | undefined) ?? waveTierForSlot(slot.slot_number, config),
      isFoundingSlot: slot.is_founding_slot ?? slot.slot_number <= config.foundingWaveSlots,
      lockedRenewalFee: slot.locked_renewal_fee == null ? null : Number(slot.locked_renewal_fee),
      maresBredPerYear: slot.mares_bred_per_year ?? null,
      transferable: slot.transferable ?? true,
    })),
  };
}

async function loadOwnedSlotRows(userId: string): Promise<MySlotRow[]> {
  const withWave = await supabase
    .from("challenge_stallion_slots")
    .select(MY_SLOT_COLUMNS_WAVE)
    .eq("owner_user_id", userId)
    .order("slot_number")
    .limit(500);
  if (!withWave.error) return (withWave.data ?? []) as MySlotRow[];
  if (!waveColumnMissing(withWave.error) && withWave.error.code !== "42703" && withWave.error.code !== "PGRST204") {
    throwIfMissing(withWave.error);
    throw withWave.error;
  }
  return selectWithBreedFallback<MySlotRow>(
    "challenge_stallion_slots",
    MY_SLOT_COLUMNS_BREED,
    MY_SLOT_COLUMNS_BASE,
    (query) => query.eq("owner_user_id", userId).order("slot_number"),
    500,
  );
}

/** Stallion program slots owned by this signed-in account only. */
export async function loadMySlots(userId: string) {
  const config = await loadChallengeConfig();
  const season = seasonYearFromQuarter(config.activeQuarter);
  const slots = (await loadOwnedSlotRows(userId)).filter((slot) => slot.owner_user_id === userId);
  return {
    slots: slots.map((slot) => {
      const waveTier = (slot.wave_tier as WaveTier | undefined) ?? waveTierForSlot(slot.slot_number, config);
      return {
        slotId: slot.id,
        id: slot.id,
        slotNumber: slot.slot_number,
        stallionName: slot.stallion_name,
        equibaseSireId: slot.equibase_sire_id,
        breed: slot.breed ?? "QH",
        wave: frontendWaveId(waveTier),
        waveTier,
        lockedRenewalFee: slot.locked_renewal_fee == null ? 0 : Number(slot.locked_renewal_fee),
        maresBred: slot.mares_bred_per_year ?? 0,
        swapsUsed: swapsUsedThisSeason(slot.swaps_used_this_season, slot.swap_season_year, season),
        swapsAllowed: MAX_SWAPS_PER_SEASON,
        status: slot.status,
        isFoundingSlot: slot.is_founding_slot ?? slot.slot_number <= config.foundingWaveSlots,
        transferable: slot.transferable ?? true,
      };
    }),
  };
}

function programWaveSummary(
  rows: SlotListRow[],
  foundingWaveSlots: number,
  config: Awaited<ReturnType<typeof loadChallengeConfig>>,
) {
  const nextSlot = nextSlotFromRows(rows);
  const foundingClaimed = foundingClaimedFromRows(rows, foundingWaveSlots);
  return {
    filled: rows.filter((slot) => slot.status === "pending" || slot.status === "active" || slot.status === "grace_period").length,
    foundingSlotsRemaining: foundingSlotsRemaining(foundingClaimed, foundingWaveSlots),
    currentWave: currentWaveForNextSlot(nextSlot, config),
    nextSlotNumber: nextSlot,
  };
}

export async function nextSlotNumber(breed: ChallengeBreed = "QH"): Promise<number> {
  return nextSlotFromRows(rowsForBreed(await loadAllSlotRows(), breed));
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

export async function loadStallionPricingQuote(maresBred: number, breed: ChallengeBreed = "QH") {
  const [config, rows] = await Promise.all([loadChallengeConfig(), loadAllSlotRows()]);
  const programRows = rowsForBreed(rows, breed);
  const nextSlot = nextSlotFromRows(programRows);
  const foundingClaimed = foundingClaimedFromRows(programRows, config.foundingWaveSlots);
  return {
    ...quoteStallionPrice({
      nextSlotNumber: nextSlot,
      claimedFoundingSlots: foundingClaimed,
      maresBred,
      config,
    }),
    breed,
    feeSchedule: waveScheduleFromConfig(config),
  };
}
