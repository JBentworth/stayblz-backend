import { roundMoney } from "./config";
import type { ChallengeConfig, StakeholderShares } from "./types";

export function poolFromInflows(grossInflows: number, config: ChallengeConfig): { bonusPool: number; adminReserve: number } {
  const bonusPool = roundMoney((grossInflows * config.pursePoolSplit) / 100);
  const adminReserve = roundMoney(grossInflows - bonusPool);
  return { bonusPool, adminReserve };
}

export function awardForRank(divisionPool: number, rank: number, weights: number[]): { weightPct: number; totalAward: number } {
  const weightPct = weights[rank - 1] ?? 0;
  return { weightPct, totalAward: roundMoney((divisionPool * weightPct) / 100) };
}

export function splitAward(totalAward: number, config: ChallengeConfig): StakeholderShares {
  const ownerShare = roundMoney((totalAward * config.ownerPayoutPct) / 100);
  const breederShare = roundMoney((totalAward * config.breederPayoutPct) / 100);
  const stallionShare = roundMoney((totalAward * config.stallionPayoutPct) / 100);
  const trainerShare = roundMoney((totalAward * config.trainerPayoutPct) / 100);
  const jockeyShare = roundMoney(totalAward - ownerShare - breederShare - stallionShare - trainerShare);
  return { ownerShare, breederShare, stallionShare, trainerShare, jockeyShare };
}

export function projectedPayoutForRank(
  bonusPool: number,
  division: keyof ChallengeConfig["rules"]["divisionPoolPct"],
  rank: number,
  config: ChallengeConfig,
): number {
  if (rank < 1 || rank > config.rules.payoutWeights.length) return 0;
  const divisionPool = roundMoney((bonusPool * (config.rules.divisionPoolPct[division] ?? 0)) / 100);
  return awardForRank(divisionPool, rank, config.rules.payoutWeights).totalAward;
}
