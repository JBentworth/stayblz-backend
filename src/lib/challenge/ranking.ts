import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { utahToday } from "../appTime";
import { ChallengeUnavailable, loadChallengeConfig, roundMoney, roundPoints } from "./config";
import { divisionForHorse, isChallengeDivision } from "./divisions";
import { awardForRank, poolFromInflows, projectedPayoutForRank, splitAward } from "./payouts";
import { daysRemaining, quarterBounds } from "./quarters";
import { parseChallengePeriod, yearBounds, type ChallengePeriod } from "./period";
import { connectionsFor, loadHorseConnections } from "./connections";
import {
  breedMatches,
  normalizeStoredBreed,
  selectWithBreedFallback,
  type ChallengeBreed,
  type ChallengeBreedFilter,
} from "./breed";
import { CHALLENGE_DIVISIONS } from "./types";
import type { ChallengeConfig, ChallengeDivision } from "./types";
import { challengeReadKey, rememberChallengeRead } from "./readCache";
import { loadHorseHandicaps, missingStudFeeHandicap, type StudFeeHandicap } from "./studFee";

type HorseRow = {
  id: string;
  name: string;
  sex: string;
  foaled_year: number | null;
  sire: string;
  dam: string;
  dam_sire: string | null;
  owner_id: string;
  trainer: string | null;
  formfav_key: string | null;
};

type NominationRow = {
  id: string;
  horse_id: string;
  sire_slot_id: string;
  dam_name: string;
  foal_year: number;
  status: string;
  qtr_sustaining_paid: boolean;
  sustaining_paid_on: string | null;
  active_quarter: string | null;
  breeder_user_id: string | null;
  breed: ChallengeBreed;
};

type RaceRow = {
  horse_id: string;
  quarter_id: string;
  track_code: string;
  track_name: string | null;
  race_date: string;
  race_class: string | null;
  finish_position: number;
  points_awarded: number | string;
  is_disqualified: boolean;
  stud_fee_multiplier?: number | string | null;
  conception_year?: number | null;
  advertised_stud_fee?: number | string | null;
  stud_fee_needed?: boolean | null;
};

type SlotRow = {
  id: string;
  stallion_name: string;
  status: string;
  breed: ChallengeBreed;
};

export type LeaderboardRow = {
  rank: number;
  rankDelta: number;
  horseId: string;
  horseName: string;
  sireName: string;
  damName: string;
  damSire: string | null;
  sex: string;
  foalYear: number;
  totalPoints: number;
  starts: number;
  wins: number;
  lastRace: {
    date: string;
    trackCode: string;
    trackName: string | null;
    finishPosition: number;
    raceClass: string | null;
    studFeeMultiplier: number;
    pointsAwarded: number;
  } | null;
  raceStarts: Array<{
    date: string;
    trackCode: string;
    trackName: string | null;
    finishPosition: number;
    raceClass: string | null;
    pointsAwarded: number;
    studFeeMultiplier: number;
    conceptionYear: number | null;
    advertisedStudFee: number | null;
    studFeeNeeded: boolean;
    isDisqualified: boolean;
  }>;
  studFeeMultiplier: number;
  conceptionYear: number | null;
  advertisedStudFee: number | null;
  studFeeNeeded: boolean;
  studFeeFlag: "stud fee needed" | null;
  badges: string[];
  projectedPayout: number;
  pointsToNextTier: number;
  eligible: boolean;
  qtrSustainingPaid: boolean;
  ownerName: string | null;
  breederName: string | null;
  stallionFarmName: string | null;
  trainerName: string | null;
  jockeyName: string | null;
  earnedPayout: number;
  breed: ChallengeBreed;
  division: ChallengeDivision;
};

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

function asNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function asDate(value: unknown): string {
  return String(value ?? "").slice(0, 10);
}

async function loadAll<T>(table: string, columns: string, filters: (query: any) => any): Promise<T[]> {
  const query = filters(supabase.from(table).select(columns));
  const { data, error } = await query.limit(5000);
  throwIfMissing(error);
  return (data ?? []) as T[];
}

function badgesFor(input: {
  nomination: NominationRow;
  races: RaceRow[];
}): string[] {
  const badges: string[] = [];
  const official = input.races.filter((race) => !race.is_disqualified).sort((a, b) => a.race_date.localeCompare(b.race_date));
  if (input.nomination.status === "eligible" && input.nomination.qtr_sustaining_paid) badges.push("Eligible");
  if (!input.nomination.qtr_sustaining_paid) badges.push("Pending Sustaining Fee");
  if (official.some((race) => race.finish_position === 1)) badges.push("Track Record");
  if (
    official.some(
      (race) =>
        race.finish_position === 1 &&
        /\bstakes\b|\bgraded\b|\bfuturity\b|\bderby\b/i.test(String(race.race_class ?? "")),
    )
  ) {
    badges.push("Stakes Winner");
  }
  const lastThree = official.slice(-3);
  if (lastThree.length === 3 && lastThree.every((race) => race.finish_position <= 3)) badges.push("Hot Streak");
  return badges;
}

function compareHorses(a: { totalPoints: number; wins: number; starts: number; horseName: string }, b: typeof a) {
  if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints;
  if (b.wins !== a.wins) return b.wins - a.wins;
  if (a.starts !== b.starts) return a.starts - b.starts;
  return a.horseName.localeCompare(b.horseName);
}

function resolvePeriod(quarterId: string | undefined, periodId: string | undefined, activeQuarter: string): ChallengePeriod {
  return parseChallengePeriod({ quarter: quarterId, period: periodId }, activeQuarter) ?? parseChallengePeriod({}, activeQuarter)!;
}

function emptyBreedCounts() {
  return {
    QH: { activeHorses: 0, stallionSlots: 0 },
    TB: { activeHorses: 0, stallionSlots: 0 },
  };
}

type LedgerRow = { amount: number | string; quarter_id: string };

type PoolInputs = {
  ledger: LedgerRow[];
  slots: Array<{ id: string; status: string; breed: ChallengeBreed }>;
  nominations: Array<{ id: string; horse_id: string; status: string; active_quarter: string | null; breed: ChallengeBreed }>;
};

async function loadPoolInputsUncached(period: ChallengePeriod): Promise<PoolInputs> {
  const [ledger, slots, nominations] = await Promise.all([
    loadAll<LedgerRow>("challenge_fee_ledger", "amount,quarter_id", (query) =>
      period.kind === "ytd" ? query.in("quarter_id", period.quarters) : query.eq("quarter_id", period.id),
    ),
    selectWithBreedFallback<{ id: string; status: string }>(
      "challenge_stallion_slots",
      "id,status,breed",
      "id,status",
      (query) => query.in("status", ["active", "grace_period"]),
    ),
    selectWithBreedFallback<{
      id: string;
      horse_id: string;
      status: string;
      active_quarter: string | null;
    }>(
      "challenge_nominations",
      "id,horse_id,status,breed,active_quarter",
      "id,horse_id,status,active_quarter",
      (query) => query,
    ),
  ]);
  return { ledger, slots, nominations };
}

async function loadPoolInputs(period: ChallengePeriod): Promise<PoolInputs> {
  return rememberChallengeRead(
    challengeReadKey("ranking", { quarter: `pool-${period.id}`, period: period.kind }),
    () => loadPoolInputsUncached(period),
  );
}

function poolSummaryFromBundle(
  period: ChallengePeriod,
  breedFilter: ChallengeBreedFilter,
  config: ChallengeConfig,
  bundle: PoolInputs,
) {
  const quarter = period.id;
  const bounds = period.kind === "ytd" ? yearBounds(period.year) : quarterBounds(period.id);
  if (!bounds) throw new ChallengeUnavailable("That quarter is not valid.");
  const slots = bundle.slots;
  const breeds = emptyBreedCounts();
  for (const slot of slots) breeds[slot.breed].stallionSlots += 1;
  const scopedHorseIds = new Set<string>();
  for (const nomination of bundle.nominations) {
    if (nomination.status === "lapsed") continue;
    breeds[nomination.breed].activeHorses += 1;
    if (!breedMatches(nomination.breed, breedFilter)) continue;
    const activeQuarter = String(nomination.active_quarter ?? "").trim();
    if (activeQuarter && !period.quarters.includes(activeQuarter)) continue;
    scopedHorseIds.add(nomination.horse_id || nomination.id);
  }
  const filteredSlots = slots.filter((slot) => breedMatches(slot.breed, breedFilter));
  const grossInflows = roundMoney(bundle.ledger.reduce((sum, row) => sum + asNumber(row.amount), 0));
  const { bonusPool, adminReserve } = poolFromInflows(grossInflows, config);
  const today = utahToday();
  const currentQuarter = period.quarters.includes(config.activeQuarter) ? config.activeQuarter : period.quarters[period.quarters.length - 1];
  return {
    quarter,
    period: period.kind,
    year: period.year,
    quartersIncluded: period.quarters,
    grossInflows,
    bonusPool,
    adminReserve,
    pursePoolSplit: config.pursePoolSplit,
    adminReserveSplit: config.adminReserveSplit,
    activeStallionSlots: breedFilter === "ALL" ? slots.length : filteredSlots.length,
    activeNominatedHorses: scopedHorseIds.size,
    maxStallionSlots: config.maxStallionSlots,
    daysRemaining: period.kind === "ytd" ? Math.max(0, Math.round((Date.parse(`${bounds.end}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)) : daysRemaining(period.id, today),
    quarterStartsOn: bounds.start,
    quarterEndsOn: bounds.end,
    currentQuarter,
    breed: breedFilter,
    breeds,
  };
}

export async function loadPoolSummary(
  quarterId?: string,
  periodId?: string,
  breedFilter: ChallengeBreedFilter = "ALL",
  preloaded?: ChallengeConfig,
) {
  const config = preloaded ?? (await loadChallengeConfig());
  const period = resolvePeriod(quarterId, periodId, config.activeQuarter);
  const bundle = await loadPoolInputs(period);
  return poolSummaryFromBundle(period, breedFilter, config, bundle);
}

type RankSnapshotRow = {
  horse_id: string;
  previous_rank: number | null;
  current_rank: number;
  division?: string;
};

type LeaderboardInputs = {
  nominations: NominationRow[];
  horses: HorseRow[];
  races: RaceRow[];
  slots: SlotRow[];
  snapshots: RankSnapshotRow[];
  handicaps: Map<string, StudFeeHandicap>;
};

async function loadLeaderboardInputsUncached(period: ChallengePeriod): Promise<LeaderboardInputs> {
  const [nominations, races, slots, snapshots] = await Promise.all([
    selectWithBreedFallback<Omit<NominationRow, "breed">>(
      "challenge_nominations",
      "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,active_quarter,breeder_user_id,breed",
      "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,active_quarter,breeder_user_id",
      (query) => query,
    ),
    loadRaceRows(period),
    selectWithBreedFallback<Omit<SlotRow, "breed">>(
      "challenge_stallion_slots",
      "id,stallion_name,status,breed",
      "id,stallion_name,status",
      (query) => query,
    ),
    loadAll<RankSnapshotRow>(
      "challenge_rank_snapshots",
      "horse_id,previous_rank,current_rank,division",
      (query) => {
        const scoped = period.kind === "ytd" ? query.in("quarter_id", period.quarters) : query.eq("quarter_id", period.id);
        return scoped.in("division", [...CHALLENGE_DIVISIONS]);
      },
    ),
  ]);
  const horseIds = nominations.map((row) => row.horse_id);
  const horses = horseIds.length
    ? await loadAll<HorseRow>("owner_horses", "id,name,sex,foaled_year,sire,dam,dam_sire,owner_id,trainer,formfav_key", (query) => query.in("id", horseIds))
    : [];
  const handicaps = await loadHorseHandicaps(horseIds);
  return { nominations, horses, races, slots, snapshots, handicaps };
}

async function loadRaceRows(period: ChallengePeriod): Promise<RaceRow[]> {
  const columnsWithFee =
    "horse_id,quarter_id,track_code,track_name,race_date,race_class,finish_position,points_awarded,is_disqualified,stud_fee_multiplier,conception_year,advertised_stud_fee,stud_fee_needed";
  const columnsWithoutFee =
    "horse_id,quarter_id,track_code,track_name,race_date,race_class,finish_position,points_awarded,is_disqualified";
  const filter = (query: any) => (period.kind === "ytd" ? query.in("quarter_id", period.quarters) : query.eq("quarter_id", period.id));
  try {
    return await loadAll<RaceRow>("challenge_race_results", columnsWithFee, filter);
  } catch (error) {
    if (!(error instanceof ChallengeUnavailable) && !schemaMissing(error as { code?: string; message?: string })) throw error;
    return loadAll<RaceRow>("challenge_race_results", columnsWithoutFee, filter);
  }
}

async function loadLeaderboardInputs(period: ChallengePeriod, _divisions?: ChallengeDivision[]): Promise<LeaderboardInputs> {
  return rememberChallengeRead(
    challengeReadKey("ranking", { quarter: period.id, period: period.kind }),
    () => loadLeaderboardInputsUncached(period),
  );
}

function rankedDivisionFromInputs(
  period: ChallengePeriod,
  division: ChallengeDivision,
  config: ChallengeConfig,
  bonusPool: number,
  breedFilter: ChallengeBreedFilter,
  inputs: LeaderboardInputs,
) {
  const quarter = period.kind === "ytd" ? `${period.year}-Q1` : period.id;
  const { nominations, horses, races, slots } = inputs;
  if (!nominations.length) return [] as LeaderboardRow[];
  const snapshots = inputs.snapshots.filter((row) => !row.division || row.division === division);

  const horseById = new Map(horses.map((horse) => [horse.id, horse]));
  const slotById = new Map(slots.map((slot) => [slot.id, slot]));
  const racesByHorse = new Map<string, RaceRow[]>();
  for (const race of races) {
    const list = racesByHorse.get(race.horse_id) ?? [];
    list.push(race);
    racesByHorse.set(race.horse_id, list);
  }
  const previousByHorse = new Map(snapshots.map((row) => [row.horse_id, row.previous_rank]));

  const scored: Array<{
    horseId: string;
    horseName: string;
    sireName: string;
    damName: string;
    damSire: string | null;
    sex: string;
    foalYear: number;
    totalPoints: number;
    starts: number;
    wins: number;
    lastRace: LeaderboardRow["lastRace"];
    raceStarts: LeaderboardRow["raceStarts"];
    badges: string[];
    eligible: boolean;
    qtrSustainingPaid: boolean;
    breed: ChallengeBreed;
    division: ChallengeDivision;
    studFeeMultiplier: number;
    conceptionYear: number | null;
    advertisedStudFee: number | null;
    studFeeNeeded: boolean;
    studFeeFlag: "stud fee needed" | null;
  }> = [];
  for (const nomination of nominations) {
    const horse = horseById.get(nomination.horse_id);
    if (!horse) continue;
    if (!breedMatches(nomination.breed, breedFilter)) continue;
    const foalYear = horse.foaled_year ?? nomination.foal_year;
    const assigned = divisionForHorse({ foalYear, sex: horse.sex, quarterId: quarter });
    if (assigned !== division) continue;
    const horseRaces = (racesByHorse.get(horse.id) ?? [])
      .map((race) => ({ ...race, race_date: asDate(race.race_date) }))
      .sort((a, b) => a.race_date.localeCompare(b.race_date));
    const official = horseRaces.filter((race) => !race.is_disqualified);
    const last = horseRaces[horseRaces.length - 1] ?? null;
    const slot = slotById.get(nomination.sire_slot_id);
    const handicap = inputs.handicaps.get(horse.id) ?? missingStudFeeHandicap(foalYear);
    const raceStarts = horseRaces.map((race) => ({
      date: race.race_date,
      trackCode: race.track_code,
      trackName: race.track_name,
      finishPosition: race.finish_position,
      raceClass: race.race_class,
      pointsAwarded: asNumber(race.points_awarded),
      studFeeMultiplier: asNumber(race.stud_fee_multiplier) || handicap.studFeeMultiplier,
      conceptionYear: race.conception_year ?? handicap.conceptionYear,
      advertisedStudFee: race.advertised_stud_fee == null ? handicap.advertisedStudFee : asNumber(race.advertised_stud_fee),
      studFeeNeeded: race.stud_fee_needed ?? handicap.studFeeNeeded,
      isDisqualified: race.is_disqualified,
    }));
    scored.push({
      horseId: horse.id,
      horseName: horse.name,
      sireName: slot?.stallion_name || horse.sire,
      damName: nomination.dam_name || horse.dam,
      damSire: horse.dam_sire || null,
      sex: horse.sex,
      foalYear,
      totalPoints: roundPoints(horseRaces.reduce((sum, race) => sum + asNumber(race.points_awarded), 0)),
      starts: official.length,
      wins: official.filter((race) => race.finish_position === 1).length,
      lastRace: last
        ? {
            date: last.race_date,
            trackCode: last.track_code,
            trackName: last.track_name,
            finishPosition: last.finish_position,
            raceClass: last.race_class,
            studFeeMultiplier: asNumber(last.stud_fee_multiplier) || handicap.studFeeMultiplier,
            pointsAwarded: asNumber(last.points_awarded),
          }
        : null,
      raceStarts,
      badges: badgesFor({ nomination, races: horseRaces }),
      studFeeMultiplier: handicap.studFeeMultiplier,
      conceptionYear: handicap.conceptionYear,
      advertisedStudFee: handicap.advertisedStudFee,
      studFeeNeeded: handicap.studFeeNeeded,
      studFeeFlag: handicap.flag,
      eligible: nomination.status === "eligible" && nomination.qtr_sustaining_paid,
      qtrSustainingPaid: nomination.qtr_sustaining_paid,
      breed: normalizeStoredBreed(nomination.breed),
      division,
    });
  }

  scored.sort(compareHorses);
  const tenthPoints = scored[9]?.totalPoints ?? 0;
  return scored.map((row, index) => {
    const rank = index + 1;
    const previous = previousByHorse.get(row.horseId);
    const nextPoints = rank === 1 ? row.totalPoints : scored[rank - 2]?.totalPoints ?? row.totalPoints;
    const pointsToNextTier =
      rank === 1 ? 0 : rank <= 10 ? roundPoints(Math.max(0, nextPoints - row.totalPoints)) : roundPoints(Math.max(0, tenthPoints - row.totalPoints));
    return {
      rank,
      rankDelta: previous == null ? 0 : previous - rank,
      ...row,
      projectedPayout: projectedPayoutForRank(bonusPool, division, rank, config),
      pointsToNextTier,
      ownerName: null,
      breederName: null,
      stallionFarmName: null,
      trainerName: null,
      jockeyName: null,
      earnedPayout: 0,
      breed: row.breed,
      division: row.division,
    } satisfies LeaderboardRow;
  });
}

async function rankedDivision(
  period: ChallengePeriod,
  division: ChallengeDivision,
  config: ChallengeConfig,
  bonusPool: number,
  breedFilter: ChallengeBreedFilter = "ALL",
) {
  const inputs = await loadLeaderboardInputs(period);
  return rankedDivisionFromInputs(period, division, config, bonusPool, breedFilter, inputs);
}

export function parseLeaderboardDivision(divisionId: string | undefined): ChallengeDivision | "ALL" {
  if (!divisionId) return "2YO_CG";
  if (divisionId.trim().toUpperCase() === "ALL") return "ALL";
  return isChallengeDivision(divisionId) ? divisionId : "2YO_CG";
}

type LeaderboardBoard = {
  quarter: string;
  period: ChallengePeriod["kind"];
  year: number;
  quartersIncluded: string[];
  breed: ChallengeBreedFilter;
  bonusPool: number;
  byDivision: Record<ChallengeDivision, LeaderboardRow[]>;
};

async function loadLeaderboardBoard(
  period: ChallengePeriod,
  breedFilter: ChallengeBreedFilter,
  config: ChallengeConfig,
): Promise<LeaderboardBoard> {
  return rememberChallengeRead(
    challengeReadKey("leaderboard-board", { quarter: period.id, period: period.kind, breed: breedFilter }),
    async () => {
      const [inputs, pool] = await Promise.all([loadLeaderboardInputs(period), loadPoolInputs(period)]);
      const summary = poolSummaryFromBundle(period, breedFilter, config, pool);
      const ranked = CHALLENGE_DIVISIONS.map((division) =>
        rankedDivisionFromInputs(period, division, config, summary.bonusPool, breedFilter, inputs).slice(0, 50),
      );
      const connected = await attachLeaderboardConnections(ranked.flat(), period, inputs);
      const byDivision = {
        "2YO_CG": [] as LeaderboardRow[],
        "2YO_F": [] as LeaderboardRow[],
        "3YO_OPEN": [] as LeaderboardRow[],
        OLDER_3PLUS: [] as LeaderboardRow[],
      };
      for (const row of connected) byDivision[row.division].push(row);
      return {
        quarter: period.id,
        period: period.kind,
        year: period.year,
        quartersIncluded: period.quarters,
        breed: breedFilter,
        bonusPool: summary.bonusPool,
        byDivision,
      };
    },
  );
}

export async function loadLeaderboard(
  quarterId: string | undefined,
  divisionId: string | undefined,
  periodId?: string,
  breedFilter: ChallengeBreedFilter = "ALL",
) {
  const config = await loadChallengeConfig();
  const period = resolvePeriod(quarterId, periodId, config.activeQuarter);
  const division = parseLeaderboardDivision(divisionId);
  const board = await loadLeaderboardBoard(period, breedFilter, config);
  const horses =
    division === "ALL" ? CHALLENGE_DIVISIONS.flatMap((item) => board.byDivision[item]) : board.byDivision[division];
  return {
    quarter: board.quarter,
    period: board.period,
    year: board.year,
    quartersIncluded: board.quartersIncluded,
    division,
    breed: board.breed,
    bonusPool: board.bonusPool,
    horses,
  };
}

async function attachLeaderboardConnections(
  rows: LeaderboardRow[],
  period: ChallengePeriod,
  preloaded?: LeaderboardInputs,
): Promise<LeaderboardRow[]> {
  if (!rows.length) return rows;
  const horseIds = new Set(rows.map((row) => row.horseId));
  const horses = preloaded
    ? preloaded.horses.filter((horse) => horseIds.has(horse.id))
    : await loadAll<HorseRow>("owner_horses", "id,name,sex,foaled_year,sire,dam,dam_sire,owner_id,trainer,formfav_key", (query) =>
        query.in("id", [...horseIds]),
      );
  const nominations = preloaded
    ? preloaded.nominations.filter((row) => horseIds.has(row.horse_id))
    : await selectWithBreedFallback<Omit<NominationRow, "breed">>(
        "challenge_nominations",
        "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,active_quarter,breeder_user_id,breed",
        "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,active_quarter,breeder_user_id",
        (query) => query.in("horse_id", [...horseIds]),
      );
  const slots = preloaded
    ? preloaded.slots
    : await selectWithBreedFallback<Omit<SlotRow, "breed">>(
        "challenge_stallion_slots",
        "id,stallion_name,status,breed",
        "id,stallion_name,status",
        (query) => query,
      );
  const connections = await loadHorseConnections({
    horses,
    nominations,
    slots,
    period,
    lastRaces: rows.flatMap((row) => (row.lastRace ? [{ horseId: row.horseId, date: row.lastRace.date }] : [])),
  });
  return rows.map((row) => ({ ...row, ...connectionsFor(connections, row.horseId) }));
}

export async function loadDivisionStandings(
  quarterId: string | undefined,
  division: ChallengeDivision,
  periodId?: string,
  breedFilter: ChallengeBreedFilter = "ALL",
) {
  const config = await loadChallengeConfig();
  const period = resolvePeriod(quarterId, periodId, config.activeQuarter);
  const [inputs, pool] = await Promise.all([loadLeaderboardInputs(period), loadPoolInputs(period)]);
  const summary = poolSummaryFromBundle(period, breedFilter, config, pool);
  return {
    quarter: period.id,
    division,
    breed: breedFilter,
    bonusPool: summary.bonusPool,
    horses: rankedDivisionFromInputs(period, division, config, summary.bonusPool, breedFilter, inputs),
  };
}

export async function loadBarnStandings(quarterId?: string) {
  const config = await loadChallengeConfig();
  const period = parseChallengePeriod({ quarter: quarterId }, config.activeQuarter) ?? parseChallengePeriod({}, config.activeQuarter)!;
  const [inputs, pool] = await Promise.all([loadLeaderboardInputs(period), loadPoolInputs(period)]);
  const summary = poolSummaryFromBundle(period, "ALL", config, pool);
  return {
    quarter: period.id,
    divisions: CHALLENGE_DIVISIONS.map((division) => ({
      division,
      horses: rankedDivisionFromInputs(period, division, config, summary.bonusPool, "ALL", inputs),
    })),
  };
}

export async function persistProvisionalPayouts(quarterId?: string) {
  const config = await loadChallengeConfig();
  const quarter = quarterId && /^\d{4}-Q[1-4]$/.test(quarterId) ? quarterId : config.activeQuarter;
  const period = resolvePeriod(quarter, undefined, config.activeQuarter);
  const [inputs, pool] = await Promise.all([loadLeaderboardInputs(period), loadPoolInputs(period)]);
  const summary = poolSummaryFromBundle(period, "ALL", config, pool);
  const { error: deleteError } = await supabase
    .from("challenge_quarterly_payouts")
    .delete()
    .eq("quarter_id", quarter)
    .eq("payout_status", "provisional");
  throwIfMissing(deleteError);

  for (const division of ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"] as ChallengeDivision[]) {
    const rows = await rankedDivision(period, division, config, summary.bonusPool, "ALL");
    const divisionPool = roundMoney((summary.bonusPool * (config.rules.divisionPoolPct[division] ?? 0)) / 100);
    const payload = rows
      .filter((row) => row.rank <= 10)
      .map((row) => {
        const { weightPct, totalAward } = awardForRank(divisionPool, row.rank, config.rules.payoutWeights);
        const shares = splitAward(totalAward, config);
        return {
          quarter_id: quarter,
          division,
          horse_id: row.horseId,
          rank: row.rank,
          purse_weight_pct: weightPct,
          total_award: totalAward,
          owner_share: shares.ownerShare,
          breeder_share: shares.breederShare,
          stallion_share: shares.stallionShare,
          trainer_share: shares.trainerShare,
          jockey_share: shares.jockeyShare,
          payout_status: "provisional",
        };
      });
    if (payload.length) {
      const { error } = await supabase.from("challenge_quarterly_payouts").insert(payload);
      throwIfMissing(error);
    }

    const snapshots = rows.map((row) => ({
      quarter_id: quarter,
      division,
      horse_id: row.horseId,
      previous_rank: row.rank + row.rankDelta,
      current_rank: row.rank,
    }));
    if (snapshots.length) {
      const { error } = await supabase.from("challenge_rank_snapshots").upsert(snapshots, {
        onConflict: "quarter_id,division,horse_id",
      });
      throwIfMissing(error);
    }
  }
}
