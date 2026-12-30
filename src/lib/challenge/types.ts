export const CHALLENGE_DIVISIONS = ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"] as const;
export type ChallengeDivision = (typeof CHALLENGE_DIVISIONS)[number];

export type StudFeeTierBand = {
  lowMaxExclusive: number;
  midMaxInclusive: number;
  lowMultiplier: number;
  midMultiplier: number;
  highMultiplier: number;
};

export type ChallengeRules = {
  baseFinishPoints: Record<string, number>;
  classMultipliers: Record<string, number>;
  fieldBonusPerHorse: number;
  fieldBonusCap: number;
  payoutWeights: number[];
  divisionPoolPct: Record<ChallengeDivision, number>;
  studFeeTiers: {
    QH: StudFeeTierBand;
    TB: StudFeeTierBand;
  };
};

export type StudFeeHandicap = {
  conceptionYear: number | null;
  advertisedStudFee: number | null;
  studFeeMultiplier: number;
  studFeeNeeded: boolean;
  flag: "stud fee needed" | null;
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
  excludedStates: string[];
  activeRulesVersion: string;
  foundingWaveFee: number;
  founding1Fee: number;
  founding2Fee: number;
  founding3Fee: number;
  growthWaveFee: number;
  openWaveFee: number;
  smallBookMultiplier: number;
  midBookMultiplier: number;
  commercialBookMultiplier: number;
  founding1End: number;
  founding2End: number;
  foundingWaveSlots: number;
  growthWaveEnd: number;
  uncappedStallions: true;
};

export const OWNERSHIP_ROLES = ["owner", "stallion_owner", "stallion_farm", "breeder", "trainer", "jockey"] as const;
export type OwnershipRole = (typeof OWNERSHIP_ROLES)[number];

export const PROOF_DOCUMENT_TYPES = [
  "aqha_registration",
  "jockey_club_registration",
  "transfer_papers",
  "stallion_farm_agreement",
  "trainer_license",
  "jockey_license",
] as const;
export type ProofDocumentType = (typeof PROOF_DOCUMENT_TYPES)[number];

export type OwnershipStatus = "unverified" | "pending_verification" | "verified" | "rejected";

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
  studFeeMultiplier?: number;
  conceptionYear?: number | null;
  advertisedStudFee?: number | null;
  studFeeNeeded?: boolean;
};

export type PointBreakdown = {
  basePoints: number;
  classKey: string;
  classMultiplier: number;
  horsesBeaten: number;
  fieldBonus: number;
  studFeeMultiplier: number;
  conceptionYear: number | null;
  advertisedStudFee: number | null;
  studFeeNeeded: boolean;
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
