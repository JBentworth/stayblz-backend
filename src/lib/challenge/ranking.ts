import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { utahToday } from "../appTime";
import { ChallengeUnavailable, loadChallengeConfig, roundMoney, roundPoints } from "./config";
import { divisionForHorse, isChallengeDivision } from "./divisions";
import { awardForRank, poolFromInflows, projectedPayoutForRank, splitAward } from "./payouts";
import { daysRemaining, quarterBounds } from "./quarters";
import { parseChallengePeriod, yearBounds, type ChallengePeriod } from "./period";
import { connectionsFor, loadHorseConnections } from "./connections";
import type { ChallengeConfig, ChallengeDivision } from "./types";

type HorseRow = {
  id: string;
  name: string;
  sex: string;
  foaled_year: number | null;
  sire: string;
  dam: string;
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
};

export type LeaderboardRow = {
  rank: number;
  rankDelta: number;
  horseId: string;
  horseName: string;
  sireName: string;
  damName: string;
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

export async function loadPoolSummary(quarterId?: string, periodId?: string) {
  const config = await loadChallengeConfig();
  const period = resolvePeriod(quarterId, periodId, config.activeQuarter);
  const quarter = period.kind === "ytd" ? period.id : period.id;
  const bounds = period.kind === "ytd" ? yearBounds(period.year) : quarterBounds(period.id);
  if (!bounds) throw new ChallengeUnavailable("That quarter is not valid.");

  const ledger = await loadAll<{ amount: number | string; quarter_id: string }>("challenge_fee_ledger", "amount,quarter_id", (query) =>
    period.kind === "ytd" ? query.in("quarter_id", period.quarters) : query.eq("quarter_id", period.id),
  );
  const slots = await loadAll<{ id: string; status: string }>("challenge_stallion_slots", "id,status", (query) =>
    query.in("status", ["active", "grace_period"]),
  );
  const grossInflows = roundMoney(ledger.reduce((sum, row) => sum + asNumber(row.amount), 0));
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
    activeStallionSlots: slots.length,
    maxStallionSlots: config.maxStallionSlots,
    daysRemaining: period.kind === "ytd" ? Math.max(0, Math.round((Date.parse(`${bounds.end}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)) : daysRemaining(period.id, today),
    quarterStartsOn: bounds.start,
    quarterEndsOn: bounds.end,
    currentQuarter,
  };
}

async function rankedDivision(period: ChallengePeriod, division: ChallengeDivision, config: ChallengeConfig, bonusPool: number) {
  const quarter = period.kind === "ytd" ? `${period.year}-Q1` : period.id;
  const nominations = await loadAll<NominationRow>(
    "challenge_nominations",
    "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,active_quarter,breeder_user_id",
    (query) => query,
  );
  const horseIds = nominations.map((row) => row.horse_id);
  if (!horseIds.length) return [] as LeaderboardRow[];

  const horses = await loadAll<HorseRow>("owner_horses", "id,name,sex,foaled_year,sire,dam,owner_id,trainer,formfav_key", (query) =>
    query.in("id", horseIds),
  );
  const races = await loadAll<RaceRow>(
    "challenge_race_results",
    "horse_id,quarter_id,track_code,track_name,race_date,race_class,finish_position,points_awarded,is_disqualified",
    (query) => (period.kind === "ytd" ? query.in("quarter_id", period.quarters) : query.eq("quarter_id", period.id)),
  );
  const slots = await loadAll<SlotRow>("challenge_stallion_slots", "id,stallion_name,status", (query) => query);
  const snapshots = await loadAll<{ horse_id: string; previous_rank: number | null; current_rank: number }>(
    "challenge_rank_snapshots",
    "horse_id,previous_rank,current_rank",
    (query) =>
      period.kind === "ytd"
        ? query.in("quarter_id", period.quarters).eq("division", division)
        : query.eq("quarter_id", period.id).eq("division", division),
  );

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
    sex: string;
    foalYear: number;
    totalPoints: number;
    starts: number;
    wins: number;
    lastRace: LeaderboardRow["lastRace"];
    badges: string[];
    eligible: boolean;
    qtrSustainingPaid: boolean;
  }> = [];
  for (const nomination of nominations) {
    const horse = horseById.get(nomination.horse_id);
    if (!horse) continue;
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
    } satisfies LeaderboardRow;
  });
}

export async function loadLeaderboard(quarterId: string | undefined, divisionId: string | undefined, periodId?: string) {
  const config = await loadChallengeConfig();
  const period = resolvePeriod(quarterId, periodId, config.activeQuarter);
  const division = divisionId && isChallengeDivision(divisionId) ? divisionId : "2YO_CG";
  const summary = await loadPoolSummary(period.id, period.kind === "ytd" ? "ytd" : undefined);
  const ranked = (await rankedDivision(period, division, config, summary.bonusPool)).slice(0, 50);
  const horses = await attachLeaderboardConnections(ranked, period);
  return {
    quarter: period.id,
    period: period.kind,
    year: period.year,
    quartersIncluded: period.quarters,
    division,
    bonusPool: summary.bonusPool,
    horses,
  };
}

async function attachLeaderboardConnections(rows: LeaderboardRow[], period: ChallengePeriod): Promise<LeaderboardRow[]> {
  if (!rows.length) return rows;
  const horseIds = rows.map((row) => row.horseId);
  const horses = await loadAll<HorseRow>("owner_horses", "id,name,sex,foaled_year,sire,dam,owner_id,trainer,formfav_key", (query) =>
    query.in("id", horseIds),
  );
  const nominations = await loadAll<NominationRow>(
    "challenge_nominations",
    "id,horse_id,sire_slot_id,dam_name,foal_year,status,qtr_sustaining_paid,sustaining_paid_on,active_quarter,breeder_user_id",
    (query) => query.in("horse_id", horseIds),
  );
  const slots = await loadAll<SlotRow>("challenge_stallion_slots", "id,stallion_name,status", (query) => query);
  const connections = await loadHorseConnections({
    horses,
    nominations,
    slots,
    period,
    lastRaces: rows.flatMap((row) => (row.lastRace ? [{ horseId: row.horseId, date: row.lastRace.date }] : [])),
  });
  return rows.map((row) => ({ ...row, ...connectionsFor(connections, row.horseId) }));
}

export async function loadDivisionStandings(quarterId: string | undefined, division: ChallengeDivision, periodId?: string) {
  const config = await loadChallengeConfig();
  const period = resolvePeriod(quarterId, periodId, config.activeQuarter);
  const summary = await loadPoolSummary(period.id, period.kind === "ytd" ? "ytd" : undefined);
  return {
    quarter: period.id,
    division,
    bonusPool: summary.bonusPool,
    horses: await rankedDivision(period, division, config, summary.bonusPool),
  };
}

export async function persistProvisionalPayouts(quarterId?: string) {
  const config = await loadChallengeConfig();
  const quarter = quarterId && /^\d{4}-Q[1-4]$/.test(quarterId) ? quarterId : config.activeQuarter;
  const period = resolvePeriod(quarter, undefined, config.activeQuarter);
  const summary = await loadPoolSummary(quarter);
  const { error: deleteError } = await supabase
    .from("challenge_quarterly_payouts")
    .delete()
    .eq("quarter_id", quarter)
    .eq("payout_status", "provisional");
  throwIfMissing(deleteError);

  for (const division of ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"] as ChallengeDivision[]) {
    const rows = await rankedDivision(period, division, config, summary.bonusPool);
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
