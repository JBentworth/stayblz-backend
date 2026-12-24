import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { computeRacePoints } from "./points";
import { nudgeSustainingFee } from "./notify";
import { persistProvisionalPayouts } from "./ranking";
import { equibaseClient, foldHorseName, type EquibaseResult } from "./equibase";
import { quarterForDate } from "./quarters";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

type HorseMatch = {
  horseId: string;
  horseName: string;
  foalYear: number | null;
  sireId: string | null;
  equibaseHorseId: string | null;
  ownerId: string;
  nomination: {
    status: string;
    qtrSustainingPaid: boolean;
    sustainingPaidOn: string | null;
  };
};

async function loadMatchIndex(): Promise<HorseMatch[]> {
  const { data: nominations, error } = await supabase
    .from("challenge_nominations")
    .select("horse_id,sire_slot_id,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,equibase_horse_id")
    .limit(2000);
  throwIfMissing(error);
  const horseIds = (nominations ?? []).map((row) => row.horse_id);
  const slotIds = [...new Set((nominations ?? []).map((row) => row.sire_slot_id))];
  const { data: horses, error: horseError } = horseIds.length
    ? await supabase.from("owner_horses").select("id,name,foaled_year,owner_id").in("id", horseIds).limit(2000)
    : { data: [], error: null };
  throwIfMissing(horseError);
  const { data: slots, error: slotError } = slotIds.length
    ? await supabase.from("challenge_stallion_slots").select("id,equibase_sire_id").in("id", slotIds).limit(500)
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
        sireId: slotById.get(nomination.sire_slot_id)?.equibase_sire_id ?? null,
        equibaseHorseId: nomination.equibase_horse_id,
        ownerId: horse.owner_id,
        nomination: {
          status: nomination.status,
          qtrSustainingPaid: nomination.qtr_sustaining_paid,
          sustainingPaidOn: nomination.sustaining_paid_on,
        },
      },
    ];
  });
}

export function matchEquibaseResult(result: EquibaseResult, index: HorseMatch[]): HorseMatch | null {
  if (result.equibaseHorseId) {
    const byId = index.find((row) => row.equibaseHorseId && row.equibaseHorseId === result.equibaseHorseId);
    if (byId) return byId;
  }
  const name = foldHorseName(result.horseName);
  return (
    index.find(
      (row) =>
        foldHorseName(row.horseName) === name &&
        (!result.sireId || row.sireId === result.sireId) &&
        (!result.foalYear || row.foalYear === result.foalYear),
    ) ?? null
  );
}

export async function syncEquibaseNight(raceDate: string) {
  const config = await loadChallengeConfig();
  const results = await equibaseClient().fetchResults(raceDate);
  const index = await loadMatchIndex();
  let matched = 0;
  let upserted = 0;
  let unmatched = 0;

  for (const result of results) {
    const horse = matchEquibaseResult(result, index);
    if (!horse) {
      unmatched += 1;
      continue;
    }
    matched += 1;
    const quarterId = quarterForDate(result.raceDate);
    const breakdown = computeRacePoints(
      {
        finishPosition: result.finishPosition,
        fieldSize: result.fieldSize,
        raceClass: result.raceClass,
        isDisqualified: result.isDisqualified,
      },
      config.rules,
      horse.nomination,
      result.raceDate,
    );
    if (!breakdown.eligible && breakdown.reason !== "disqualified") {
      nudgeSustainingFee({
        ownerUserId: horse.ownerId,
        horseId: horse.horseId,
        horseName: horse.horseName,
        raceDate: result.raceDate,
        reason: breakdown.reason ?? "ineligible",
      });
    }

    const { data: existing, error: existingError } = await supabase
      .from("challenge_race_results")
      .select("id")
      .eq("horse_id", horse.horseId)
      .eq("race_date", result.raceDate)
      .eq("track_code", result.trackCode)
      .eq("race_number", result.raceNumber)
      .maybeSingle();
    throwIfMissing(existingError);

    const row = {
      horse_id: horse.horseId,
      quarter_id: quarterId,
      track_code: result.trackCode,
      track_name: result.trackName,
      race_date: result.raceDate,
      race_number: result.raceNumber,
      race_class: result.raceClass,
      finish_position: result.finishPosition,
      field_size: result.fieldSize,
      official_earnings: result.officialEarnings,
      speed_index: result.speedIndex,
      points_awarded: breakdown.pointsAwarded,
      chart_pdf_url: result.chartPdfUrl,
      is_disqualified: result.isDisqualified,
    };

    if (existing?.id) {
      const { error } = await supabase.from("challenge_race_results").update(row).eq("id", existing.id);
      throwIfMissing(error);
    } else {
      const { error } = await supabase.from("challenge_race_results").insert(row);
      throwIfMissing(error);
    }
    upserted += 1;
  }

  await persistProvisionalPayouts(config.activeQuarter);
  const { error: runError } = await supabase.from("challenge_sync_runs").insert({
    race_date: raceDate,
    source: (process.env.EQUIBASE_API_KEY ?? "").trim() ? "equibase" : "fixture",
    fetched: results.length,
    matched,
    upserted,
    unmatched,
  });
  throwIfMissing(runError);

  return { raceDate, fetched: results.length, matched, upserted, unmatched };
}

export function priorRaceDate(today: string): string {
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}
