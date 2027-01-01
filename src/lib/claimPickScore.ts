/**
 * Stayblz Score (0–100) for Claim Game cards and public horse profiles.
 * Seven stored factors, three sex tracks. A missing factor stays in the
 * denominator at the neutral baseline 0.45. Nothing here invents a sale,
 * stud fee, stakes finish, or sibling.
 */
import { utahToday } from "./appTime";
import {
  aggregateStakesCredentials,
  gradeFromText,
  stakesKnown,
  type CareerStartFact,
  type StakesCredentials,
  type StakesGrade,
} from "./claimPickStakes";

export type FactorTier = "strong" | "good" | "neutral" | "weak" | "unavailable";
export type OverallGrade = "elite" | "strong" | "solid" | "fair" | "caution";
export type ValueTier = 1 | 2 | 3 | 4 | 5;
export type ScoreTrack = "fillies_mares" | "intact_males" | "geldings";
export type DataConfidence = "high" | "medium" | "low";
export type FactorKey =
  | "earnings_per_start"
  | "consistency_itm"
  | "own_black_type"
  | "form_soundness"
  | "female_family"
  | "sire_appeal"
  | "sales_history";

export type ScoreFactorKey = FactorKey | "age_runway";

export type ScoreFactor = {
  key: ScoreFactorKey;
  label: string;
  weight: number;
  maxWeight: number;
  ratio: number;
  score: number;
  available: boolean;
  tier: FactorTier;
  displayValue: string;
  note: string | null;
};

export type ScoreBreakdown = {
  factors: ScoreFactor[];
  factorsAvailableCount: number;
  factorsTotalCount: 7;
};

export type AgeAndRunwayAdjustment = {
  points: number;
  age: number | null;
  careerStarts: number | null;
  label: "Age & runway";
  summary: string;
};

export type CommercialValueEstimate = {
  lowUsd: number;
  highUsd: number;
  midpointUsd: number;
  vsClaimPct: number | null;
  basis: string[];
  confidence: "high" | "medium" | "low";
  disclaimer: string;
};

export type StudFeeFact = {
  sireStudFeeCents: number | null;
  sireStudFeeYear: number | null;
  sireStudFeeLabel: string | null;
  sireFarm: string | null;
};

export type RaceRecordFact = {
  starts: number;
  wins: number;
  places: number;
  shows: number;
  label: string;
};

export type WorkoutFact = {
  date: string | null;
  track?: string | null;
  distance?: string | null;
};

/** Off unless FEATURE_CLAIM_GAME_VALUATION_V2 is exactly "on". Read at call time so a reload can flip it. */
export function claimGameValuationV2On() {
  return (process.env.FEATURE_CLAIM_GAME_VALUATION_V2 ?? "").trim() === "on";
}

/** Legacy card version. V2 valuation uses 3 so cached cards rebuild when the flag flips. */
export const CLAIM_PICK_CARD_VERSION_LEGACY = 2;
export const CLAIM_PICK_CARD_VERSION_V2 = 3;

/** Bump when Claim Game card enrichment or scoring inputs change so cached snapshots rebuild. */
export const CLAIM_PICK_CARD_VERSION = 2;

/** Current card version. Reads the valuation flag at call time so a reload can turn V2 on or off. */
export function claimPickCardVersion() {
  return claimGameValuationV2On() ? CLAIM_PICK_CARD_VERSION_V2 : CLAIM_PICK_CARD_VERSION_LEGACY;
}

/** Cache-key fragment so presented boards and picks rebuild when the valuation flag changes. */
export function claimGameValuationCacheTag() {
  return claimGameValuationV2On() ? "val2" : "val1";
}

export type ClaimPickCard = StudFeeFact & StakesCredentials & {
  cardVersion: number;
  siblingsAvailable: boolean;
  siblingsNote: string;
  stayblzScore: number;
  overallScore: number;
  overallGrade: OverallGrade;
  scoreTrack: ScoreTrack;
  dataConfidence: DataConfidence;
  dataCoveragePct: number;
  scoreBreakdown: ScoreBreakdown;
  whatsGood: string[];
  whatsNotGood: string[];
  commercialValueEstimate: CommercialValueEstimate | null;
  /** Present when FEATURE_CLAIM_GAME_VALUATION_V2 is exactly "on". */
  ageAndRunway?: AgeAndRunwayAdjustment | null;
  /** Set after a request-path score so a still-null estimate is not rebuilt on every board read. */
  commercialResolved?: boolean;
  valueTier: ValueTier;
  valueTierLabel: (typeof VALUE_TIER_FROM_SCORE)[ValueTier];
  valueTierPhrase: string;
};

export type ClaimPickScoreInput = {
  horseName: string;
  sex: string | null;
  age: number | null;
  claimingPrice: number | null;
  optionalClaiming: boolean;
  record: string | null;
  earningsUsd: number | null;
  salePriceUsd: number | null;
  sireSalePriceUsd?: number | null;
  ownBlackType: boolean | null;
  ownBlackTypeText: string | null;
  ownStakesWinner: boolean | null;
  ownStakesPlaced: boolean | null;
  damStakesWinner: boolean | null;
  damStakesPlaced: boolean | null;
  damBlackTypeText?: string | null;
  careerStarts?: CareerStartFact[] | null;
  studFee?: StudFeeFact | null;
  entryDate?: string | null;
  layoffDays?: number | null;
  lastStartDate?: string | null;
  classDrop?: boolean | null;
  workouts?: WorkoutFact[] | null;
  notableSiblingCount?: number | null;
};

export const NEUTRAL_RATIO = 0.45;
export const MISSING_NOTE = "Not on file (neutral baseline)";

export const TRACK_WEIGHTS: Record<ScoreTrack, Record<FactorKey, number>> = {
  fillies_mares: {
    earnings_per_start: 22,
    consistency_itm: 14,
    own_black_type: 16,
    form_soundness: 14,
    female_family: 14,
    sire_appeal: 10,
    sales_history: 10,
  },
  intact_males: {
    earnings_per_start: 26,
    consistency_itm: 16,
    own_black_type: 16,
    form_soundness: 18,
    female_family: 8,
    sire_appeal: 8,
    sales_history: 8,
  },
  geldings: {
    earnings_per_start: 30,
    consistency_itm: 18,
    own_black_type: 12,
    form_soundness: 22,
    female_family: 6,
    sire_appeal: 4,
    sales_history: 8,
  },
};

export const FACTOR_LABELS: Record<ScoreFactorKey, string> = {
  earnings_per_start: "Earnings / start vs tag",
  consistency_itm: "Consistency (ITM %)",
  own_black_type: "Own black type",
  form_soundness: "Form, soundness & wear",
  female_family: "Female family",
  sire_appeal: "Sire commercial appeal",
  sales_history: "Sales history vs tag",
  age_runway: "Age & runway",
};

export const FACTOR_ORDER: FactorKey[] = [
  "earnings_per_start",
  "consistency_itm",
  "own_black_type",
  "form_soundness",
  "female_family",
  "sire_appeal",
  "sales_history",
];

export const VALUE_TIER_FROM_SCORE = {
  5: "Elite",
  4: "Strong",
  3: "Solid",
  2: "Playable",
  1: "Caution",
} as const;

const DISCLAIMER = "Rule-based estimate from stored earnings, age, sex, black type, stud fee, and sale history. Not an appraisal.";
const DAY_MS = 86_400_000;

function moneyLabel(cents: number) {
  return `$${Math.round(cents / 100).toLocaleString("en-US")}`;
}

function usdLabel(amount: number) {
  if (amount >= 1000) {
    const thousands = amount / 1000;
    return `$${thousands.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function claimTagLabel(price: number) {
  const thousands = price / 1000;
  if (price >= 1000) return `$${thousands.toFixed(1).replace(/\.0$/, "")}K`;
  return `$${Math.round(price).toLocaleString("en-US")}`;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function round1(value: number) {
  return Math.round(value * 10) / 10;
}

function dayStamp(value: string | null | undefined) {
  const text = (value ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function daysBetween(from: string, to: string) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / DAY_MS);
}

export function sexVerified(sex: string | null) {
  return /^(filly|mare|colt|horse|gelding|ridgling|entire(?: horse)?)$/i.test((sex ?? "").trim());
}

export function scoreTrackFor(sex: string | null): ScoreTrack {
  const value = (sex ?? "").trim().toLowerCase();
  if (value === "filly" || value === "mare") return "fillies_mares";
  if (value === "colt" || value === "horse" || value === "ridgling" || value === "entire" || value === "entire horse") return "intact_males";
  return "geldings";
}

function isGelding(sex: string | null) {
  return /^gelding$/i.test(sex ?? "");
}

function isFemale(sex: string | null) {
  return /^(filly|mare)$/i.test(sex ?? "");
}

function sexWord(sex: string | null) {
  const value = (sex ?? "").trim().toLowerCase();
  if (value === "filly" || value === "mare" || value === "colt" || value === "horse" || value === "gelding" || value === "ridgling") return value;
  return "horse";
}

function recordFromStartsList(starts?: CareerStartFact[] | null): RaceRecordFact | null {
  if (!starts || !starts.length) return null;
  let wins = 0;
  let places = 0;
  let shows = 0;
  let finished = 0;
  for (const start of starts) {
    if (start.finishPosition == null) continue;
    finished += 1;
    if (start.finishPosition === 1) wins += 1;
    else if (start.finishPosition === 2) places += 1;
    else if (start.finishPosition === 3) shows += 1;
  }
  if (finished > 0) {
    return { starts: starts.length, wins, places, shows, label: `${starts.length} sts: ${wins}-${places}-${shows}` };
  }
  return null;
}

/**
 * Pick the most complete lifetime career record across sources (e.g. stored value row vs
 * formfav_horse_profiles). Matches publicHorseHistory.ts, which prefers the higher starts count.
 */
export function pickBestCareerRecord(...candidates: Array<string | null | undefined>): string | null {
  let bestText: string | null = null;
  let bestStarts = -1;
  let fallback: string | null = null;
  for (const candidate of candidates) {
    const trimmed = typeof candidate === "string" ? candidate.trim() : "";
    if (!trimmed) continue;
    if (!fallback) fallback = trimmed;
    const parsed = parseRaceRecord(trimmed);
    if (parsed && parsed.starts > bestStarts) {
      bestStarts = parsed.starts;
      bestText = trimmed;
    }
  }
  return bestText ?? fallback;
}

/**
 * Reconcile stale claiming-tag multiples embedded in carried/archived why_value or summary_notes
 * prose (e.g. "Auction sale $47,000 (9.4x $5,000 tag)") against the current entry's claiming price.
 */
export function reconcileTagMultiples(textValue: string | null | undefined, currentTag: number | null | undefined): string | null {
  if (textValue == null) return null;
  if (currentTag == null || !Number.isFinite(currentTag) || currentTag <= 0) return textValue;
  const tagFormatted = Math.round(currentTag).toLocaleString("en-US");
  return textValue.replace(
    /(\$(\d[\d,]*(?:\.\d+)?)\s*\(\s*)[\d]+(?:\.[\d]+)?\s*[x×]\s*\$(\d[\d,]*(?:\.\d+)?)\s*tag(\s*\))/gi,
    (match, prefix: string, amountRaw: string, oldTagRaw: string, suffix: string) => {
      const amount = Number(amountRaw.replace(/,/g, ""));
      const oldTag = Number(oldTagRaw.replace(/,/g, ""));
      if (!Number.isFinite(amount) || !Number.isFinite(oldTag) || oldTag <= 0) return match;
      if (Math.round(oldTag) === Math.round(currentTag)) return match;
      const multiple = Math.round((amount / currentTag) * 10) / 10;
      return `${prefix}${multiple}x $${tagFormatted} tag${suffix}`;
    },
  );
}

export function parseRaceRecord(record: string | null, starts?: CareerStartFact[] | null): RaceRecordFact | null {
  const text = (record ?? "").replace(/\s+/g, " ").trim();
  const fromStarts = recordFromStartsList(starts);
  const labeled = text.match(/(\d+)\s*(?:sts|starts)\s*:?\s*(\d+)\s*[-–]\s*(\d+)\s*[-–]\s*(\d+)/i)
    ?? text.match(/(\d+)\s*:\s*(\d+)\s*[-–]\s*(\d+)\s*[-–]\s*(\d+)/);
  if (labeled) {
    const startsCount = Number(labeled[1]);
    const wins = Number(labeled[2]);
    const places = Number(labeled[3]);
    const shows = Number(labeled[4]);
    if (startsCount > 0) {
      if (fromStarts && fromStarts.starts > startsCount) return fromStarts;
      return { starts: startsCount, wins, places, shows, label: `${startsCount} sts: ${wins}-${places}-${shows}` };
    }
  }
  const compact = text.match(/\b(\d+)\s*[-–]\s*(\d+)\s*[-–]\s*(\d+)\b/);
  if (compact && starts && starts.length) {
    return {
      starts: starts.length,
      wins: Number(compact[1]),
      places: Number(compact[2]),
      shows: Number(compact[3]),
      label: `${starts.length} sts: ${compact[1]}-${compact[2]}-${compact[3]}`,
    };
  }
  return fromStarts;
}

function tierFor(ratio: number, available: boolean): FactorTier {
  if (!available) return "unavailable";
  if (ratio >= 0.75) return "strong";
  if (ratio >= 0.55) return "good";
  if (ratio >= 0.35) return "neutral";
  return "weak";
}

function missingFactor(key: FactorKey, weight: number, displayValue = "Not on file"): ScoreFactor {
  const ratio = NEUTRAL_RATIO;
  return {
    key,
    label: FACTOR_LABELS[key],
    weight,
    maxWeight: weight,
    ratio,
    score: round1(ratio * weight),
    available: false,
    tier: "unavailable",
    displayValue,
    note: MISSING_NOTE,
  };
}

function scoredFactor(key: FactorKey, weight: number, ratio: number, displayValue: string, note: string | null): ScoreFactor {
  const clamped = clamp(ratio, 0, 1);
  return {
    key,
    label: FACTOR_LABELS[key],
    weight,
    maxWeight: weight,
    ratio: clamped,
    score: round1(clamped * weight),
    available: true,
    tier: tierFor(clamped, true),
    displayValue,
    note,
  };
}

export function shrinkTowardNeutral(raw: number, starts: number, k: number) {
  if (!(starts > 0) || !(k > 0)) return NEUTRAL_RATIO;
  return (starts * raw + k * NEUTRAL_RATIO) / (starts + k);
}

function epsRaw(ratio: number) {
  if (ratio >= 0.5) return 1;
  if (ratio >= 0.3) return 0.8;
  if (ratio >= 0.18) return 0.62;
  if (ratio >= 0.1) return 0.45;
  if (ratio >= 0.05) return 0.28;
  return 0.12;
}

function itmRaw(itm: number) {
  if (itm >= 0.6) return 1;
  if (itm >= 0.45) return 0.78;
  if (itm >= 0.32) return 0.55;
  if (itm >= 0.2) return 0.35;
  return 0.15;
}

function winCredential(grade: StakesGrade) {
  if (grade === "G1") return 1;
  if (grade === "G2") return 0.82;
  if (grade === "G3") return 0.66;
  if (grade === "Listed") return 0.5;
  return 0.46;
}

function placeCredential(grade: StakesGrade) {
  if (grade === "G1") return 0.85;
  if (grade === "G2") return 0.68;
  if (grade === "G3") return 0.52;
  if (grade === "Listed") return 0.38;
  return 0.34;
}

function bestOwnCredential(credentials: StakesCredentials) {
  let best = 0;
  const wins = credentials.stakesWins;
  const placed = credentials.stakesPlaced;
  if (wins.g1) best = Math.max(best, winCredential("G1"));
  if (wins.g2) best = Math.max(best, winCredential("G2"));
  if (wins.g3) best = Math.max(best, winCredential("G3"));
  if (wins.listed) best = Math.max(best, winCredential("Listed"));
  if (wins.blackType) best = Math.max(best, winCredential("Black-Type"));
  if (placed.g1) best = Math.max(best, placeCredential("G1"));
  if (placed.g2) best = Math.max(best, placeCredential("G2"));
  if (placed.g3) best = Math.max(best, placeCredential("G3"));
  if (placed.listed) best = Math.max(best, placeCredential("Listed"));
  if (placed.blackType) best = Math.max(best, placeCredential("Black-Type"));
  return best;
}

function damWinRatio(grade: StakesGrade | null) {
  if (grade === "G1") return 0.85;
  if (grade === "G2") return 0.75;
  if (grade === "G3") return 0.68;
  if (grade === "Listed") return 0.58;
  return 0.55;
}

function damPlaceRatio(grade: StakesGrade | null) {
  if (grade === "G1") return 0.62;
  if (grade === "G2") return 0.55;
  if (grade === "G3") return 0.5;
  if (grade === "Listed") return 0.44;
  return 0.42;
}

function finishedStarts(starts: CareerStartFact[] | null | undefined) {
  return (starts ?? [])
    .filter((start) => start.finishPosition != null && dayStamp(start.raceDate))
    .slice()
    .sort((left, right) => String(right.raceDate).localeCompare(String(left.raceDate)));
}

function lastStartDateOf(input: ClaimPickScoreInput) {
  const stored = dayStamp(input.lastStartDate);
  if (stored) return stored;
  const finished = finishedStarts(input.careerStarts);
  return finished[0] ? dayStamp(finished[0].raceDate) : null;
}

function layoffDaysOf(input: ClaimPickScoreInput) {
  if (typeof input.layoffDays === "number" && Number.isFinite(input.layoffDays) && input.layoffDays >= 0) {
    return Math.round(input.layoffDays);
  }
  const last = lastStartDateOf(input);
  const asOf = dayStamp(input.entryDate) ?? utahToday();
  if (!last) return null;
  const days = daysBetween(last, asOf);
  return days != null && days >= 0 ? days : null;
}

function figuresFalling(starts: CareerStartFact[] | null | undefined) {
  const rated = finishedStarts(starts).filter((start) => typeof start.rating === "number" && Number.isFinite(start.rating));
  if (rated.length < 2) return null;
  return (rated[0].rating ?? 0) < (rated[1].rating ?? 0);
}

function recentWorkout(workouts: WorkoutFact[] | null | undefined, asOf: string) {
  if (!workouts || !workouts.length) return false;
  for (const workout of workouts) {
    const date = dayStamp(workout.date);
    if (!date) continue;
    const days = daysBetween(date, asOf);
    if (days != null && days >= 0 && days <= 21) return true;
  }
  return false;
}

function earningsFactor(input: ClaimPickScoreInput, record: RaceRecordFact | null, weight: number): ScoreFactor {
  const claim = input.claimingPrice && input.claimingPrice > 0 ? input.claimingPrice : null;
  if (!claim || input.earningsUsd == null || input.earningsUsd < 0 || !record) {
    return missingFactor("earnings_per_start", weight);
  }
  const eps = input.earningsUsd / record.starts;
  const raw = epsRaw(eps / claim);
  const ratio = shrinkTowardNeutral(raw, record.starts, 3);
  return scoredFactor(
    "earnings_per_start",
    weight,
    ratio,
    `${usdLabel(eps)} / start`,
    `${usdLabel(eps)} earned per start versus a $${claim.toLocaleString("en-US")} tag, after a ${record.starts}-start sample shrink.`,
  );
}

function consistencyFactor(record: RaceRecordFact | null, weight: number): ScoreFactor {
  if (!record) return missingFactor("consistency_itm", weight);
  const itm = (record.wins + record.places + record.shows) / record.starts;
  const raw = itmRaw(itm);
  const ratio = shrinkTowardNeutral(raw, record.starts, 4);
  return scoredFactor(
    "consistency_itm",
    weight,
    ratio,
    `${Math.round(itm * 1000) / 10}% ITM`,
    `${Math.round(itm * 1000) / 10}% in the money across ${record.starts} starts, after a ${record.starts}-start sample shrink.`,
  );
}

function ownBlackTypeFactor(credentials: StakesCredentials, known: boolean, weight: number): ScoreFactor {
  if (!known) return missingFactor("own_black_type", weight);
  const best = bestOwnCredential(credentials);
  if (best <= 0) {
    return scoredFactor("own_black_type", weight, 0.15, "No black type", "Own black type was checked and none is stored.");
  }
  return scoredFactor(
    "own_black_type",
    weight,
    best,
    credentials.stakesGradeRespectLabel ?? "Black type",
    credentials.stakesGradeRespectLabel ? `${credentials.stakesGradeRespectLabel} is the best stored credential.` : "Stored black type on file.",
  );
}

function formFactor(input: ClaimPickScoreInput, record: RaceRecordFact | null, weight: number): ScoreFactor {
  const finished = finishedStarts(input.careerStarts);
  const recent = finished.slice(0, 3);
  const layoff = layoffDaysOf(input);
  const starts = record?.starts ?? (input.careerStarts?.length ? input.careerStarts.length : null);
  const hasRecent = recent.length > 0;
  const hasLayoff = layoff != null;
  const hasWear = input.age != null && starts != null && starts > 0;
  if (!hasRecent && !hasLayoff && !hasWear) return missingFactor("form_soundness", weight);

  let ratio = 0.55;
  const notes: string[] = [];
  if (hasRecent) {
    const itm = recent.filter((start) => (start.finishPosition ?? 99) <= 3).length;
    if (itm >= 2) {
      ratio += 0.2;
      notes.push(`${itm} of the last ${recent.length} starts were in the money`);
    } else if (itm === 0) {
      ratio -= 0.15;
      notes.push(`0 of the last ${recent.length} starts were in the money`);
    }
  }
  if (layoff != null) {
    if (layoff >= 180) {
      ratio -= 0.25;
      notes.push(`${layoff}-day layoff`);
    } else if (layoff >= 90) {
      ratio -= 0.15;
      notes.push(`${layoff}-day layoff`);
    }
  }
  if (hasWear && input.age != null && starts != null) {
    if (input.age <= 4 && starts <= 12) {
      ratio += 0.1;
      notes.push(`age ${input.age} with ${starts} starts`);
    } else if (input.age >= 7 || starts >= 40) {
      ratio -= 0.15;
      notes.push(`age ${input.age} with ${starts} starts`);
    } else if (input.age >= 6 && starts >= 25) {
      ratio -= 0.08;
      notes.push(`age ${input.age} with ${starts} starts`);
    }
  }
  if (input.classDrop === true && figuresFalling(input.careerStarts) !== true) {
    ratio += 0.1;
    notes.push("class drop without falling figures");
  }
  const asOf = dayStamp(input.entryDate) ?? utahToday();
  if (recentWorkout(input.workouts, asOf)) {
    ratio += 0.08;
    notes.push("workout within 21 days");
  }
  ratio = clamp(ratio, 0, 1);
  const displayValue = notes[0] ?? "Form on file";
  const note = notes.length > 1
    ? notes.join("; ")
    : notes.length === 1
      ? null
      : "Stored form, layoff, or age/starts wear.";
  return scoredFactor(
    "form_soundness",
    weight,
    ratio,
    displayValue,
    note,
  );
}

function familyFactor(input: ClaimPickScoreInput, weight: number): ScoreFactor {
  const damChecked = input.damStakesWinner === true
    || input.damStakesWinner === false
    || input.damStakesPlaced === true
    || input.damStakesPlaced === false
    || !!(input.damBlackTypeText && input.damBlackTypeText.trim());
  const siblingsChecked = typeof input.notableSiblingCount === "number" && Number.isFinite(input.notableSiblingCount);
  if (!damChecked && !siblingsChecked) return missingFactor("female_family", weight);

  let ratio = 0.2;
  const notes: string[] = [];
  const grade = gradeFromText(input.damBlackTypeText) ?? (input.damBlackTypeText ? "Black-Type" : null);
  if (input.damStakesWinner === true) {
    ratio = damWinRatio(grade);
    notes.push(grade && grade !== "Black-Type" ? `Dam ${grade} stakes winner` : "Dam stakes winner");
  } else if (input.damStakesPlaced === true) {
    ratio = damPlaceRatio(grade);
    notes.push(grade && grade !== "Black-Type" ? `Dam ${grade} stakes placed` : "Dam stakes placed");
  } else if (damChecked) {
    notes.push("Dam checked with no black type");
  }
  if (siblingsChecked) {
    const notable = Math.max(0, Math.min(2, Math.round(input.notableSiblingCount ?? 0)));
    if (notable > 0) {
      ratio = clamp(ratio + notable * 0.15, 0, 1);
      notes.push(`${notable} notable sibling${notable === 1 ? "" : "s"}`);
    }
  }
  return scoredFactor(
    "female_family",
    weight,
    ratio,
    notes[0] ?? "Family checked",
    notes.join("; ") || "Female family checked.",
  );
}

function sireFactor(input: ClaimPickScoreInput, weight: number): ScoreFactor {
  const fee = input.studFee?.sireStudFeeCents ?? null;
  if (fee == null || fee <= 0) return missingFactor("sire_appeal", weight);
  const feeUsd = fee / 100;
  let ratio = 0.32;
  if (feeUsd >= 100000) ratio = 1;
  else if (feeUsd >= 50000) ratio = 0.82;
  else if (feeUsd >= 25000) ratio = 0.65;
  else if (feeUsd >= 10000) ratio = 0.48;
  // Age is scored only in Age & runway when valuation V2 is on. Sire appeal stays fee-only.
  const yearNote = input.studFee?.sireStudFeeYear ? `${input.studFee.sireStudFeeYear} stud fee` : "stud fee";
  return scoredFactor(
    "sire_appeal",
    weight,
    ratio,
    input.studFee?.sireStudFeeLabel ?? moneyLabel(fee),
    `${yearNote} ${input.studFee?.sireStudFeeLabel ?? moneyLabel(fee)}.`,
  );
}

/** Lifetime start count from a stored record line or finished career rows. */
export function careerStartsCount(record: string | null | undefined, starts?: CareerStartFact[] | null): number | null {
  const parsed = parseRaceRecord(record ?? null, starts);
  if (parsed?.starts) return parsed.starts;
  if (starts?.length) return starts.length;
  return null;
}

function salesFactor(input: ClaimPickScoreInput, weight: number): ScoreFactor {
  const sale = input.salePriceUsd;
  const claim = input.claimingPrice && input.claimingPrice > 0 ? input.claimingPrice : null;
  if (sale == null || sale <= 0 || !claim) return missingFactor("sales_history", weight);
  const ratioSale = sale / claim;
  let ratio = 0.28;
  if (ratioSale >= 3) ratio = 1;
  else if (ratioSale >= 2) ratio = 0.82;
  else if (ratioSale >= 1.2) ratio = 0.62;
  else if (ratioSale >= 0.8) ratio = 0.45;
  return scoredFactor(
    "sales_history",
    weight,
    ratio,
    `$${Math.round(sale).toLocaleString("en-US")}`,
    `Prior sale $${Math.round(sale).toLocaleString("en-US")} versus a $${claim.toLocaleString("en-US")} tag.`,
  );
}

export function overallGradeFor(score: number): OverallGrade {
  if (score >= 85) return "elite";
  if (score >= 70) return "strong";
  if (score >= 55) return "solid";
  if (score >= 40) return "fair";
  return "caution";
}

export function valueTierForOverallScore(score: number): ValueTier {
  if (score >= 85) return 5;
  if (score >= 70) return 4;
  if (score >= 55) return 3;
  if (score >= 40) return 2;
  return 1;
}

export function dataConfidenceFor(coveragePct: number, verifiedSex: boolean): DataConfidence {
  let confidence: DataConfidence = coveragePct >= 80 ? "high" : coveragePct >= 55 ? "medium" : "low";
  if (!verifiedSex) {
    if (confidence === "high") confidence = "medium";
    else confidence = "low";
  }
  return confidence;
}

export function cappedValueTier(score: number, confidence: DataConfidence): ValueTier {
  const tier = valueTierForOverallScore(score);
  if (confidence === "low" && tier > 3) return 3;
  return tier;
}

export function combineFactorScores(factors: ScoreFactor[]) {
  let weighted = 0;
  let coverage = 0;
  let available = 0;
  for (const factor of factors) {
    const ratio = factor.available ? factor.ratio : NEUTRAL_RATIO;
    weighted += factor.weight * ratio;
    if (factor.available) {
      coverage += factor.weight;
      available += 1;
    }
  }
  const stayblzScore = clamp(Math.round(weighted), 0, 100);
  return {
    stayblzScore,
    overallScore: stayblzScore,
    dataCoveragePct: clamp(Math.round(coverage), 0, 100),
    factorsAvailableCount: available,
    factorsTotalCount: 7 as const,
  };
}

function remainingStarts(age: number | null) {
  if (age == null) return 4;
  if (age <= 3) return 8;
  if (age === 4) return 6;
  if (age === 5) return 4;
  if (age === 6) return 3;
  return 2;
}

function gradePremium(grade: StakesGrade | null, female: boolean) {
  if (!grade) return female ? 1.08 : 1.04;
  if (grade === "G1") return female ? 1.7 : 1.35;
  if (grade === "G2") return female ? 1.5 : 1.25;
  if (grade === "G3") return female ? 1.35 : 1.18;
  if (grade === "Listed") return female ? 1.22 : 1.12;
  return female ? 1.15 : 1.08;
}

function estimateCommercialValueLegacy(input: ClaimPickScoreInput, credentials: StakesCredentials, record: RaceRecordFact | null): CommercialValueEstimate | null {
  const earnings = input.earningsUsd != null && input.earningsUsd >= 0 ? input.earningsUsd : null;
  const age = input.age;
  const sex = input.sex;
  if (age == null || !sex) return null;
  const hasBlack = credentials.highestStakesGrade != null || input.ownBlackType || input.ownStakesWinner === true || input.ownStakesPlaced === true;
  const hasFee = (input.studFee?.sireStudFeeCents ?? 0) > 0;
  const hasSale = (input.salePriceUsd ?? 0) > 0;
  const hasSireSale = (input.sireSalePriceUsd ?? 0) > 0;
  if (!hasBlack && !hasFee && !hasSale && !hasSireSale) return null;
  if (earnings == null && !hasSale && !hasSireSale) return null;

  const basis: string[] = [];
  const female = isFemale(sex);
  const starts = record?.starts ?? null;
  const eps = starts && starts > 0 && earnings != null ? earnings / starts : null;
  let racing = 0;
  if (eps != null) {
    racing = eps * remainingStarts(age) * 0.55;
    basis.push(`Racing residual from ${usdLabel(eps)} earned per start and age ${age}`);
  } else if (earnings != null && earnings > 0) {
    racing = earnings * 0.18;
    basis.push(`Racing residual from $${Math.round(earnings).toLocaleString("en-US")} career earnings`);
  }

  let breeding = 0;
  if (female && hasFee && input.studFee?.sireStudFeeCents) {
    const feeUsd = input.studFee.sireStudFeeCents / 100;
    const multiple = credentials.stakesWins.total ? 3.2 : credentials.stakesPlaced.total || hasBlack ? 2.4 : 1.2;
    breeding = feeUsd * multiple;
    basis.push(`Broodmare residual from ${input.studFee.sireStudFeeYear ?? "stored"} sire fee ${input.studFee.sireStudFeeLabel ?? moneyLabel(input.studFee.sireStudFeeCents)}`);
  } else if (female && hasBlack) {
    breeding = Math.max((earnings ?? 0) * 0.35, 15000) * gradePremium(credentials.highestStakesGrade, true);
    basis.push("Broodmare residual from stored black type and earnings");
  }

  let saleComp = 0;
  if (hasSale && input.salePriceUsd) {
    const ageHaircut = age <= 3 ? 0.85 : age <= 5 ? 0.55 : 0.35;
    saleComp = input.salePriceUsd * ageHaircut;
    basis.push(`Prior sale $${Math.round(input.salePriceUsd).toLocaleString("en-US")} aged to a current racing residual`);
  } else if (hasSireSale && input.sireSalePriceUsd) {
    const ageHaircut = age <= 3 ? 0.85 : age <= 5 ? 0.55 : 0.35;
    saleComp = input.sireSalePriceUsd * ageHaircut * 0.5;
    basis.push(`Sire progeny sale $${Math.round(input.sireSalePriceUsd).toLocaleString("en-US")} aged to a current racing residual`);
  }

  const premium = gradePremium(credentials.highestStakesGrade, female);
  let midpoint = (racing + breeding + saleComp) * (hasBlack ? premium : 1);
  if (isGelding(sex) || /^(colt|horse|ridgling)$/i.test(sex)) {
    midpoint = (racing + saleComp) * (hasBlack ? premium : 1);
    if (hasBlack) basis.push("Racing-class residual for a male runner with stored black type");
  }
  if (!(midpoint > 0)) return null;
  midpoint = Math.round(midpoint);
  const lowUsd = Math.max(1, Math.round(midpoint * 0.75));
  const highUsd = Math.round(midpoint * 1.28);
  const claim = input.claimingPrice && input.claimingPrice > 0 ? input.claimingPrice : null;
  const signals = [hasBlack, hasFee, hasSale, hasSireSale].filter(Boolean).length;
  return {
    lowUsd,
    highUsd,
    midpointUsd: midpoint,
    vsClaimPct: claim ? Math.round(((midpoint - claim) / claim) * 1000) / 10 : null,
    basis,
    confidence: signals >= 2 && record ? "high" : record || signals >= 2 ? "medium" : "low",
    disclaimer: DISCLAIMER,
  };
}

function ageRunwayPoints(age: number | null) {
  if (age == null) return 0;
  if (age <= 2) return 6;
  if (age === 3) return 4;
  if (age === 4) return 2;
  if (age === 5) return 0;
  if (age === 6) return -3;
  if (age === 7) return -6;
  return -8;
}

function careerStartsPoints(starts: number | null, age: number | null) {
  if (starts == null || starts < 0) return 0;
  if (starts <= 4 && age != null && age <= 4) return 4;
  if (starts >= 45) return -9;
  if (starts >= 35) return -7;
  if (starts >= 25) return -4;
  return 0;
}

export function ageAndRunwayAdjustment(age: number | null, careerStarts: number | null): AgeAndRunwayAdjustment {
  const agePoints = ageRunwayPoints(age);
  const startsPoints = careerStartsPoints(careerStarts, age);
  const points = clamp(agePoints + startsPoints, -12, 8);
  const ageBit = age == null ? "age not on file" : `${age}yo`;
  const startsBit = careerStarts == null ? "starts not on file" : `${careerStarts} start${careerStarts === 1 ? "" : "s"}`;
  const signed = points > 0 ? `+${points}` : `${points}`;
  return {
    points,
    age,
    careerStarts,
    label: "Age & runway",
    summary: `${ageBit}, ${startsBit}: ${signed} Stayblz Score points`,
  };
}

function ageRunwayFactor(adjustment: AgeAndRunwayAdjustment): ScoreFactor {
  const span = 20;
  const ratio = clamp((adjustment.points + 12) / span, 0, 1);
  return {
    key: "age_runway",
    label: "Age & runway",
    weight: 0,
    maxWeight: 0,
    ratio,
    score: adjustment.points,
    available: adjustment.age != null || adjustment.careerStarts != null,
    tier: adjustment.points >= 4 ? "strong" : adjustment.points >= 1 ? "good" : adjustment.points >= -2 ? "neutral" : "weak",
    displayValue: adjustment.summary,
    note: adjustment.summary,
  };
}

function claimingClassFactor(claim: number, optional: boolean) {
  let factor = 1;
  if (claim > 0 && claim <= 12500) factor *= 0.94;
  else if (claim > 0 && claim <= 20000) factor *= 0.9718;
  if (optional) factor *= 0.98;
  return factor;
}

function ageValueFactor(age: number) {
  if (age <= 2) return 1.1;
  if (age === 3) return 1.06;
  if (age === 4) return 1;
  if (age === 5) return 0.9;
  if (age === 6) return 0.82;
  if (age === 7) return 0.74;
  return 0.68;
}

function startsValueFactor(starts: number | null, age: number) {
  if (starts == null) return 1;
  if (starts <= 4 && age <= 4) return 1.08;
  if (starts <= 12) return 1;
  if (starts <= 24) return 0.95;
  if (starts <= 34) return 0.8607;
  if (starts <= 44) return 0.8;
  return 0.72;
}

function saleAgeHaircut(age: number) {
  if (age <= 3) return 0.68;
  if (age === 4) return 0.5;
  if (age === 5) return 0.34;
  if (age === 6) return 0.28;
  return 0.22;
}

function racingTagMultiple(input: ClaimPickScoreInput, credentials: StakesCredentials, record: RaceRecordFact | null, claim: number) {
  const earnings = input.earningsUsd != null && input.earningsUsd >= 0 ? input.earningsUsd : null;
  const starts = record?.starts ?? null;
  const eps = starts && starts > 0 && earnings != null ? earnings / starts : null;
  let multiple = 1;
  if (eps != null && claim > 0) {
    const ratio = eps / claim;
    if (ratio >= 0.45) multiple = 1.12;
    else if (ratio >= 0.28) multiple = 1.06;
    else if (ratio >= 0.16) multiple = 1.01;
    else if (ratio >= 0.08) multiple = 0.96;
    else multiple = 0.9;
  } else if (earnings != null && claim > 0) {
    multiple = earnings / claim >= 2.5 ? 1.05 : 0.97;
  }
  const female = isFemale(input.sex);
  const grade = credentials.highestStakesGrade;
  if (credentials.stakesWins.total) multiple *= female ? 1.1 : 1.05;
  else if (grade === "G1" || grade === "G2") multiple *= female ? 1.1 : 1.05;
  else if (grade === "G3") multiple *= female ? 1.08 : 1.04;
  else if (credentials.stakesPlaced.total || input.ownBlackType || input.ownStakesPlaced) multiple *= female ? 1.05 : 1.02;
  return multiple;
}

function broodmareTagMultiple(input: ClaimPickScoreInput, credentials: StakesCredentials) {
  if (!isFemale(input.sex)) return 0;
  let multiple = 1.02;
  const grade = credentials.highestStakesGrade;
  if (credentials.stakesWins.total) multiple = 1.26;
  else if (grade === "G1") multiple = 1.32;
  else if (grade === "G2") multiple = 1.26;
  else if (grade === "G3") multiple = 1.1528;
  else if (grade === "Listed") multiple = 1.14;
  else if (credentials.stakesPlaced.total || input.ownBlackType || input.ownStakesPlaced) multiple = 1.155;
  const feeUsd = (input.studFee?.sireStudFeeCents ?? 0) / 100;
  if (feeUsd >= 50000) multiple *= 1.07;
  else if (feeUsd >= 25000) multiple *= 1.035;
  else if (feeUsd >= 10000) multiple *= 1.015;
  // Same-sire sales are light broodmare support only, never a standalone sale comp.
  if ((input.sireSalePriceUsd ?? 0) > 0) multiple *= 1.03;
  return multiple;
}

function tagCapMultiple(age: number, female: boolean, starts: number | null) {
  if (age <= 3 && female && (starts == null || starts <= 6)) return 1.393;
  if (age <= 3) return 1.4;
  if (age === 4) return 1.28;
  if (age === 5) return 1.12;
  return 1.02;
}

function tagFloorMultiple(age: number, gelding: boolean, starts: number | null) {
  if (gelding && starts != null && starts >= 25) return 0.74;
  if (age >= 6) return 0.72;
  return 0.82;
}

const DISCLAIMER_V2 = "Rule-based estimate anchored to the claiming tag, using stored earnings, age, career starts, sex, black type, stud fee, and this horse's own sale. Not an appraisal.";

function estimateCommercialValueV2(input: ClaimPickScoreInput, credentials: StakesCredentials, record: RaceRecordFact | null): CommercialValueEstimate | null {
  const earnings = input.earningsUsd != null && input.earningsUsd >= 0 ? input.earningsUsd : null;
  const age = input.age;
  const sex = input.sex;
  const claim = input.claimingPrice && input.claimingPrice > 0 ? input.claimingPrice : null;
  if (age == null || !sex || claim == null) return null;
  const hasBlack = credentials.highestStakesGrade != null || input.ownBlackType || input.ownStakesWinner === true || input.ownStakesPlaced === true;
  const hasFee = (input.studFee?.sireStudFeeCents ?? 0) > 0;
  const hasSale = (input.salePriceUsd ?? 0) > 0;
  if (!hasBlack && !hasFee && !hasSale && earnings == null) return null;

  const starts = record?.starts ?? null;
  const female = isFemale(sex);
  const gelding = isGelding(sex);
  const classFactor = claimingClassFactor(claim, input.optionalClaiming === true);
  const wear = ageValueFactor(age) * startsValueFactor(starts, age) * classFactor;
  const basis: string[] = [`Anchored to the $${Math.round(claim).toLocaleString("en-US")} claiming tag`];

  const racing = claim * racingTagMultiple(input, credentials, record, claim) * wear;
  basis.push(`Racing value ${usdLabel(racing)} after age, starts, and claiming-class discounts`);

  let broodmare = 0;
  if (female) {
    broodmare = claim * broodmareTagMultiple(input, credentials) * wear;
    basis.push(`Broodmare value ${usdLabel(broodmare)} from stored black type and sire fee`);
    if ((input.sireSalePriceUsd ?? 0) > 0) {
      basis.push("Same-sire sale used only as light broodmare support");
    }
  }

  let midpoint = Math.max(racing, broodmare);
  if (hasSale && input.salePriceUsd) {
    const ownSaleNow = input.salePriceUsd * saleAgeHaircut(age) * startsValueFactor(starts, age) * classFactor;
    const saleWeight = age <= 3 && (starts == null || starts <= 6) ? 0.36 : 0.26;
    midpoint = midpoint * (1 - saleWeight) + ownSaleNow * saleWeight;
    basis.push(`Own sale $${Math.round(input.salePriceUsd).toLocaleString("en-US")} discounted by age, starts, and claiming class`);
  }

  const cap = claim * tagCapMultiple(age, female, starts);
  const floor = claim * tagFloorMultiple(age, gelding, starts);
  midpoint = clamp(midpoint, floor, cap);
  if (!(midpoint > 0)) return null;
  midpoint = Math.round(midpoint);
  const lowUsd = Math.max(1, Math.round(midpoint * 0.85));
  const highUsd = Math.round(midpoint * 1.18);
  const signals = [hasBlack, hasFee, hasSale, earnings != null].filter(Boolean).length;
  return {
    lowUsd,
    highUsd,
    midpointUsd: midpoint,
    vsClaimPct: Math.round(((midpoint - claim) / claim) * 1000) / 10,
    basis,
    confidence: signals >= 2 && record ? "high" : record || signals >= 2 ? "medium" : "low",
    disclaimer: DISCLAIMER_V2,
  };
}

export function estimateCommercialValue(input: ClaimPickScoreInput, credentials: StakesCredentials, record: RaceRecordFact | null): CommercialValueEstimate | null {
  if (claimGameValuationV2On()) return estimateCommercialValueV2(input, credentials, record);
  return estimateCommercialValueLegacy(input, credentials, record);
}

function pushUnique(list: string[], line: string | null) {
  if (!line || list.includes(line) || list.length >= 4) return;
  list.push(line);
}

export function buildProsCons(input: ClaimPickScoreInput, card: {
  credentials: StakesCredentials;
  record: RaceRecordFact | null;
  factors: ScoreFactor[];
  commercial: CommercialValueEstimate | null;
}) {
  const good: string[] = [];
  const bad: string[] = [];
  const sex = sexWord(input.sex);
  const female = isFemale(input.sex);
  if (card.credentials.stakesGradeRespectLabel && female) {
    pushUnique(good, `${card.credentials.stakesGradeRespectLabel} ${sex} — strong broodmare residual`);
  } else if (card.credentials.stakesGradeRespectLabel) {
    pushUnique(good, `${card.credentials.stakesGradeRespectLabel} — stored stakes form`);
  }
  if (input.earningsUsd != null && card.record) {
    const eps = input.earningsUsd / card.record.starts;
    pushUnique(good, `${usdLabel(eps)} earned per start across ${card.record.starts} outings`);
  }
  const fee = input.studFee;
  if (fee?.sireStudFeeLabel && fee.sireStudFeeYear) {
    pushUnique(good, `${fee.sireStudFeeYear} sire stud fee ${fee.sireStudFeeLabel}${fee.sireFarm ? ` at ${fee.sireFarm}` : ""}`);
  }
  if (input.salePriceUsd && input.claimingPrice && input.salePriceUsd > input.claimingPrice) {
    pushUnique(good, `Prior sale $${Math.round(input.salePriceUsd).toLocaleString("en-US")} is above the $${input.claimingPrice.toLocaleString("en-US")} tag`);
  }
  if (card.record && (card.record.wins + card.record.places + card.record.shows) / card.record.starts >= 0.45) {
    pushUnique(good, `${card.record.label} — consistent in-the-money form`);
  }
  if (card.commercial && card.commercial.vsClaimPct != null && card.commercial.vsClaimPct >= 20) {
    pushUnique(good, `Estimated commercial midpoint is ${card.commercial.vsClaimPct}% above the claim tag`);
  }

  if (input.optionalClaiming && input.claimingPrice) {
    pushUnique(bad, `Optional claiming (${claimTagLabel(input.claimingPrice)}) — higher tag requires clean exit plan`);
  }
  if (card.record) {
    const winPct = (card.record.wins / card.record.starts) * 100;
    if (winPct < 12) {
      pushUnique(bad, `${Math.round(winPct * 10) / 10}% win rate (${card.record.wins}-for-${card.record.starts}) — more consistent placer than winner`);
    }
  }
  const missing = card.factors.filter((factor) => !factor.available);
  for (const factor of missing) pushUnique(bad, `${factor.label}: ${MISSING_NOTE}`);
  if (isGelding(input.sex)) pushUnique(bad, "Gelding — no breeding residual after racing");
  if (!sexVerified(input.sex)) pushUnique(bad, "Sex is unverified — scored on the gelding track");
  if (card.record && card.record.starts >= 20 && card.record.wins <= 3) {
    pushUnique(bad, `${card.record.starts} starts with ${card.record.wins} wins — needs a class or trip change to win more often`);
  }
  const weak = card.factors.filter((factor) => factor.tier === "weak");
  for (const factor of weak) pushUnique(bad, `${factor.label}: ${factor.note}`);
  return { whatsGood: good.slice(0, 4), whatsNotGood: bad.slice(0, 4) };
}

export function emptyStudFee(): StudFeeFact {
  return { sireStudFeeCents: null, sireStudFeeYear: null, sireStudFeeLabel: null, sireFarm: null };
}

export function formatStudFeeLabel(cents: number, currency = "USD") {
  if (currency === "USD") return moneyLabel(cents);
  return `${currency} ${Math.round(cents / 100).toLocaleString("en-US")}`;
}

export function stayblzPublicPayload(card: ClaimPickCard) {
  return {
    stayblzScore: card.stayblzScore,
    overallScore: card.overallScore,
    overallGrade: card.overallGrade,
    scoreTrack: card.scoreTrack,
    dataConfidence: card.dataConfidence,
    dataCoveragePct: card.dataCoveragePct,
    valueTier: card.valueTier,
    valueTierLabel: card.valueTierLabel,
    valueTierPhrase: card.valueTierPhrase,
    scoreBreakdown: card.scoreBreakdown,
    factorsAvailableCount: card.scoreBreakdown.factorsAvailableCount,
    factorsTotalCount: card.scoreBreakdown.factorsTotalCount,
    ...(card.ageAndRunway ? { ageAndRunway: card.ageAndRunway } : {}),
  };
}

export function buildClaimPickCard(input: ClaimPickScoreInput): ClaimPickCard {
  const credentials = aggregateStakesCredentials({
    starts: input.careerStarts,
    ownBlackTypeText: input.ownBlackTypeText,
    ownStakesWinner: input.ownStakesWinner,
    ownStakesPlaced: input.ownStakesPlaced,
  });
  const record = parseRaceRecord(input.record, input.careerStarts);
  const known = stakesKnown(credentials, {
    starts: input.careerStarts,
    ownBlackTypeText: input.ownBlackTypeText,
    ownStakesWinner: input.ownStakesWinner,
    ownStakesPlaced: input.ownStakesPlaced,
  }) || input.ownBlackType === true || input.ownBlackType === false;
  const studFee = input.studFee ?? emptyStudFee();
  const scoredInput = { ...input, studFee };
  const track = scoreTrackFor(input.sex);
  const weights = TRACK_WEIGHTS[track];
  const factors: ScoreFactor[] = [
    earningsFactor(scoredInput, record, weights.earnings_per_start),
    consistencyFactor(record, weights.consistency_itm),
    ownBlackTypeFactor(credentials, known, weights.own_black_type),
    formFactor(scoredInput, record, weights.form_soundness),
    familyFactor(scoredInput, weights.female_family),
    sireFactor(scoredInput, weights.sire_appeal),
    salesFactor(scoredInput, weights.sales_history),
  ];
  const combined = combineFactorScores(factors);
  const v2 = claimGameValuationV2On();
  const startsCount = careerStartsCount(input.record, input.careerStarts) ?? record?.starts ?? null;
  const ageAndRunway = v2 ? ageAndRunwayAdjustment(input.age, startsCount) : null;
  if (ageAndRunway) factors.push(ageRunwayFactor(ageAndRunway));
  const stayblzScore = v2 && ageAndRunway
    ? clamp(combined.stayblzScore + ageAndRunway.points, 0, 100)
    : combined.stayblzScore;
  const verified = sexVerified(input.sex);
  const dataConfidence = dataConfidenceFor(combined.dataCoveragePct, verified);
  const commercial = estimateCommercialValue(scoredInput, credentials, record);
  const notes = buildProsCons(scoredInput, { credentials, record, factors, commercial });
  const valueTier = cappedValueTier(stayblzScore, dataConfidence);
  const overallGrade = dataConfidence === "low" && valueTierForOverallScore(stayblzScore) > 3
    ? "solid"
    : overallGradeFor(stayblzScore);
  return {
    ...studFee,
    ...credentials,
    cardVersion: claimPickCardVersion(),
    siblingsAvailable: typeof input.notableSiblingCount === "number" && Number.isFinite(input.notableSiblingCount),
    siblingsNote: typeof input.notableSiblingCount === "number" && Number.isFinite(input.notableSiblingCount)
      ? (input.notableSiblingCount > 0
        ? `${Math.round(input.notableSiblingCount)} notable sibling${Math.round(input.notableSiblingCount) === 1 ? "" : "s"}`
        : "Checked, none notable")
      : "Not on file",
    stayblzScore,
    overallScore: stayblzScore,
    overallGrade,
    scoreTrack: track,
    dataConfidence,
    dataCoveragePct: combined.dataCoveragePct,
    scoreBreakdown: {
      factors,
      factorsAvailableCount: combined.factorsAvailableCount,
      factorsTotalCount: 7,
    },
    whatsGood: notes.whatsGood,
    whatsNotGood: notes.whatsNotGood,
    commercialValueEstimate: commercial,
    ...(ageAndRunway ? { ageAndRunway } : {}),
    valueTier,
    valueTierLabel: VALUE_TIER_FROM_SCORE[valueTier],
    valueTierPhrase: `Stayblz Score ${stayblzScore} · ${VALUE_TIER_FROM_SCORE[valueTier]}`,
  };
}
