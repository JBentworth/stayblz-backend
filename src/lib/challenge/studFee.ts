import { supabase } from "../supabase";
import { schemaMissing, warnOnce } from "../schemaGap";
import { isUuid } from "../../middleware/stable";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { dropChallengeReads } from "./readCache";
import { conceptionYearFromFoalYear } from "./sireId";
import { computeRacePoints, studFeeMultiplierForFee } from "./points";
import { normalizeStoredBreed, type ChallengeBreed } from "./breed";
import type { ChallengeRules, StudFeeHandicap } from "./types";

export type { StudFeeHandicap };

const DEFAULT_HANDICAP: StudFeeHandicap = {
  conceptionYear: null,
  advertisedStudFee: null,
  studFeeMultiplier: 1,
  studFeeNeeded: true,
  flag: "stud fee needed",
};

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

export function studFeeTableMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return schemaMissing(error);
}

function asNumber(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function handicapFromLocked(input: {
  conceptionYear: number | null;
  advertisedStudFee: number | null;
  multiplier: number;
  needed: boolean;
}): StudFeeHandicap {
  return {
    conceptionYear: input.conceptionYear,
    advertisedStudFee: input.advertisedStudFee,
    studFeeMultiplier: input.multiplier,
    studFeeNeeded: input.needed,
    flag: input.needed ? "stud fee needed" : null,
  };
}

export function missingStudFeeHandicap(foalYear: number | null | undefined): StudFeeHandicap {
  return {
    ...DEFAULT_HANDICAP,
    conceptionYear: conceptionYearFromFoalYear(foalYear),
  };
}

async function loadFeeRow(stallionSlotId: string, breedingYear: number) {
  const { data, error } = await supabase
    .from("challenge_stallion_stud_fees")
    .select("advertised_fee,breeding_year,stallion_slot_id")
    .eq("stallion_slot_id", stallionSlotId)
    .eq("breeding_year", breedingYear)
    .maybeSingle();
  if (error) {
    if (studFeeTableMissing(error)) {
      warnOnce("challenge-stud-fee-missing", "[challenge] stud-fee table is not applied yet; handicaps stay 1.0x.");
      return null;
    }
    throw error;
  }
  return data;
}

async function loadNominationLock(horseId: string) {
  const withBreed = await supabase
    .from("challenge_nominations")
    .select(
      "id,horse_id,sire_slot_id,foal_year,breed,conception_year,locked_stud_fee,stud_fee_multiplier,stud_fee_needed,stud_fee_locked_at",
    )
    .eq("horse_id", horseId)
    .maybeSingle();
  if (!withBreed.error) return { missingSchema: false as const, row: withBreed.data };
  if (studFeeTableMissing(withBreed.error) && /breed/i.test(String(withBreed.error.message ?? ""))) {
    const fallback = await supabase
      .from("challenge_nominations")
      .select(
        "id,horse_id,sire_slot_id,foal_year,conception_year,locked_stud_fee,stud_fee_multiplier,stud_fee_needed,stud_fee_locked_at",
      )
      .eq("horse_id", horseId)
      .maybeSingle();
    if (!fallback.error) return { missingSchema: false as const, row: fallback.data };
    if (studFeeTableMissing(fallback.error)) return { missingSchema: true as const, row: null };
    throwIfMissing(fallback.error);
    throw fallback.error;
  }
  if (studFeeTableMissing(withBreed.error)) return { missingSchema: true as const, row: null };
  throwIfMissing(withBreed.error);
  throw withBreed.error;
}

async function persistNominationLock(
  nominationId: string,
  handicap: StudFeeHandicap,
  locked: boolean,
): Promise<void> {
  const patch: Record<string, unknown> = {
    conception_year: handicap.conceptionYear,
    stud_fee_multiplier: handicap.studFeeMultiplier,
    stud_fee_needed: handicap.studFeeNeeded,
  };
  if (locked && handicap.advertisedStudFee != null) {
    patch.locked_stud_fee = handicap.advertisedStudFee;
    patch.stud_fee_locked_at = new Date().toISOString();
    patch.stud_fee_needed = false;
  }
  const { error } = await supabase.from("challenge_nominations").update(patch).eq("id", nominationId);
  if (error && studFeeTableMissing(error)) return;
  throwIfMissing(error);
}

/**
 * Resolve the foal's conception-year stud-fee handicap.
 * A locked advertised fee is reused even if that year's recorded fee later changes.
 * A missing fee stays 1.0x and flagged until an admin records the conception-year fee.
 */
export async function resolveStudFeeHandicap(input: {
  horseId: string;
  foalYear?: number | null;
  breed?: ChallengeBreed | string | null;
  sireSlotId?: string | null;
  rules?: ChallengeRules;
}): Promise<StudFeeHandicap> {
  const loaded = await loadNominationLock(input.horseId);
  if (loaded.missingSchema) return missingStudFeeHandicap(input.foalYear ?? null);

  const row = loaded.row;
  const foalYear = input.foalYear ?? (row?.foal_year != null ? Number(row.foal_year) : null);
  const conceptionYear = conceptionYearFromFoalYear(foalYear) ?? (row?.conception_year != null ? Number(row.conception_year) : null);
  const breed = normalizeStoredBreed(input.breed ?? (row as { breed?: string } | null)?.breed);
  const rules = input.rules ?? (await loadChallengeConfig()).rules;
  const lockedFee = asNumber(row?.locked_stud_fee);
  const lockedAt = row?.stud_fee_locked_at ? String(row.stud_fee_locked_at) : null;

  if (lockedFee != null && lockedAt) {
    const multiplier = studFeeMultiplierForFee(lockedFee, rules, breed);
    return handicapFromLocked({
      conceptionYear,
      advertisedStudFee: lockedFee,
      multiplier,
      needed: false,
    });
  }

  const slotId = String(input.sireSlotId ?? row?.sire_slot_id ?? "");
  if (!slotId || conceptionYear == null) {
    return missingStudFeeHandicap(foalYear);
  }

  const feeRow = await loadFeeRow(slotId, conceptionYear);
  const advertised = asNumber(feeRow?.advertised_fee);
  if (advertised == null) {
    return missingStudFeeHandicap(foalYear);
  }

  const handicap = handicapFromLocked({
    conceptionYear,
    advertisedStudFee: advertised,
    multiplier: studFeeMultiplierForFee(advertised, rules, breed),
    needed: false,
  });
  if (row?.id) await persistNominationLock(String(row.id), handicap, true);
  return handicap;
}

export async function lockNominationStudFee(input: {
  nominationId: string;
  horseId: string;
  foalYear: number;
  sireSlotId: string;
  breed: ChallengeBreed;
}): Promise<StudFeeHandicap> {
  return resolveStudFeeHandicap({
    horseId: input.horseId,
    foalYear: input.foalYear,
    breed: input.breed,
    sireSlotId: input.sireSlotId,
  });
}

export async function loadHorseHandicaps(horseIds: string[]): Promise<Map<string, StudFeeHandicap>> {
  const map = new Map<string, StudFeeHandicap>();
  if (!horseIds.length) return map;
  const withBreed = await supabase
    .from("challenge_nominations")
    .select("horse_id,foal_year,conception_year,locked_stud_fee,stud_fee_multiplier,stud_fee_needed,stud_fee_locked_at,sire_slot_id,breed")
    .in("horse_id", horseIds)
    .limit(5000);
  const loaded =
    withBreed.error && studFeeTableMissing(withBreed.error)
      ? await supabase
          .from("challenge_nominations")
          .select("horse_id,foal_year,conception_year,locked_stud_fee,stud_fee_multiplier,stud_fee_needed,stud_fee_locked_at,sire_slot_id")
          .in("horse_id", horseIds)
          .limit(5000)
      : withBreed;
  const { data, error } = loaded;
  if (error) {
    if (studFeeTableMissing(error)) {
      for (const horseId of horseIds) map.set(horseId, missingStudFeeHandicap(null));
      return map;
    }
    throwIfMissing(error);
    throw error;
  }
  const rules = (await loadChallengeConfig()).rules;
  const unlocked = (data ?? []).filter((row) => !(asNumber(row.locked_stud_fee) != null && row.stud_fee_locked_at));
  const slotIds = [...new Set(unlocked.map((row) => row.sire_slot_id).filter(Boolean))];
  const feeByKey = new Map<string, number>();
  if (slotIds.length) {
    const fees = await supabase
      .from("challenge_stallion_stud_fees")
      .select("stallion_slot_id,breeding_year,advertised_fee")
      .in("stallion_slot_id", slotIds)
      .limit(5000);
    if (fees.error && !studFeeTableMissing(fees.error)) {
      throwIfMissing(fees.error);
      throw fees.error;
    }
    for (const fee of fees.data ?? []) {
      const amount = asNumber(fee.advertised_fee);
      if (amount != null) feeByKey.set(`${fee.stallion_slot_id}:${fee.breeding_year}`, amount);
    }
  }
  for (const row of data ?? []) {
    const horseId = String(row.horse_id);
    const lockedFee = asNumber(row.locked_stud_fee);
    const lockedAt = row.stud_fee_locked_at ? String(row.stud_fee_locked_at) : null;
    const conceptionYear =
      row.conception_year != null ? Number(row.conception_year) : conceptionYearFromFoalYear(Number(row.foal_year));
    const breed = normalizeStoredBreed((row as { breed?: string }).breed);
    if (lockedFee != null && lockedAt) {
      map.set(
        horseId,
        handicapFromLocked({
          conceptionYear,
          advertisedStudFee: lockedFee,
          multiplier: studFeeMultiplierForFee(lockedFee, rules, breed),
          needed: false,
        }),
      );
      continue;
    }
    const advertised = conceptionYear != null ? feeByKey.get(`${row.sire_slot_id}:${conceptionYear}`) ?? null : null;
    if (advertised == null) {
      map.set(horseId, missingStudFeeHandicap(Number(row.foal_year)));
      continue;
    }
    map.set(
      horseId,
      handicapFromLocked({
        conceptionYear,
        advertisedStudFee: advertised,
        multiplier: studFeeMultiplierForFee(advertised, rules, breed),
        needed: false,
      }),
    );
  }
  for (const horseId of horseIds) {
    if (!map.has(horseId)) map.set(horseId, missingStudFeeHandicap(null));
  }
  return map;
}

function parseAdvertisedFee(value: unknown): number | null {
  const n = asNumber(value);
  if (n == null || n < 0) return null;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function parseBreedingYear(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1989 || n > 2099) return null;
  return n;
}

export async function recordStallionStudFee(
  adminUserId: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown> | { error: string; status: number; code: string }> {
  const stallionSlotId = String(body.stallionSlotId ?? body.stallion_slot_id ?? body.sireSlotId ?? "").trim();
  const breedingYear = parseBreedingYear(body.breedingYear ?? body.breeding_year);
  const advertisedFee = parseAdvertisedFee(body.advertisedFee ?? body.advertised_fee);
  const source = String(body.source ?? "").trim() || null;
  if (!isUuid(stallionSlotId) || breedingYear == null || advertisedFee == null) {
    return {
      error: "stallionSlotId, breedingYear, and advertisedFee are required.",
      status: 400,
      code: "invalid_stud_fee",
    };
  }

  const { data: slot, error: slotError } = await supabase
    .from("challenge_stallion_slots")
    .select("id,stallion_name,equibase_sire_id,breed")
    .eq("id", stallionSlotId)
    .maybeSingle();
  throwIfMissing(slotError);
  if (!slot) return { error: "That stallion slot was not found.", status: 404, code: "not_found" };

  const now = new Date().toISOString();
  const row = {
    stallion_slot_id: stallionSlotId,
    equibase_sire_id: slot.equibase_sire_id ?? null,
    stallion_name: slot.stallion_name,
    breed: normalizeStoredBreed(slot.breed),
    breeding_year: breedingYear,
    advertised_fee: advertisedFee,
    source,
    verified_by: adminUserId,
    verified_at: now,
    updated_at: now,
  };

  const { data: existing, error: existingError } = await supabase
    .from("challenge_stallion_stud_fees")
    .select("id")
    .eq("stallion_slot_id", stallionSlotId)
    .eq("breeding_year", breedingYear)
    .maybeSingle();
  if (existingError) {
    if (studFeeTableMissing(existingError)) {
      return { error: "Stud-fee records need the handicap migration.", status: 503, code: "schema_pending" };
    }
    throw existingError;
  }

  if (existing?.id) {
    const { error } = await supabase.from("challenge_stallion_stud_fees").update(row).eq("id", existing.id);
    throwIfMissing(error);
  } else {
    const { error } = await supabase.from("challenge_stallion_stud_fees").insert(row);
    throwIfMissing(error);
  }

  await lockUnfilledNominations(stallionSlotId, breedingYear, advertisedFee, normalizeStoredBreed(slot.breed));
  dropChallengeReads();
  return {
    stallionSlotId,
    stallionName: slot.stallion_name,
    equibaseSireId: slot.equibase_sire_id,
    breed: normalizeStoredBreed(slot.breed),
    breedingYear,
    advertisedFee,
    source,
    verifiedBy: adminUserId,
    verifiedAt: now,
  };
}

async function lockUnfilledNominations(
  stallionSlotId: string,
  breedingYear: number,
  advertisedFee: number,
  breed: ChallengeBreed,
) {
  const rules = (await loadChallengeConfig()).rules;
  const multiplier = studFeeMultiplierForFee(advertisedFee, rules, breed);
  const { data, error } = await supabase
    .from("challenge_nominations")
    .select("id,foal_year,locked_stud_fee,stud_fee_locked_at")
    .eq("sire_slot_id", stallionSlotId)
    .limit(2000);
  if (error) {
    if (studFeeTableMissing(error)) return;
    throwIfMissing(error);
    throw error;
  }
  const now = new Date().toISOString();
  for (const nomination of data ?? []) {
    if (nomination.locked_stud_fee != null && nomination.stud_fee_locked_at) continue;
    if (conceptionYearFromFoalYear(Number(nomination.foal_year)) !== breedingYear) continue;
    const { error: updateError } = await supabase
      .from("challenge_nominations")
      .update({
        conception_year: breedingYear,
        locked_stud_fee: advertisedFee,
        stud_fee_multiplier: multiplier,
        stud_fee_needed: false,
        stud_fee_locked_at: now,
      })
      .eq("id", nomination.id);
    if (updateError && studFeeTableMissing(updateError)) return;
    throwIfMissing(updateError);
    const { data: horse } = await supabase.from("challenge_nominations").select("horse_id").eq("id", nomination.id).maybeSingle();
    if (horse?.horse_id) await rescoreHorseStarts(String(horse.horse_id), advertisedFee, multiplier, breedingYear);
  }
}

async function rescoreHorseStarts(
  horseId: string,
  advertisedFee: number,
  multiplier: number,
  conceptionYear: number,
) {
  const { data: nomination, error: nomError } = await supabase
    .from("challenge_nominations")
    .select("status,qtr_sustaining_paid,sustaining_paid_on")
    .eq("horse_id", horseId)
    .maybeSingle();
  if (nomError || !nomination) return;
  const { data: races, error } = await supabase
    .from("challenge_race_results")
    .select("id,race_date,race_class,finish_position,field_size,is_disqualified")
    .eq("horse_id", horseId)
    .limit(500);
  if (error) {
    if (studFeeTableMissing(error)) return;
    throwIfMissing(error);
    throw error;
  }
  const rules = (await loadChallengeConfig()).rules;
  for (const race of races ?? []) {
    const breakdown = computeRacePoints(
      {
        finishPosition: race.finish_position,
        fieldSize: race.field_size,
        raceClass: race.race_class,
        isDisqualified: race.is_disqualified,
        studFeeMultiplier: multiplier,
        conceptionYear,
        advertisedStudFee: advertisedFee,
        studFeeNeeded: false,
      },
      rules,
      {
        status: nomination.status,
        qtrSustainingPaid: nomination.qtr_sustaining_paid,
        sustainingPaidOn: nomination.sustaining_paid_on,
      },
      String(race.race_date).slice(0, 10),
    );
    const { error: updateError } = await supabase
      .from("challenge_race_results")
      .update({
        points_awarded: breakdown.pointsAwarded,
        stud_fee_multiplier: breakdown.studFeeMultiplier,
        conception_year: conceptionYear,
        advertised_stud_fee: advertisedFee,
        stud_fee_needed: false,
      })
      .eq("id", race.id);
    if (updateError && studFeeTableMissing(updateError)) return;
    throwIfMissing(updateError);
  }
}

export async function listAdminStudFees(neededOnly = false) {
  const { data: fees, error } = await supabase
    .from("challenge_stallion_stud_fees")
    .select(
      "id,stallion_slot_id,equibase_sire_id,stallion_name,breed,breeding_year,advertised_fee,source,verified_by,verified_at,updated_at",
    )
    .order("breeding_year", { ascending: false })
    .limit(2000);
  if (error) {
    if (studFeeTableMissing(error)) {
      return { fees: [], needed: [], migrationPending: true };
    }
    throwIfMissing(error);
    throw error;
  }

  const { data: nominations, error: nomError } = await supabase
    .from("challenge_nominations")
    .select("id,horse_id,sire_slot_id,foal_year,breed,conception_year,locked_stud_fee,stud_fee_needed,stud_fee_locked_at")
    .limit(5000);
  if (nomError) {
    if (studFeeTableMissing(nomError)) {
      return { fees: [], needed: [], migrationPending: true };
    }
    throwIfMissing(nomError);
    throw nomError;
  }

  const slotIds = [...new Set((nominations ?? []).map((row) => row.sire_slot_id).filter(Boolean))];
  const { data: slots, error: slotError } = slotIds.length
    ? await supabase.from("challenge_stallion_slots").select("id,stallion_name,equibase_sire_id,breed").in("id", slotIds).limit(500)
    : { data: [], error: null };
  throwIfMissing(slotError);
  const slotById = new Map((slots ?? []).map((slot) => [slot.id, slot]));
  const feeKeys = new Set((fees ?? []).map((row) => `${row.stallion_slot_id}:${row.breeding_year}`));

  const neededMap = new Map<
    string,
    {
      stallionSlotId: string;
      stallionName: string;
      equibaseSireId: string | null;
      breed: ChallengeBreed;
      conceptionYear: number;
      foalCount: number;
      flag: "stud fee needed";
    }
  >();

  for (const nomination of nominations ?? []) {
    const conceptionYear =
      nomination.conception_year != null
        ? Number(nomination.conception_year)
        : conceptionYearFromFoalYear(Number(nomination.foal_year));
    if (conceptionYear == null) continue;
    const locked = nomination.locked_stud_fee != null && nomination.stud_fee_locked_at;
    const hasFee = feeKeys.has(`${nomination.sire_slot_id}:${conceptionYear}`);
    if (locked || hasFee) continue;
    const slot = slotById.get(nomination.sire_slot_id);
    const key = `${nomination.sire_slot_id}:${conceptionYear}`;
    const current = neededMap.get(key);
    if (current) {
      current.foalCount += 1;
      continue;
    }
    neededMap.set(key, {
      stallionSlotId: nomination.sire_slot_id,
      stallionName: slot?.stallion_name ?? "Unknown stallion",
      equibaseSireId: slot?.equibase_sire_id ?? null,
      breed: normalizeStoredBreed(nomination.breed ?? slot?.breed),
      conceptionYear,
      foalCount: 1,
      flag: "stud fee needed",
    });
  }

  const needed = [...neededMap.values()].sort(
    (a, b) => a.stallionName.localeCompare(b.stallionName) || a.conceptionYear - b.conceptionYear,
  );
  const recorded = (fees ?? []).map((row) => ({
    id: row.id,
    stallionSlotId: row.stallion_slot_id,
    stallionName: row.stallion_name,
    equibaseSireId: row.equibase_sire_id,
    breed: normalizeStoredBreed(row.breed),
    breedingYear: row.breeding_year,
    advertisedFee: Number(row.advertised_fee),
    source: row.source,
    verifiedBy: row.verified_by,
    verifiedAt: row.verified_at,
    updatedAt: row.updated_at,
  }));

  return {
    fees: neededOnly ? [] : recorded,
    needed,
    migrationPending: false,
  };
}
