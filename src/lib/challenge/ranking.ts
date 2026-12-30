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
  CHALLENGE_BREEDS,
  breedColumnMissing,
  breedMatches,
  normalizeStoredBreed,
  selectWithBreedFallback,
  type ChallengeBreed,
  type ChallengeBreedFilter,
} from "./breed";
import { CHALLENGE_DIVISIONS } from "./types";
import type { ChallengeConfig, ChallengeDivision } from "./types";
import { challengeReadKey, rememberChallengeRead } from "./readCache";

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
  } | null;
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

type LedgerRow = { amount: number | string; quarter_id: string; breed: ChallengeBreed };

type PoolInputs = {
  ledger: LedgerRow[];
  slots: Array<{ id: string; status: string; breed: ChallengeBreed }>;
  nominations: Array<{ id: string; horse_id: string; status: string; active_quarter: string | null; breed: ChallengeBreed }>;
};

async function loadLedgerRows(period: ChallengePeriod): Promise<LedgerRow[]> {
  const scoped = (query: any) => (period.kind === "ytd" ? query.in("quarter_id", period.quarters) : query.eq("quarter_id", period.id));
  const withBreed = await scoped(supabase.from("challenge_fee_ledger").select("amount,quarter_id,breed")).limit(5000);
  if (!withBreed.error) {
    return ((withBreed.data ?? []) as Array<{ amount: number | string; quarter_id: string; breed?: unknown }>).map((row) => ({
      amount: row.amount,
      quarter_id: row.quarter_id,
      breed: normalizeStoredBreed(row.breed),
    }));
  }
  if (!breedColumnMissing(withBreed.error)) throwIfMissing(withBreed.error);
  const fallback = await scoped(supabase.from("challenge_fee_ledger").select("amount,quarter_id")).limit(5000);
  throwIfMissing(fallback.error);
  return ((fallback.data ?? []) as Array<{ amount: number | string; quarter_id: string }>).map((row) => ({
    amount: row.amount,
    quarter_id: row.quarter_id,
    breed: "QH" as const,
  }));
}

async function loadPoolInputsUncached(period: ChallengePeriod): Promise<PoolInputs> {
  const [ledger, slots, nominations] = await Promise.all([
    loadLedgerRows(period),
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
  const pools = {
    QH: poolFromInflows(
      roundMoney(bundle.ledger.filter((row) => row.breed === "QH").reduce((sum, row) => sum + asNumber(row.amount), 0)),
      config,
    ),
    TB: poolFromInflows(
      roundMoney(bundle.ledger.filter((row) => row.breed === "TB").reduce((sum, row) => sum + asNumber(row.amount), 0)),
      config,
    ),
  };
  const programBreed: ChallengeBreed = breedFilter === "TB" ? "TB" : "QH";
  const scopedLedger = breedFilter === "ALL" ? [] : bundle.ledger.filter((row) => breedMatches(row.breed, breedFilter));
  const grossInflows = breedFilter === "ALL" ? null : roundMoney(scopedLedger.reduce((sum, row) => sum + asNumber(row.amount), 0));
  const split = breedFilter === "ALL" ? { bonusPool: null, adminReserve: null } : poolFromInflows(grossInflows ?? 0, config);
  const today = utahToday();
  const currentQuarter = period.quarters.includes(config.activeQuarter) ? config.activeQuarter : period.quarters[period.quarters.length - 1];
  return {
    quarter,
    period: period.kind,
    year: period.year,
    quartersIncluded: period.quarters,
    grossInflows,
    bonusPool: split.bonusPool,
    adminReserve: split.adminReserve,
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
    pools: {
      QH: {
        grossInflows: roundMoney(bundle.ledger.filter((row) => row.breed === "QH").reduce((sum, row) => sum + asNumber(row.amount), 0)),
        bonusPool: pools.QH.bonusPool,
        adminReserve: pools.QH.adminReserve,
      },
      TB: {
        grossInflows: roundMoney(bundle.ledger.filter((row) => row.breed === "TB").reduce((sum, row) => sum + asNumber(row.amount), 0)),
        bonusPool: pools.TB.bonusPool,
        adminReserve: pools.TB.adminReserve,
      },
    },
    ...(breedFilter === "ALL"
      ? {
          combinedPool: true,
          combinedGrossInflows: roundMoney(bundle.ledger.reduce((sum, row) => sum + asNumber(row.amount), 0)),
          combinedBonusPool: roundMoney(pools.QH.bonusPool + pools.TB.bonusPool),
          combinedAdminReserve: roundMoney(pools.QH.adminReserve + pools.TB.adminReserve),
        }
      : { programBreed }),
  };
}

export async function loadPoolSummary(
  quarterId?: string,
  periodId?: string,
  breedFilter: ChallengeBreedFilter = "QH",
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
};

async function loadLeaderboardInputsUncached(period: ChallengePeriod): Promise<LeaderboardInputs> {
  const [nominations, races, slots, snapshots] = await Promise.all([
    selectWithBreedFallback<Omit<NominationRow, "breed">>(
      "challenge_nominations",
      "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,active_quarter,breeder_user_id,breed",
      "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,active_quarter,breeder_user_id",
      (query) => query,
    ),
    loadAll<RaceRow>(
      "challenge_race_results",
      "horse_id,quarter_id,track_code,track_name,race_date,race_class,finish_position,points_awarded,is_disqualified",
      (query) => (period.kind === "ytd" ? query.in("quarter_id", period.quarters) : query.eq("quarter_id", period.id)),
    ),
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
  return { nominations, horses, races, slots, snapshots };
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
    badges: string[];
    eligible: boolean;
    qtrSustainingPaid: boolean;
    breed: ChallengeBreed;
    division: ChallengeDivision;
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
          }
        : null,
      badges: badgesFor({ nomination, races: horseRaces }),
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
  breedFilter: ChallengeBreedFilter = "QH",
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
  bonusPool: number | null;
  byDivision: Record<ChallengeDivision, LeaderboardRow[]>;
  pools?: {
    QH: { bonusPool: number };
    TB: { bonusPool: number };
  };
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
      const rankedBoards =
        breedFilter === "ALL"
          ? CHALLENGE_BREEDS.flatMap((breed) =>
              CHALLENGE_DIVISIONS.map((division) =>
                rankedDivisionFromInputs(period, division, config, summary.pools[breed].bonusPool, breed, inputs).slice(0, 50),
              ),
            )
          : CHALLENGE_DIVISIONS.map((division) =>
              rankedDivisionFromInputs(period, division, config, summary.bonusPool ?? 0, breedFilter, inputs).slice(0, 50),
            );
      const connected = await attachLeaderboardConnections(rankedBoards.flat(), period, inputs);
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
        pools: {
          QH: { bonusPool: summary.pools.QH.bonusPool },
          TB: { bonusPool: summary.pools.TB.bonusPool },
        },
        byDivision,
      };
    },
  );
}

export async function loadLeaderboard(
  quarterId: string | undefined,
  divisionId: string | undefined,
  periodId?: string,
  breedFilter: ChallengeBreedFilter = "QH",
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
    pools: board.pools,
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
  breedFilter: ChallengeBreedFilter = "QH",
) {
  const config = await loadChallengeConfig();
  const period = resolvePeriod(quarterId, periodId, config.activeQuarter);
  const [inputs, pool] = await Promise.all([loadLeaderboardInputs(period), loadPoolInputs(period)]);
  const summary = poolSummaryFromBundle(period, breedFilter === "ALL" ? "QH" : breedFilter, config, pool);
  const programBreed: ChallengeBreed = breedFilter === "TB" ? "TB" : "QH";
  return {
    quarter: period.id,
    division,
    breed: programBreed,
    bonusPool: summary.bonusPool,
    horses: rankedDivisionFromInputs(period, division, config, summary.bonusPool ?? 0, programBreed, inputs),
  };
}

export async function loadBarnStandings(quarterId?: string) {
  const config = await loadChallengeConfig();
  const period = parseChallengePeriod({ quarter: quarterId }, config.activeQuarter) ?? parseChallengePeriod({}, config.activeQuarter)!;
  const [inputs, pool] = await Promise.all([loadLeaderboardInputs(period), loadPoolInputs(period)]);
  return {
    quarter: period.id,
    divisions: CHALLENGE_DIVISIONS.map((division) => ({
      division,
      horses: CHALLENGE_BREEDS.flatMap((breed) => {
        const summary = poolSummaryFromBundle(period, breed, config, pool);
        return rankedDivisionFromInputs(period, division, config, summary.bonusPool ?? 0, breed, inputs);
      }),
    })),
  };
}

async function insertPayoutRows(payload: Array<Record<string, unknown>>) {
  if (!payload.length) return;
  const withBreed = await supabase.from("challenge_quarterly_payouts").insert(payload);
  if (!withBreed.error) return;
  if (!breedColumnMissing(withBreed.error)) throwIfMissing(withBreed.error);
  if (payload.some((row) => row.breed === "TB")) {
    throw new ChallengeUnavailable("Thoroughbred Challenge payouts need the breed-program migration.");
  }
  const legacy = payload.map(({ breed: _breed, ...row }) => row);
  const { error } = await supabase.from("challenge_quarterly_payouts").insert(legacy);
  throwIfMissing(error);
}

export async function persistProvisionalPayouts(quarterId?: string, breed?: ChallengeBreed) {
  const config = await loadChallengeConfig();
  const quarter = quarterId && /^\d{4}-Q[1-4]$/.test(quarterId) ? quarterId : config.activeQuarter;
  const period = resolvePeriod(quarter, undefined, config.activeQuarter);
  const breeds = breed ? [breed] : [...CHALLENGE_BREEDS];
  const [inputs, pool] = await Promise.all([loadLeaderboardInputs(period), loadPoolInputs(period)]);

  for (const programBreed of breeds) {
    const summary = poolSummaryFromBundle(period, programBreed, config, pool);
    let deleteQuery = supabase.from("challenge_quarterly_payouts").delete().eq("quarter_id", quarter).eq("payout_status", "provisional");
    const withBreedDelete = await deleteQuery.eq("breed", programBreed);
    if (withBreedDelete.error) {
      if (!breedColumnMissing(withBreedDelete.error)) throwIfMissing(withBreedDelete.error);
      if (programBreed === "TB") continue;
      const fallback = await supabase
        .from("challenge_quarterly_payouts")
        .delete()
        .eq("quarter_id", quarter)
        .eq("payout_status", "provisional");
      throwIfMissing(fallback.error);
    }

    for (const division of ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"] as ChallengeDivision[]) {
      const rows = rankedDivisionFromInputs(period, division, config, summary.bonusPool ?? 0, programBreed, inputs);
      const divisionPool = roundMoney(((summary.bonusPool ?? 0) * (config.rules.divisionPoolPct[division] ?? 0)) / 100);
      const payload = rows
        .filter((row) => row.rank <= 10)
        .map((row) => {
          const { weightPct, totalAward } = awardForRank(divisionPool, row.rank, config.rules.payoutWeights);
          const shares = splitAward(totalAward, config);
          return {
            quarter_id: quarter,
            breed: programBreed,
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
      await insertPayoutRows(payload);

      const snapshots = rows.map((row) => ({
        quarter_id: quarter,
        breed: programBreed,
        division,
        horse_id: row.horseId,
        previous_rank: row.rank + row.rankDelta,
        current_rank: row.rank,
      }));
      if (snapshots.length) {
        const withBreed = await supabase.from("challenge_rank_snapshots").upsert(snapshots, {
          onConflict: "quarter_id,division,horse_id",
        });
        if (withBreed.error) {
          if (!breedColumnMissing(withBreed.error)) throwIfMissing(withBreed.error);
          const legacy = snapshots.map(({ breed: _breed, ...row }) => row);
          const { error } = await supabase.from("challenge_rank_snapshots").upsert(legacy, {
            onConflict: "quarter_id,division,horse_id",
          });
          throwIfMissing(error);
        }
      }
    }
  }
}
