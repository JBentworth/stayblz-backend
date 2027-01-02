import { addDays } from "./claimGame";

/**
 * Day windows and pool-relative value for Claim Game Top 20 picks.
 * Race dates are the stored card dates. "Today" is each track's local calendar
 * day. The week window still starts on the America/Denver day (`utahToday`).
 */

export const PICKS_WINDOWS = ["today", "tomorrow", "week"] as const;
export type PicksWindow = (typeof PICKS_WINDOWS)[number];

export const VALUE_TIER_LABELS = {
  5: "Elite Value",
  4: "Strong Value",
  3: "Solid Value",
  2: "Playable",
  1: "Caution/Watchlist",
} as const;

export type ValueTier = 1 | 2 | 3 | 4 | 5;

export type RelativeValue = {
  relativeValueScore: number;
  percentile: number;
  topPercent: number;
  valueTier: ValueTier;
  valueTierLabel: (typeof VALUE_TIER_LABELS)[ValueTier];
  valueTierPhrase: string;
};

export type WindowSlice = {
  start: string;
  end: string;
  pickCount: number;
  poolSize: number;
  dates: string[];
};

function firstQueryValue(raw: unknown) {
  return Array.isArray(raw) ? raw[0] : raw;
}

/** Omitted or blank `window` stays the current rolling week so existing clients keep the same picks. */
export function parsePicksWindow(raw: unknown): PicksWindow | null {
  if (raw == null || raw === "") return "week";
  const value = String(firstQueryValue(raw) ?? "").trim().toLowerCase();
  if (!value) return "week";
  if (value === "today" || value === "tomorrow" || value === "week") return value;
  if (value === "thisweek" || value === "this-week" || value === "this_week") return "week";
  return null;
}

export function windowBounds(today: string, window: PicksWindow, weekThrough: string) {
  if (window === "today") return { start: today, end: today };
  if (window === "tomorrow") {
    const day = addDays(today, 1);
    return { start: day, end: day };
  }
  return { start: today, end: weekThrough };
}

export function datesInRange(dates: Iterable<string>, start: string, end: string) {
  return [...new Set([...dates].filter((date) => date >= start && date <= end))].sort();
}

export function poolSpanPhrase(windowDays: number) {
  return windowDays >= 14 ? "this 14-day pool" : "this week's pool";
}

function round1(value: number) {
  return Math.round(value * 10) / 10;
}

function maxTierForPool(poolSize: number): ValueTier {
  if (poolSize < 5) return 3;
  if (poolSize < 20) return 4;
  return 5;
}

/**
 * Percentile bands with absolute score floors, then a pool-size cap.
 * A 3-horse holiday card cannot mint a Rare Standout, and a weak "best of a
 * weak pool" stays Playable or Watchlist.
 */
export function classifyValueTier(input: {
  percentile: number;
  topPercent: number;
  poolSize: number;
  pickScore: number;
}): ValueTier {
  const { percentile, topPercent, poolSize, pickScore } = input;
  let tier: ValueTier = 1;
  if (poolSize >= 20 && topPercent <= 5 && percentile >= 95 && pickScore >= 50) tier = 5;
  else if (poolSize >= 8 && topPercent <= 15 && percentile >= 85 && pickScore >= 35) tier = 4;
  else if (poolSize >= 5 && (topPercent <= 40 || percentile >= 60) && pickScore >= 20) tier = 3;
  else if (pickScore >= 12 || percentile >= 35) tier = 2;

  if (poolSize < 5) {
    if (pickScore >= 35 && topPercent <= 40) tier = 3;
    else if (pickScore >= 12 || topPercent <= 50) tier = Math.max(tier, 2) as ValueTier;
    else tier = 1;
  }

  const cap = maxTierForPool(poolSize);
  return (tier > cap ? cap : tier) as ValueTier;
}

export function relativeValueForScore(pickScore: number, scores: number[], windowDays: number): RelativeValue {
  const n = scores.length;
  const span = poolSpanPhrase(windowDays);
  if (n <= 0) {
    return {
      relativeValueScore: 1,
      percentile: 0,
      topPercent: 100,
      valueTier: 1,
      valueTierLabel: VALUE_TIER_LABELS[1],
      valueTierPhrase: `Top 100% of ${span}`,
    };
  }
  let better = 0;
  let worse = 0;
  let ties = 0;
  for (const other of scores) {
    if (other > pickScore) better += 1;
    else if (other < pickScore) worse += 1;
    else ties += 1;
  }
  const percentile = n === 1 ? 100 : round1((100 * (worse + 0.5 * (ties - 1))) / (n - 1));
  const topPercent = Math.max(1, Math.min(100, Math.ceil((100 * (better + 1)) / n)));
  const relativeValueScore = Math.max(1, Math.min(100, Math.round(percentile) || 1));
  const valueTier = classifyValueTier({ percentile, topPercent, poolSize: n, pickScore });
  return {
    relativeValueScore,
    percentile,
    topPercent,
    valueTier,
    valueTierLabel: VALUE_TIER_LABELS[valueTier],
    valueTierPhrase: `Top ${topPercent}% of ${span}`,
  };
}

export function relativeValuesForScores(scores: number[], windowDays: number): RelativeValue[] {
  return scores.map((score) => relativeValueForScore(score, scores, windowDays));
}

export function nextActiveRacingDate(dates: string[], today: string) {
  const upcoming = [...new Set(dates.filter((date) => date >= today))].sort();
  return upcoming[0] ?? null;
}
