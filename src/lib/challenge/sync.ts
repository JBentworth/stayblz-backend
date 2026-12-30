import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { computeRacePoints } from "./points";
import { resolveStudFeeHandicap } from "./studFee";
import { normalizeStoredBreed, type ChallengeBreed } from "./breed";
import { nudgeSustainingFee } from "./notify";
import { persistProvisionalPayouts } from "./ranking";
import { equibaseClient, foldHorseName, type EquibaseResult } from "./equibase";
import { quarterForDate } from "./quarters";
import { parseChallengePeriod, periodDateBounds, yearBounds, type ChallengePeriod } from "./period";
import { loadStayblzStarts, type NominatedHorse, type StayblzRaceStart } from "./stayblz";
import { utahToday } from "../appTime";

export type ChallengeSyncSource = "stayblz" | "fixture" | "equibase";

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
  sireSlotId: string | null;
  breed: ChallengeBreed;
  nomination: {
    status: string;
    qtrSustainingPaid: boolean;
    sustainingPaidOn: string | null;
  };
};

async function loadMatchIndex(): Promise<HorseMatch[]> {
  const withBreed = await supabase
    .from("challenge_nominations")
    .select("horse_id,sire_slot_id,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,equibase_horse_id,breed")
    .limit(2000);
  const nominationsResult =
    withBreed.error && schemaMissing(withBreed.error)
      ? await supabase
          .from("challenge_nominations")
          .select("horse_id,sire_slot_id,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,equibase_horse_id")
          .limit(2000)
      : withBreed;
  const { data: nominations, error } = nominationsResult;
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
        sireSlotId: nomination.sire_slot_id ?? null,
        breed: normalizeStoredBreed((nomination as { breed?: string }).breed),
        nomination: {
          status: nomination.status,
          qtrSustainingPaid: nomination.qtr_sustaining_paid,
          sustainingPaidOn: nomination.sustaining_paid_on,
        },
      },
    ];
  });
}

async function loadNominatedHorses(): Promise<NominatedHorse[]> {
  const { data: nominations, error } = await supabase
    .from("challenge_nominations")
    .select("horse_id,foal_year,registration_number,equibase_horse_id,sire_slot_id")
    .limit(2000);
  throwIfMissing(error);
  const horseIds = (nominations ?? []).map((row) => row.horse_id);
  const slotIds = [...new Set((nominations ?? []).map((row) => row.sire_slot_id))];
  const { data: horses, error: horseError } = horseIds.length
    ? await supabase
        .from("owner_horses")
        .select("id,name,foaled_year,sire,registration_number,formfav_key")
        .in("id", horseIds)
        .limit(2000)
    : { data: [], error: null };
  throwIfMissing(horseError);
  const { data: slots, error: slotError } = slotIds.length
    ? await supabase.from("challenge_stallion_slots").select("id,stallion_name").in("id", slotIds).limit(500)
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
        sireName: horse.sire || slotById.get(nomination.sire_slot_id)?.stallion_name || "",
        registrationNumber: nomination.registration_number || horse.registration_number || null,
        equibaseHorseId: nomination.equibase_horse_id,
        formfavKey: horse.formfav_key ?? null,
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

type ScoredStart = {
  horse: HorseMatch;
  trackCode: string;
  trackName: string | null;
  raceDate: string;
  raceNumber: number;
  raceClass: string;
  finishPosition: number;
  fieldSize: number;
  officialEarnings: number;
  speedIndex: number | null;
  chartPdfUrl: string | null;
  isDisqualified: boolean;
};

async function upsertScoredStart(start: ScoredStart, rules: Awaited<ReturnType<typeof loadChallengeConfig>>["rules"]) {
  const handicap = await resolveStudFeeHandicap({
    horseId: start.horse.horseId,
    foalYear: start.horse.foalYear,
    breed: start.horse.breed,
    sireSlotId: start.horse.sireSlotId,
    rules,
  });
  const breakdown = computeRacePoints(
    {
      finishPosition: start.finishPosition,
      fieldSize: start.fieldSize,
      raceClass: start.raceClass,
      isDisqualified: start.isDisqualified,
      studFeeMultiplier: handicap.studFeeMultiplier,
      conceptionYear: handicap.conceptionYear,
      advertisedStudFee: handicap.advertisedStudFee,
      studFeeNeeded: handicap.studFeeNeeded,
    },
    rules,
    start.horse.nomination,
    start.raceDate,
  );
  if (!breakdown.eligible && breakdown.reason !== "disqualified") {
    nudgeSustainingFee({
      ownerUserId: start.horse.ownerId,
      horseId: start.horse.horseId,
      horseName: start.horse.horseName,
      raceDate: start.raceDate,
      reason: breakdown.reason ?? "ineligible",
    });
  }

  const { data: existing, error: existingError } = await supabase
    .from("challenge_race_results")
    .select("id")
    .eq("horse_id", start.horse.horseId)
    .eq("race_date", start.raceDate)
    .eq("track_code", start.trackCode)
    .eq("race_number", start.raceNumber)
    .maybeSingle();
  throwIfMissing(existingError);

  const row = {
    horse_id: start.horse.horseId,
    quarter_id: quarterForDate(start.raceDate),
    track_code: start.trackCode,
    track_name: start.trackName,
    race_date: start.raceDate,
    race_number: start.raceNumber,
    race_class: start.raceClass,
    finish_position: start.finishPosition,
    field_size: start.fieldSize,
    official_earnings: start.officialEarnings,
    speed_index: start.speedIndex,
    points_awarded: breakdown.pointsAwarded,
    chart_pdf_url: start.chartPdfUrl,
    is_disqualified: start.isDisqualified,
    stud_fee_multiplier: breakdown.studFeeMultiplier,
    conception_year: breakdown.conceptionYear,
    advertised_stud_fee: breakdown.advertisedStudFee,
    stud_fee_needed: breakdown.studFeeNeeded,
  };

  const write = async (payload: Record<string, unknown>) => {
    if (existing?.id) {
      return supabase.from("challenge_race_results").update(payload).eq("id", existing.id);
    }
    return supabase.from("challenge_race_results").insert(payload);
  };

  const written = await write(row);
  if (written.error && schemaMissing(written.error)) {
    const { stud_fee_multiplier: _m, conception_year: _y, advertised_stud_fee: _f, stud_fee_needed: _n, ...legacy } = row;
    const retry = await write(legacy);
    throwIfMissing(retry.error);
    return;
  }
  throwIfMissing(written.error);
}

async function recordSyncRun(input: {
  raceDate: string;
  source: string;
  fetched: number;
  matched: number;
  upserted: number;
  unmatched: number;
}) {
  const { error } = await supabase.from("challenge_sync_runs").insert({
    race_date: input.raceDate,
    source: input.source,
    fetched: input.fetched,
    matched: input.matched,
    upserted: input.upserted,
    unmatched: input.unmatched,
  });
  throwIfMissing(error);
}

async function refreshQuarters(quarters: string[]) {
  for (const quarter of [...new Set(quarters)]) {
    await persistProvisionalPayouts(quarter);
  }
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
    await upsertScoredStart(
      {
        horse,
        trackCode: result.trackCode,
        trackName: result.trackName,
        raceDate: result.raceDate,
        raceNumber: result.raceNumber,
        raceClass: result.raceClass,
        finishPosition: result.finishPosition,
        fieldSize: result.fieldSize,
        officialEarnings: result.officialEarnings,
        speedIndex: result.speedIndex,
        chartPdfUrl: result.chartPdfUrl,
        isDisqualified: result.isDisqualified,
      },
      config.rules,
    );
    upserted += 1;
  }

  await persistProvisionalPayouts(config.activeQuarter);
  await recordSyncRun({
    raceDate,
    source: (process.env.EQUIBASE_API_KEY ?? "").trim() ? "equibase" : "fixture",
    fetched: results.length,
    matched,
    upserted,
    unmatched,
  });

  return { raceDate, source: (process.env.EQUIBASE_API_KEY ?? "").trim() ? "equibase" : "fixture", fetched: results.length, matched, upserted, unmatched };
}

function stayblzRange(input: { raceDate?: string; period?: ChallengePeriod; from?: string; to?: string }) {
  if (input.raceDate) return { from: input.raceDate, to: input.raceDate, raceDate: input.raceDate };
  if (input.from && input.to) return { from: input.from, to: input.to, raceDate: input.to };
  if (input.period) {
    const bounds = periodDateBounds(input.period);
    return { from: bounds.start, to: bounds.end, raceDate: bounds.end };
  }
  const today = utahToday();
  const year = Number(today.slice(0, 4));
  const bounds = yearBounds(year);
  return { from: bounds.start, to: today < bounds.end ? today : bounds.end, raceDate: today };
}

export async function syncStayblzResults(input: { raceDate?: string; period?: ChallengePeriod; from?: string; to?: string } = {}) {
  const config = await loadChallengeConfig();
  const range = stayblzRange(input);
  const nominated = await loadNominatedHorses();
  const index = await loadMatchIndex();
  const indexByHorse = new Map(index.map((row) => [row.horseId, row]));
  const starts = await loadStayblzStarts(nominated, range.from, range.to);
  let matched = 0;
  let upserted = 0;
  let unmatched = 0;
  const quarters = new Set<string>();

  for (const start of starts) {
    const horse = indexByHorse.get(start.horseId);
    if (!horse) {
      unmatched += 1;
      continue;
    }
    matched += 1;
    await upsertScoredStart(stayblzToScored(start, horse), config.rules);
    upserted += 1;
    quarters.add(quarterForDate(start.raceDate));
  }

  await refreshQuarters(quarters.size ? [...quarters] : [config.activeQuarter]);
  await recordSyncRun({
    raceDate: range.raceDate,
    source: "stayblz",
    fetched: starts.length,
    matched,
    upserted,
    unmatched,
  });

  return {
    raceDate: range.raceDate,
    from: range.from,
    to: range.to,
    source: "stayblz" as const,
    fetched: starts.length,
    matched,
    upserted,
    unmatched,
  };
}

function stayblzToScored(start: StayblzRaceStart, horse: HorseMatch): ScoredStart {
  return {
    horse,
    trackCode: start.trackCode,
    trackName: start.trackName,
    raceDate: start.raceDate,
    raceNumber: start.raceNumber,
    raceClass: start.raceClass,
    finishPosition: start.finishPosition,
    fieldSize: start.fieldSize,
    officialEarnings: start.officialEarnings,
    speedIndex: null,
    chartPdfUrl: null,
    isDisqualified: start.isDisqualified,
  };
}

export function resolveSyncSource(raw: unknown): ChallengeSyncSource {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "fixture" || value === "equibase" || value === "stayblz") return value;
  return "stayblz";
}

export async function syncChallengeNight(input: { raceDate?: string; source?: unknown; period?: string; quarter?: string }) {
  const source = resolveSyncSource(input.source);
  const raceDate = input.raceDate || priorRaceDate(utahToday());
  if (source === "fixture" || source === "equibase") return syncEquibaseNight(raceDate);
  const config = await loadChallengeConfig();
  if ((input.period || input.quarter) && !input.raceDate) {
    const period = parseChallengePeriod({ period: input.period, quarter: input.quarter }, config.activeQuarter);
    return syncStayblzResults({ period: period ?? undefined });
  }
  return syncStayblzResults({ raceDate: input.raceDate || raceDate });
}

export async function refreshChallengeFromStayblz(input: { raceDate?: string } = {}) {
  try {
    if (input.raceDate) return await syncStayblzResults({ raceDate: input.raceDate });
    const today = utahToday();
    return await syncStayblzResults({ from: yearBounds(Number(today.slice(0, 4))).start, to: today });
  } catch (error) {
    if (error instanceof ChallengeUnavailable) return null;
    if (schemaMissing(error as { code?: string; message?: string })) return null;
    console.error("[challenge] Stayblz standings refresh skipped:", error instanceof Error ? error.message : "no detail");
    return null;
  }
}

export function queueChallengeRefresh(input: { raceDate?: string } = {}) {
  void refreshChallengeFromStayblz(input);
}

let scheduleStop: (() => void) | null = null;

/** Periodic YTD refresh while the server is awake. Tests call sync themselves. */
export function startChallengeSchedule() {
  if (scheduleStop || process.env.NODE_ENV === "test") return false;
  const tick = () => queueChallengeRefresh();
  const timer = setInterval(tick, 6 * 60 * 60 * 1000);
  timer.unref?.();
  const boot = setTimeout(tick, 20_000);
  boot.unref?.();
  scheduleStop = () => {
    clearInterval(timer);
    clearTimeout(boot);
    scheduleStop = null;
  };
  return true;
}

export function priorRaceDate(today: string): string {
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}
