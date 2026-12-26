import { roundMoney } from "./config";
import type { ChallengeConfig } from "./types";

export const WAVE_TIERS = ["founding_1", "founding_2", "founding_3", "growth", "open"] as const;
export type WaveTier = (typeof WAVE_TIERS)[number];

export const BOOK_SIZES = ["small", "mid", "commercial"] as const;
export type BookSize = (typeof BOOK_SIZES)[number];

export const DEFAULT_FOUNDING_1_FEE = 500;
export const DEFAULT_FOUNDING_2_FEE = 1500;
export const DEFAULT_FOUNDING_3_FEE = 2500;
export const DEFAULT_GROWTH_WAVE_FEE = 4000;
export const DEFAULT_OPEN_WAVE_FEE = 5000;
export const DEFAULT_SMALL_BOOK_MULTIPLIER = 0.6;
export const DEFAULT_MID_BOOK_MULTIPLIER = 1;
export const DEFAULT_COMMERCIAL_BOOK_MULTIPLIER = 1.4;
export const DEFAULT_FOUNDING_1_END = 10;
export const DEFAULT_FOUNDING_2_END = 25;
export const DEFAULT_FOUNDING_WAVE_SLOTS = 50;
export const DEFAULT_GROWTH_WAVE_END = 100;
export const DEFAULT_MARES_BRED = 25;
export const MAX_SWAPS_PER_SEASON = 1;

export type WaveLadderStep = {
  tier: WaveTier;
  label: string;
  slotStart: number;
  slotEnd: number | null;
  baseFee: number;
  foundingLockedRenewal: boolean;
};

export type WaveFeeSchedule = {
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
  weanlingFee: number;
  yearlingFee: number;
  twoYoEntryFee: number;
  quarterlySustainingFee: number;
  waveLadder: WaveLadderStep[];
};

export type StallionPriceQuote = {
  role: "stallion";
  maresBred: number;
  bookSize: BookSize;
  bookMultiplier: number;
  slotNumber: number;
  waveTier: WaveTier;
  isFoundingSlot: boolean;
  waveBaseFee: number;
  annualFee: number;
  lockedRenewalFee: number | null;
  foundingSlotsRemaining: number;
  foundingWaveSlots: number;
  currentWave: WaveTier;
  uncapped: true;
  waveLadder: WaveLadderStep[];
};

function num(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function isFoundingWave(tier: WaveTier | string | null | undefined): boolean {
  return tier === "founding_1" || tier === "founding_2" || tier === "founding_3" || tier === "founding";
}

export function waveLadderFromConfig(config: ChallengeConfig): WaveLadderStep[] {
  return [
    {
      tier: "founding_1",
      label: "Early Founding",
      slotStart: 1,
      slotEnd: config.founding1End,
      baseFee: config.founding1Fee,
      foundingLockedRenewal: true,
    },
    {
      tier: "founding_2",
      label: "Founding Tier 2",
      slotStart: config.founding1End + 1,
      slotEnd: config.founding2End,
      baseFee: config.founding2Fee,
      foundingLockedRenewal: true,
    },
    {
      tier: "founding_3",
      label: "Founding Tier 3",
      slotStart: config.founding2End + 1,
      slotEnd: config.foundingWaveSlots,
      baseFee: config.founding3Fee,
      foundingLockedRenewal: true,
    },
    {
      tier: "growth",
      label: "Growth Wave",
      slotStart: config.foundingWaveSlots + 1,
      slotEnd: config.growthWaveEnd,
      baseFee: config.growthWaveFee,
      foundingLockedRenewal: false,
    },
    {
      tier: "open",
      label: "Open Wave",
      slotStart: config.growthWaveEnd + 1,
      slotEnd: null,
      baseFee: config.openWaveFee,
      foundingLockedRenewal: false,
    },
  ];
}

export function waveScheduleFromConfig(config: ChallengeConfig): WaveFeeSchedule {
  return {
    foundingWaveFee: config.founding1Fee,
    founding1Fee: config.founding1Fee,
    founding2Fee: config.founding2Fee,
    founding3Fee: config.founding3Fee,
    growthWaveFee: config.growthWaveFee,
    openWaveFee: config.openWaveFee,
    smallBookMultiplier: config.smallBookMultiplier,
    midBookMultiplier: config.midBookMultiplier,
    commercialBookMultiplier: config.commercialBookMultiplier,
    founding1End: config.founding1End,
    founding2End: config.founding2End,
    foundingWaveSlots: config.foundingWaveSlots,
    growthWaveEnd: config.growthWaveEnd,
    weanlingFee: config.weanlingFee,
    yearlingFee: config.yearlingFee,
    twoYoEntryFee: config.twoYoEntryFee,
    quarterlySustainingFee: config.quarterlySustainingFee,
    waveLadder: waveLadderFromConfig(config),
  };
}

export function waveTierForSlot(
  slotNumber: number,
  config?: Pick<ChallengeConfig, "founding1End" | "founding2End" | "foundingWaveSlots" | "growthWaveEnd">,
): WaveTier {
  const founding1End = config?.founding1End ?? DEFAULT_FOUNDING_1_END;
  const founding2End = config?.founding2End ?? DEFAULT_FOUNDING_2_END;
  const foundingEnd = config?.foundingWaveSlots ?? DEFAULT_FOUNDING_WAVE_SLOTS;
  const growthEnd = config?.growthWaveEnd ?? DEFAULT_GROWTH_WAVE_END;
  if (slotNumber <= founding1End) return "founding_1";
  if (slotNumber <= founding2End) return "founding_2";
  if (slotNumber <= foundingEnd) return "founding_3";
  if (slotNumber <= growthEnd) return "growth";
  return "open";
}

export function waveBaseFee(
  tier: WaveTier,
  config: Pick<ChallengeConfig, "founding1Fee" | "founding2Fee" | "founding3Fee" | "growthWaveFee" | "openWaveFee">,
): number {
  if (tier === "founding_1") return config.founding1Fee;
  if (tier === "founding_2") return config.founding2Fee;
  if (tier === "founding_3") return config.founding3Fee;
  if (tier === "growth") return config.growthWaveFee;
  return config.openWaveFee;
}

export function parseMaresBred(value: unknown, fallback = DEFAULT_MARES_BRED): number | null {
  if (value == null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 10000) return null;
  return n;
}

export function bookSizeFor(maresBred: number): BookSize {
  if (maresBred <= 24) return "small";
  if (maresBred <= 59) return "mid";
  return "commercial";
}

export function bookMultiplierFor(
  maresBred: number,
  config: Pick<ChallengeConfig, "smallBookMultiplier" | "midBookMultiplier" | "commercialBookMultiplier">,
): number {
  const size = bookSizeFor(maresBred);
  if (size === "small") return config.smallBookMultiplier;
  if (size === "mid") return config.midBookMultiplier;
  return config.commercialBookMultiplier;
}

export function stallionAnnualFee(slotNumber: number, maresBred: number, config: ChallengeConfig): number {
  const tier = waveTierForSlot(slotNumber, config);
  return roundMoney(waveBaseFee(tier, config) * bookMultiplierFor(maresBred, config));
}

export function foundingSlotsRemaining(claimedCount: number, foundingWaveSlots = DEFAULT_FOUNDING_WAVE_SLOTS): number {
  return Math.max(0, foundingWaveSlots - claimedCount);
}

export function currentWaveForNextSlot(
  nextSlotNumber: number,
  config?: Pick<ChallengeConfig, "founding1End" | "founding2End" | "foundingWaveSlots" | "growthWaveEnd">,
): WaveTier {
  return waveTierForSlot(nextSlotNumber, config);
}

export function quoteStallionPrice(input: {
  nextSlotNumber: number;
  claimedFoundingSlots: number;
  maresBred: number;
  config: ChallengeConfig;
}): StallionPriceQuote {
  const waveTier = waveTierForSlot(input.nextSlotNumber, input.config);
  const isFoundingSlot = isFoundingWave(waveTier);
  const annualFee = stallionAnnualFee(input.nextSlotNumber, input.maresBred, input.config);
  return {
    role: "stallion",
    maresBred: input.maresBred,
    bookSize: bookSizeFor(input.maresBred),
    bookMultiplier: bookMultiplierFor(input.maresBred, input.config),
    slotNumber: input.nextSlotNumber,
    waveTier,
    isFoundingSlot,
    waveBaseFee: waveBaseFee(waveTier, input.config),
    annualFee,
    lockedRenewalFee: isFoundingSlot ? annualFee : null,
    foundingSlotsRemaining: foundingSlotsRemaining(input.claimedFoundingSlots, input.config.foundingWaveSlots),
    foundingWaveSlots: input.config.foundingWaveSlots,
    currentWave: waveTier,
    uncapped: true,
    waveLadder: waveLadderFromConfig(input.config),
  };
}

export function poolDeltaCents(amount: number, pursePoolSplit: number): number {
  return Math.round(roundMoney((amount * pursePoolSplit) / 100) * 100);
}

export function formatUsdFromCents(cents: number): string {
  const dollars = cents / 100;
  return dollars.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export function seasonYearFromQuarter(activeQuarter: string): number {
  const year = Number(String(activeQuarter).slice(0, 4));
  return Number.isInteger(year) && year >= 2020 ? year : new Date().getUTCFullYear();
}

export function swapsUsedThisSeason(used: unknown, storedSeason: unknown, currentSeason: number): number {
  const season = num(storedSeason, 0);
  if (season !== currentSeason) return 0;
  return Math.max(0, Math.floor(num(used, 0)));
}

export function waveColumnMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code ?? "");
  const message = String(error.message ?? "");
  if (["42P01", "PGRST205"].includes(code)) return false;
  return (
    ["42703", "PGRST204"].includes(code) ||
    /column .*(wave_tier|is_founding_slot|locked_renewal_fee|mares_bred_per_year|swaps_used_this_season|founding_1_fee|founding_wave_fee).* does not exist|Could not find the ['"](wave_tier|is_founding_slot|locked_renewal_fee|mares_bred_per_year|swaps_used_this_season|founding_1_fee|founding_wave_fee)['"] column/i.test(
      message,
    )
  );
}

export function activityTableMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code ?? "");
  const message = String(error.message ?? "");
  return ["42P01", "PGRST205"].includes(code) || /challenge_activity_events|Could not find the table/i.test(message);
}
