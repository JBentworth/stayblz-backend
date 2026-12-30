import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { challengeReadKey, rememberChallengeRead } from "./readCache";
import {
  CHALLENGE_DIVISIONS,
  type ChallengeConfig,
  type ChallengeDivision,
  type ChallengeRules,
  type StudFeeTierBand,
} from "./types";

type ChallengeBreed = "QH" | "TB";

/** Founding-wave size. Total stallion program slots are uncapped. */
export const MAX_STALLION_SLOTS = 50;
export const FOUNDING_WAVE_SLOTS = 50;

export class ChallengeUnavailable extends Error {
  code = "challenge_unavailable";
  constructor(message = "The Supreme Q Racing Challenge is unavailable.") {
    super(message);
  }
}

export const DEFAULT_STUD_FEE_TIER: StudFeeTierBand = {
  lowMaxExclusive: 2500,
  midMaxInclusive: 7500,
  lowMultiplier: 1.5,
  midMultiplier: 1.25,
  highMultiplier: 1,
};

const DEFAULT_RULES: ChallengeRules = {
  baseFinishPoints: { "1": 10, "2": 7, "3": 5, "4": 3, "5": 1 },
  classMultipliers: { maiden: 1, claiming: 1, allowance: 1.25, trial: 1.25, stakes: 1.5, graded: 1.5 },
  fieldBonusPerHorse: 0.5,
  fieldBonusCap: 5,
  payoutWeights: [35, 18, 12, 9, 7, 5.5, 4.5, 3.5, 3, 2.5],
  divisionPoolPct: { "2YO_CG": 25, "2YO_F": 25, "3YO_OPEN": 25, OLDER_3PLUS: 25 },
  studFeeTiers: {
    QH: { ...DEFAULT_STUD_FEE_TIER },
    TB: { ...DEFAULT_STUD_FEE_TIER },
  },
};

function num(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseStudFeeTier(raw: unknown, fallback: StudFeeTierBand): StudFeeTierBand {
  const src = asRecord(raw);
  const lowMaxExclusive = num(src.lowMaxExclusive, fallback.lowMaxExclusive);
  const midMaxInclusive = num(src.midMaxInclusive, fallback.midMaxInclusive);
  return {
    lowMaxExclusive: lowMaxExclusive > 0 ? lowMaxExclusive : fallback.lowMaxExclusive,
    midMaxInclusive: midMaxInclusive >= lowMaxExclusive ? midMaxInclusive : fallback.midMaxInclusive,
    lowMultiplier: Math.max(0.001, num(src.lowMultiplier, fallback.lowMultiplier)),
    midMultiplier: Math.max(0.001, num(src.midMultiplier, fallback.midMultiplier)),
    highMultiplier: Math.max(0.001, num(src.highMultiplier, fallback.highMultiplier)),
  };
}

export function parseStudFeeTiers(raw: unknown): ChallengeRules["studFeeTiers"] {
  const src = asRecord(raw);
  return {
    QH: parseStudFeeTier(src.QH ?? src.qh, DEFAULT_STUD_FEE_TIER),
    TB: parseStudFeeTier(src.TB ?? src.tb, DEFAULT_STUD_FEE_TIER),
  };
}

export function studFeeTiersForBreed(rules: ChallengeRules, breed: ChallengeBreed | string | null | undefined): StudFeeTierBand {
  return normalizeBreedKey(breed) === "TB" ? rules.studFeeTiers.TB : rules.studFeeTiers.QH;
}

function normalizeBreedKey(breed: ChallengeBreed | string | null | undefined): ChallengeBreed {
  return String(breed ?? "")
    .trim()
    .toUpperCase() === "TB"
    ? "TB"
    : "QH";
}

export function parseRules(raw: unknown): ChallengeRules {
  const src = asRecord(raw);
  const baseSrc = asRecord(src.baseFinishPoints);
  const classSrc = asRecord(src.classMultipliers);
  const divisionSrc = asRecord(src.divisionPoolPct);
  const weights = Array.isArray(src.payoutWeights) ? src.payoutWeights.map((item) => num(item)) : DEFAULT_RULES.payoutWeights;
  const baseFinishPoints: Record<string, number> = { ...DEFAULT_RULES.baseFinishPoints };
  for (const [key, value] of Object.entries(baseSrc)) baseFinishPoints[key] = num(value);
  const classMultipliers: Record<string, number> = { ...DEFAULT_RULES.classMultipliers };
  for (const [key, value] of Object.entries(classSrc)) classMultipliers[key.toLowerCase()] = num(value, 1);
  const divisionPoolPct = { ...DEFAULT_RULES.divisionPoolPct };
  for (const division of CHALLENGE_DIVISIONS) {
    if (divisionSrc[division] != null) divisionPoolPct[division] = num(divisionSrc[division], divisionPoolPct[division]);
  }
  return {
    baseFinishPoints,
    classMultipliers,
    fieldBonusPerHorse: num(src.fieldBonusPerHorse, DEFAULT_RULES.fieldBonusPerHorse),
    fieldBonusCap: num(src.fieldBonusCap, DEFAULT_RULES.fieldBonusCap),
    payoutWeights: weights.length ? weights : DEFAULT_RULES.payoutWeights,
    divisionPoolPct,
    studFeeTiers: parseStudFeeTiers(src.studFeeTiers),
  };
}

export function configFromRow(row: Record<string, unknown>): ChallengeConfig {
  return {
    id: num(row.id, 1),
    maxStallionSlots: Math.max(1, num(row.founding_wave_slots, num(row.max_stallion_slots, MAX_STALLION_SLOTS))),
    stallionAnnualFee: num(row.stallion_annual_fee, 5000),
    weanlingFee: num(row.weanling_fee, 700),
    yearlingFee: num(row.yearling_fee, 700),
    twoYoEntryFee: num(row.two_yo_entry_fee, 1000),
    quarterlySustainingFee: num(row.quarterly_sustaining_fee, 500),
    pursePoolSplit: num(row.purse_pool_split, 80),
    adminReserveSplit: num(row.admin_reserve_split, 20),
    ownerPayoutPct: num(row.owner_payout_pct, 80),
    breederPayoutPct: num(row.breeder_payout_pct, 10),
    stallionPayoutPct: num(row.stallion_payout_pct, 10),
    trainerPayoutPct: num(row.trainer_payout_pct, 0),
    jockeyPayoutPct: num(row.jockey_payout_pct, 0),
    activeQuarter: String(row.active_quarter ?? "2027-Q1"),
    rules: parseRules(row.rules),
    excludedStates: parseExcludedStates(row.excluded_states),
    activeRulesVersion: String(row.active_rules_version ?? "2026-v1").trim() || "2026-v1",
    foundingWaveFee: num(row.founding_1_fee, num(row.founding_wave_fee, 500)),
    founding1Fee: num(row.founding_1_fee, num(row.founding_wave_fee, 500)),
    founding2Fee: num(row.founding_2_fee, 1500),
    founding3Fee: num(row.founding_3_fee, 2500),
    growthWaveFee: num(row.growth_wave_fee, 4000),
    openWaveFee: num(row.open_wave_fee, 5000),
    smallBookMultiplier: num(row.small_book_multiplier, 0.6),
    midBookMultiplier: num(row.mid_book_multiplier, 1),
    commercialBookMultiplier: num(row.commercial_book_multiplier, 1.4),
    founding1End: Math.max(1, num(row.founding_1_end, 10)),
    founding2End: Math.max(2, num(row.founding_2_end, 25)),
    foundingWaveSlots: Math.max(1, num(row.founding_wave_slots, FOUNDING_WAVE_SLOTS)),
    growthWaveEnd: Math.max(2, num(row.growth_wave_end, 100)),
    uncappedStallions: true,
  };
}

export function parseExcludedStates(raw: unknown): string[] {
  const values = Array.isArray(raw) ? raw : [];
  const states = new Set<string>();
  for (const value of values) {
    const code = String(value ?? "")
      .trim()
      .toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) states.add(code);
  }
  return [...states];
}

export function normalizeParticipantState(raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  const code = String(raw).trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

async function loadChallengeConfigUncached(): Promise<ChallengeConfig> {
  const { data, error } = await supabase.from("challenge_config").select("*").eq("id", 1).maybeSingle();
  if (error) {
    if (schemaMissing(error)) throw new ChallengeUnavailable();
    throw error;
  }
  if (!data) throw new ChallengeUnavailable("Challenge configuration is missing.");
  return configFromRow(data as Record<string, unknown>);
}

export async function loadChallengeConfig(): Promise<ChallengeConfig> {
  return rememberChallengeRead(challengeReadKey("config-row"), loadChallengeConfigUncached);
}

export function nominationFeeFor(config: ChallengeConfig, ageCategory: string): number {
  if (ageCategory === "weanling") return config.weanlingFee;
  if (ageCategory === "yearling") return config.yearlingFee;
  return config.twoYoEntryFee;
}

export function divisionPoolAmount(bonusPool: number, config: ChallengeConfig, division: ChallengeDivision): number {
  const pct = config.rules.divisionPoolPct[division] ?? 0;
  return roundMoney((bonusPool * pct) / 100);
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function roundPoints(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
