import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { divisionForHorse } from "./divisions";
import { computeRacePoints } from "./points";
import { resolveStudFeeHandicap } from "./studFee";
import { parseChallengePeriod } from "./period";
import { connectionsFor, loadHorseConnections } from "./connections";
import { loadDivisionStandings } from "./ranking";
import { selectOneWithBreedFallback } from "./breed";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

function asDate(value: unknown): string {
  return String(value ?? "").slice(0, 10);
}

export async function resolveHorseChallengeQuarter(quarterId?: string) {
  const config = await loadChallengeConfig();
  const period = parseChallengePeriod({ quarter: quarterId }, config.activeQuarter);
  return period?.id ?? config.activeQuarter;
}

export async function loadHorseChallengeProfile(horseId: string, quarterId?: string) {
  const config = await loadChallengeConfig();
  const period = parseChallengePeriod({ quarter: quarterId }, config.activeQuarter);
  const quarter = period?.kind === "ytd" ? `${period.year}-Q1` : period?.id ?? config.activeQuarter;

  const nomination = await selectOneWithBreedFallback<{
    id: string;
    horse_id: string;
    sire_slot_id: string;
    dam_name: string;
    foal_year: number;
    status: string;
    qtr_sustaining_paid: boolean;
    sustaining_paid_on: string | null;
    nomination_fee_paid: boolean;
    registration_number: string | null;
    breeder_user_id: string | null;
  }>(
    "challenge_nominations",
    "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,nomination_fee_paid,registration_number,breeder_user_id,breed",
    "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,nomination_fee_paid,registration_number,breeder_user_id",
    (query) => query.eq("horse_id", horseId),
  );
  if (!nomination) return null;

  const { data: horse, error: horseError } = await supabase
    .from("owner_horses")
    .select("id,name,sex,foaled_year,sire,dam,dam_sire,owner_id,trainer,formfav_key")
    .eq("id", horseId)
    .maybeSingle();
  throwIfMissing(horseError);
  if (!horse) return null;

  const { data: slot } = await supabase
    .from("challenge_stallion_slots")
    .select("id,stallion_name")
    .eq("id", nomination.sire_slot_id)
    .maybeSingle();

  const raceColumnsWithFee =
    "id,track_code,track_name,race_date,race_class,finish_position,field_size,official_earnings,speed_index,points_awarded,chart_pdf_url,is_disqualified,stud_fee_multiplier,conception_year,advertised_stud_fee,stud_fee_needed";
  const raceColumns =
    "id,track_code,track_name,race_date,race_class,finish_position,field_size,official_earnings,speed_index,points_awarded,chart_pdf_url,is_disqualified";
  const raceFilter = (query: any) => {
    const scoped = query.eq("horse_id", horseId).order("race_date").limit(200);
    return period?.kind === "ytd" ? scoped.in("quarter_id", period.quarters) : scoped.eq("quarter_id", quarter);
  };
  let raceResult = await raceFilter(supabase.from("challenge_race_results").select(raceColumnsWithFee));
  if (raceResult.error && schemaMissing(raceResult.error)) {
    raceResult = await raceFilter(supabase.from("challenge_race_results").select(raceColumns));
  }
  const { data: races, error: raceError } = raceResult as {
    data: Array<{
      id: string;
      track_code: string;
      track_name: string | null;
      race_date: string;
      race_class: string | null;
      finish_position: number;
      field_size: number;
      official_earnings: number | string | null;
      speed_index: number | null;
      points_awarded: number | string;
      chart_pdf_url: string | null;
      is_disqualified: boolean;
      stud_fee_multiplier?: number | string | null;
    }> | null;
    error: { code?: string; message?: string } | null;
  };
  throwIfMissing(raceError);

  const foalYear = horse.foaled_year ?? nomination.foal_year;
  const division = divisionForHorse({ foalYear, sex: horse.sex, quarterId: quarter });
  const resolvedPeriod = period ?? parseChallengePeriod({}, config.activeQuarter)!;
  const standings = division ? await loadDivisionStandings(period?.id ?? quarter, division, period?.kind === "ytd" ? "ytd" : undefined) : null;
  const row = standings?.horses.find((item) => item.horseId === horseId) ?? null;
  const lastRaceDate = [...(races ?? [])].map((race) => asDate(race.race_date)).sort().at(-1) ?? null;
  const connections = connectionsFor(
    await loadHorseConnections({
      horses: [horse],
      nominations: [nomination],
      slots: slot ? [{ id: slot.id ?? nomination.sire_slot_id, stallion_name: slot.stallion_name }] : [],
      period: resolvedPeriod,
      lastRaces: lastRaceDate ? [{ horseId, date: lastRaceDate }] : [],
    }),
    horseId,
  );

  const eligibility = {
    status: nomination.status,
    qtrSustainingPaid: nomination.qtr_sustaining_paid,
    sustainingPaidOn: nomination.sustaining_paid_on ? asDate(nomination.sustaining_paid_on) : null,
  };

  const handicap = await resolveStudFeeHandicap({
    horseId,
    foalYear,
    breed: nomination.breed,
    sireSlotId: nomination.sire_slot_id,
    rules: config.rules,
  });

  const raceLog = (races ?? []).map((race) => {
    const date = asDate(race.race_date);
    const storedMultiplier = Number((race as { stud_fee_multiplier?: number | string | null }).stud_fee_multiplier);
    const breakdown = computeRacePoints(
      {
        finishPosition: race.finish_position,
        fieldSize: race.field_size,
        raceClass: race.race_class,
        isDisqualified: race.is_disqualified,
        studFeeMultiplier: Number.isFinite(storedMultiplier) && storedMultiplier > 0 ? storedMultiplier : handicap.studFeeMultiplier,
        conceptionYear: handicap.conceptionYear,
        advertisedStudFee: handicap.advertisedStudFee,
        studFeeNeeded: handicap.studFeeNeeded,
      },
      config.rules,
      eligibility,
      date,
    );
    const pointsAwarded = Number(race.points_awarded);
    return {
      id: race.id,
      date,
      trackCode: race.track_code,
      trackName: race.track_name,
      raceClass: race.race_class,
      finishPosition: race.finish_position,
      fieldSize: race.field_size,
      officialEarnings: Number(race.official_earnings ?? 0),
      speedIndex: race.speed_index,
      basePoints: breakdown.basePoints,
      classMultiplier: breakdown.classMultiplier,
      fieldBonus: breakdown.fieldBonus,
      studFeeMultiplier: breakdown.studFeeMultiplier,
      conceptionYear: breakdown.conceptionYear,
      advertisedStudFee: breakdown.advertisedStudFee,
      studFeeNeeded: breakdown.studFeeNeeded,
      totalPoints: pointsAwarded,
      pointsAwarded,
      breakdown: `${breakdown.basePoints} pts base × ${breakdown.classMultiplier}x ${race.race_class ?? "race"} + ${breakdown.fieldBonus} field bonus × ${breakdown.studFeeMultiplier}x stud-fee handicap = ${breakdown.rawPoints} pts`,
      chartPdfUrl: race.chart_pdf_url,
      replayUrl: null,
      isDisqualified: race.is_disqualified,
      counted: pointsAwarded > 0,
    };
  });

  return {
    nominated: true,
    horseId: horse.id,
    horseName: horse.name,
    sireName: slot?.stallion_name || horse.sire,
    damName: nomination.dam_name || horse.dam,
    damSire: horse.dam_sire || null,
    breed: nomination.breed,
    quarter: period?.id ?? quarter,
    division,
    rank: row?.rank ?? null,
    totalPoints: row?.totalPoints ?? raceLog.reduce((sum, race) => sum + race.totalPoints, 0),
    starts: row?.starts ?? raceLog.filter((race) => !race.isDisqualified).length,
    wins: row?.wins ?? raceLog.filter((race) => !race.isDisqualified && race.finishPosition === 1).length,
    badges: row?.badges ?? [],
    projectedPayout: row?.projectedPayout ?? 0,
    pointsToNextTier: row?.pointsToNextTier ?? 0,
    eligible: nomination.status === "eligible" && nomination.qtr_sustaining_paid,
    qtrSustainingPaid: nomination.qtr_sustaining_paid,
    studFeeMultiplier: handicap.studFeeMultiplier,
    conceptionYear: handicap.conceptionYear,
    advertisedStudFee: handicap.advertisedStudFee,
    studFeeNeeded: handicap.studFeeNeeded,
    studFeeFlag: handicap.flag,
    nominationFeePaid: nomination.nomination_fee_paid,
    nominationStatus: nomination.status,
    sustainingPaidOn: eligibility.sustainingPaidOn,
    registrationNumber: nomination.registration_number,
    races: raceLog,
    ownerName: connections.ownerName,
    breederName: connections.breederName,
    stallionFarmName: connections.stallionFarmName,
    trainerName: connections.trainerName,
    jockeyName: connections.jockeyName,
    earnedPayout: connections.earnedPayout,
  };
}
