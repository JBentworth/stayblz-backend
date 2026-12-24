export const CHALLENGE_DIVISIONS = ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"] as const;
export type ChallengeDivision = (typeof CHALLENGE_DIVISIONS)[number];

export type ChallengeRules = {
  baseFinishPoints: Record<string, number>;
  classMultipliers: Record<string, number>;
  fieldBonusPerHorse: number;
  fieldBonusCap: number;
  payoutWeights: number[];
  divisionPoolPct: Record<ChallengeDivision, number>;
};

export type ChallengeConfig = {
  id: number;
  maxStallionSlots: number;
  stallionAnnualFee: number;
  weanlingFee: number;
  yearlingFee: number;
  twoYoEntryFee: number;
  quarterlySustainingFee: number;
  pursePoolSplit: number;
  adminReserveSplit: number;
  ownerPayoutPct: number;
  breederPayoutPct: number;
  stallionPayoutPct: number;
  trainerPayoutPct: number;
  jockeyPayoutPct: number;
  activeQuarter: string;
  rules: ChallengeRules;
};

export type NominationEligibility = {
  status: string;
  qtrSustainingPaid: boolean;
  sustainingPaidOn: string | null;
};

export type RacePointInput = {
  finishPosition: number;
  fieldSize: number;
  raceClass: string | null;
  isDisqualified: boolean;
};

export type PointBreakdown = {
  basePoints: number;
  classKey: string;
  classMultiplier: number;
  horsesBeaten: number;
  fieldBonus: number;
  rawPoints: number;
  eligible: boolean;
  pointsAwarded: number;
  reason: string | null;
};

export type StakeholderShares = {
  ownerShare: number;
  breederShare: number;
  stallionShare: number;
  trainerShare: number;
  jockeyShare: number;
};
