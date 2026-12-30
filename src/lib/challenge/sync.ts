import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { computeRacePoints } from "./points";
import { nudgeSustainingFee } from "./notify";
import { persistProvisionalPayouts } from "./ranking";
import { foldHorseName, type EquibaseResult } from "./equibase";
import { quarterForDate } from "./quarters";
import { parseChallengePeriod, periodDateBounds, yearBounds, type ChallengePeriod } from "./period";
import { matchNominatedHorse, type NominatedHorse } from "./stayblz";
import { utahToday, APP_ZONE } from "../appTime";
import { loadNominatedHorses } from "./nominated";
import { defaultGatherSources, fetchChallengeSourceStarts } from "./gatherResults";
import { mergeChallengeStarts } from "./mergeResults";
import {
  parseChallengeResultSource,
  type ChallengeResultSource,
  type ChallengeSourceOutcome,
  type NormalizedChallengeStart,
} from "./resultsProvider";

export type ChallengeSyncSource = "stayblz" | "fixture" | "equibase" | "racing_api" | "merged";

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
  resultSource: string;
};

async function writeRaceResult(row: Record<string, unknown>, existingId: string | undefined) {
  if (existingId) {
    const { error } = await supabase.from("challenge_race_results").update(row).eq("id", existingId);
    if (error && schemaMissing(error) && "result_source" in row) {
      const { result_source: _source, ...without } = row;
      const retry = await supabase.from("challenge_race_results").update(without).eq("id", existingId);
      throwIfMissing(retry.error);
      return;
    }
    throwIfMissing(error);
    return;
  }
  const { error } = await supabase.from("challenge_race_results").insert(row);
  if (error && schemaMissing(error) && "result_source" in row) {
    const { result_source: _source, ...without } = row;
    const retry = await supabase.from("challenge_race_results").insert(without);
    throwIfMissing(retry.error);
    return;
  }
  throwIfMissing(error);
}

async function upsertScoredStart(start: ScoredStart, rules: Awaited<ReturnType<typeof loadChallengeConfig>>["rules"]) {
  const breakdown = computeRacePoints(
    {
      finishPosition: start.finishPosition,
      fieldSize: start.fieldSize,
      raceClass: start.raceClass,
      isDisqualified: start.isDisqualified,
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
    result_source: start.resultSource,
  };

  await writeRaceResult(row, existing?.id);
}

async function recordSyncRun(input: {
  raceDate: string;
  source: string;
  fetched: number;
  matched: number;
  upserted: number;
  unmatched: number;
  status?: string;
  detail?: string | null;
}) {
  const row = {
    race_date: input.raceDate,
    source: input.source,
    fetched: input.fetched,
    matched: input.matched,
    upserted: input.upserted,
    unmatched: input.unmatched,
    status: input.status ?? "ok",
    detail: input.detail ?? null,
  };
  const { error } = await supabase.from("challenge_sync_runs").insert(row);
  if (error && schemaMissing(error)) {
    const { status: _status, detail: _detail, ...without } = row;
    const retry = await supabase.from("challenge_sync_runs").insert(without);
    throwIfMissing(retry.error);
    return;
  }
  throwIfMissing(error);
}

async function refreshQuarters(quarters: string[]) {
  for (const quarter of [...new Set(quarters)]) {
    await persistProvisionalPayouts(quarter);
  }
}

function matchNormalizedStart(
  start: NormalizedChallengeStart,
  nominated: NominatedHorse[],
  index: HorseMatch[],
): HorseMatch | null {
  if (start.horseId) {
    const byId = index.find((row) => row.horseId === start.horseId);
    if (byId) return byId;
  }
  const named = matchNominatedHorse(nominated, {
    horseId: start.horseId,
    horseName: start.horseName,
    sireName: start.sireName,
    foalYear: start.foalYear,
    registrationNumber: start.registrationNumber,
    equibaseHorseId: start.equibaseHorseId,
  });
  if (named) return index.find((row) => row.horseId === named.horseId) ?? null;
  if (start.source === "equibase" || start.source === "fixture") {
    return matchEquibaseResult(
      {
        equibaseHorseId: start.equibaseHorseId,
        horseName: start.horseName,
        sireId: start.sireId,
        foalYear: start.foalYear,
        trackCode: start.trackCode,
        trackName: start.trackName,
        raceDate: start.raceDate,
        raceNumber: start.raceNumber,
        raceClass: start.raceClass,
        finishPosition: start.finishPosition,
        fieldSize: start.fieldSize,
        officialEarnings: start.officialEarnings,
        speedIndex: start.speedIndex,
        chartPdfUrl: start.chartPdfUrl,
        isDisqualified: start.isDisqualified,
      },
      index,
    );
  }
  return null;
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

export async function syncChallengeSources(input: {
  sources: ChallengeResultSource[];
  raceDate?: string;
  period?: ChallengePeriod;
  from?: string;
  to?: string;
  label?: ChallengeSyncSource;
}) {
  const config = await loadChallengeConfig();
  const range = stayblzRange(input);
  const nominated = await loadNominatedHorses();
  const index = await loadMatchIndex();
  const gathered = await fetchChallengeSourceStarts({
    sources: input.sources,
    from: range.from,
    to: range.to,
    nominated,
  });

  const matchedStarts: NormalizedChallengeStart[] = [];
  const unmatchedBySource = new Map<string, number>();
  for (const start of gathered.starts) {
    const horse = matchNormalizedStart(start, nominated, index);
    if (!horse) {
      unmatchedBySource.set(start.source, (unmatchedBySource.get(start.source) ?? 0) + 1);
      continue;
    }
    matchedStarts.push({ ...start, horseId: horse.horseId, horseName: horse.horseName });
  }

  const merged = mergeChallengeStarts(matchedStarts);
  const indexByHorse = new Map(index.map((row) => [row.horseId, row]));
  let matched = 0;
  let upserted = 0;
  const quarters = new Set<string>();
  const upsertedBySource = new Map<string, number>();
  const matchedBySource = new Map<string, number>();

  for (const start of matchedStarts) {
    matchedBySource.set(start.source, (matchedBySource.get(start.source) ?? 0) + 1);
  }

  for (const start of merged) {
    const horse = start.horseId ? indexByHorse.get(start.horseId) : null;
    if (!horse) continue;
    matched += 1;
    await upsertScoredStart(
      {
        horse,
        trackCode: start.trackCode,
        trackName: start.trackName,
        raceDate: start.raceDate,
        raceNumber: start.raceNumber,
        raceClass: start.raceClass,
        finishPosition: start.finishPosition,
        fieldSize: start.fieldSize,
        officialEarnings: start.officialEarnings,
        speedIndex: start.speedIndex,
        chartPdfUrl: start.chartPdfUrl,
        isDisqualified: start.isDisqualified,
        resultSource: start.source,
      },
      config.rules,
    );
    upserted += 1;
    upsertedBySource.set(start.source, (upsertedBySource.get(start.source) ?? 0) + 1);
    quarters.add(quarterForDate(start.raceDate));
  }

  const outcomes: ChallengeSourceOutcome[] = gathered.outcomes.map((outcome) => ({
    ...outcome,
    matched: matchedBySource.get(outcome.source) ?? 0,
    upserted: upsertedBySource.get(outcome.source) ?? 0,
    unmatched: unmatchedBySource.get(outcome.source) ?? 0,
  }));

  await refreshQuarters(quarters.size ? [...quarters] : [config.activeQuarter]);
  for (const outcome of outcomes) {
    await recordSyncRun({
      raceDate: range.raceDate,
      source: outcome.source,
      fetched: outcome.fetched,
      matched: outcome.matched,
      upserted: outcome.upserted,
      unmatched: outcome.unmatched,
      status: outcome.status,
      detail: outcome.reason,
    });
  }

  const unmatched = outcomes.reduce((sum, outcome) => sum + outcome.unmatched, 0);
  const fetched = outcomes.reduce((sum, outcome) => sum + outcome.fetched, 0);
  const label = input.label ?? (input.sources.length === 1 ? (input.sources[0] as ChallengeSyncSource) : "merged");
  return {
    raceDate: range.raceDate,
    from: range.from,
    to: range.to,
    source: label,
    fetched,
    matched,
    upserted,
    unmatched,
    sources: outcomes,
  };
}

export async function syncEquibaseNight(raceDate: string) {
  return syncChallengeSources({ sources: ["fixture"], raceDate, label: (process.env.EQUIBASE_API_KEY ?? "").trim() ? "equibase" : "fixture" });
}

export async function syncStayblzResults(input: { raceDate?: string; period?: ChallengePeriod; from?: string; to?: string } = {}) {
  return syncChallengeSources({ sources: ["stayblz"], ...input, label: "stayblz" });
}

export function resolveSyncSource(raw: unknown): ChallengeSyncSource {
  const parsed = parseChallengeResultSource(raw);
  if (parsed === "fixture" || parsed === "equibase" || parsed === "stayblz" || parsed === "racing_api") return parsed;
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "merged" || value === "all") return "merged";
  return "merged";
}

export async function syncChallengeNight(input: { raceDate?: string; source?: unknown; period?: string; quarter?: string }) {
  const source = resolveSyncSource(input.source);
  const raceDate = input.raceDate || priorRaceDate(utahToday());
  const config = await loadChallengeConfig();
  const period =
    (input.period || input.quarter) && !input.raceDate
      ? parseChallengePeriod({ period: input.period, quarter: input.quarter }, config.activeQuarter)
      : null;
  const range = period ? { period } : { raceDate: input.raceDate || raceDate };

  if (source === "fixture") return syncChallengeSources({ sources: ["fixture"], ...range, label: "fixture" });
  if (source === "equibase") return syncChallengeSources({ sources: ["equibase"], ...range, label: "equibase" });
  if (source === "stayblz") return syncStayblzResults(range);
  if (source === "racing_api") return syncChallengeSources({ sources: ["racing_api"], ...range, label: "racing_api" });
  return syncChallengeSources({ sources: defaultGatherSources(), ...range, label: "merged" });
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

export async function refreshChallengeNightly(input: { raceDate?: string } = {}) {
  try {
    const raceDate = input.raceDate || priorRaceDate(utahToday());
    return await syncChallengeSources({ sources: defaultGatherSources(), raceDate, label: "merged" });
  } catch (error) {
    if (error instanceof ChallengeUnavailable) return null;
    if (schemaMissing(error as { code?: string; message?: string })) return null;
    console.error("[challenge] nightly results sync skipped:", error instanceof Error ? error.message : "no detail");
    return null;
  }
}

export function queueChallengeRefresh(input: { raceDate?: string } = {}) {
  void refreshChallengeFromStayblz(input);
}

export function denverHour(now: number | Date = Date.now()): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, hour: "numeric", hourCycle: "h23" }).format(now));
}

/** Nightly merged sync is due from 2:00 AM America/Denver, once per Utah day. A late start still catches up. */
export function challengeNightlyDue(now: number | Date = Date.now(), lastRunDay: string | null = null): string | null {
  const day = utahToday(now);
  if (lastRunDay === day) return null;
  if (denverHour(now) < 2) return null;
  return day;
}

let scheduleStop: (() => void) | null = null;
let lastNightlyDay: string | null = null;

/** Boot YTD Stayblz refresh, 6-hour Stayblz refresh, and a 2:00 AM America/Denver merged nightly sync. Tests call sync themselves. */
export function startChallengeSchedule() {
  if (scheduleStop || process.env.NODE_ENV === "test") return false;
  const tick = () => queueChallengeRefresh();
  const timer = setInterval(tick, 6 * 60 * 60 * 1000);
  timer.unref?.();
  const boot = setTimeout(tick, 20_000);
  boot.unref?.();
  const runNightly = () => {
    const day = challengeNightlyDue(Date.now(), lastNightlyDay);
    if (!day) return;
    lastNightlyDay = day;
    void refreshChallengeNightly();
  };
  const nightly = setInterval(runNightly, 60_000);
  nightly.unref?.();
  const nightlyBoot = setTimeout(runNightly, 25_000);
  nightlyBoot.unref?.();
  scheduleStop = () => {
    clearInterval(timer);
    clearTimeout(boot);
    clearInterval(nightly);
    clearTimeout(nightlyBoot);
    scheduleStop = null;
  };
  return true;
}

export function priorRaceDate(today: string): string {
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}
