/**
 * Unified Claim Game card score.
 * Eight stored factors produce one 0–100 overall score. A factor with no
 * stored data is marked unavailable and left out of the denominator, so a
 * missing sale, stud fee, or sibling line never counts as a zero.
 */
import {
  aggregateStakesCredentials,
  stakesKnown,
  type CareerStartFact,
  type StakesCredentials,
  type StakesGrade,
} from "./claimPickStakes";

export type FactorTier = "strong" | "good" | "neutral" | "weak" | "unavailable";
export type OverallGrade = "elite" | "strong" | "solid" | "fair" | "caution";
export type ValueTier = 1 | 2 | 3 | 4 | 5;

export type ScoreFactor = {
  key: "stallionFee" | "raceRecord" | "salesHistory" | "siblings" | "stakesWins" | "stakesPlaced" | "winRatio" | "earningsPerStart";
  label: string;
  score: number | null;
  maxWeight: number;
  tier: FactorTier;
  displayValue: string;
  note: string;
};

export type ScoreBreakdown = {
  factors: ScoreFactor[];
  factorsAvailableCount: number;
  factorsTotalCount: 8;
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

export type ClaimPickCard = StudFeeFact & StakesCredentials & {
  siblingsAvailable: false;
  siblingsNote: "Not on file";
  overallScore: number;
  overallGrade: OverallGrade;
  scoreBreakdown: ScoreBreakdown;
  whatsGood: string[];
  whatsNotGood: string[];
  commercialValueEstimate: CommercialValueEstimate | null;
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
  ownBlackType: boolean;
  ownBlackTypeText: string | null;
  ownStakesWinner: boolean | null;
  ownStakesPlaced: boolean | null;
  damStakesWinner: boolean | null;
  damStakesPlaced: boolean | null;
  careerStarts?: CareerStartFact[] | null;
  studFee?: StudFeeFact | null;
};

export const FACTOR_WEIGHTS = {
  stallionFee: 12,
  raceRecord: 12,
  salesHistory: 10,
  siblings: 8,
  stakesWins: 16,
  stakesPlaced: 12,
  winRatio: 12,
  earningsPerStart: 18,
} as const;

export const VALUE_TIER_FROM_SCORE = {
  5: "Elite Value",
  4: "Strong Value",
  3: "Solid Value",
  2: "Playable",
  1: "Caution/Watchlist",
} as const;

const DISCLAIMER = "Rule-based estimate from stored earnings, age, sex, black type, stud fee, and sale history. Not an appraisal.";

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

export function parseRaceRecord(record: string | null, starts?: CareerStartFact[] | null): RaceRecordFact | null {
  const text = (record ?? "").replace(/\s+/g, " ").trim();
  const labeled = text.match(/(\d+)\s*(?:sts|starts)\s*:?\s*(\d+)\s*[-–]\s*(\d+)\s*[-–]\s*(\d+)/i)
    ?? text.match(/(\d+)\s*:\s*(\d+)\s*[-–]\s*(\d+)\s*[-–]\s*(\d+)/);
  if (labeled) {
    const startsCount = Number(labeled[1]);
    const wins = Number(labeled[2]);
    const places = Number(labeled[3]);
    const shows = Number(labeled[4]);
    if (startsCount > 0) {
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
  if (starts && starts.length) {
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
  }
  return null;
}

function tierFor(score: number, maxWeight: number): FactorTier {
  const ratio = maxWeight > 0 ? score / maxWeight : 0;
  if (ratio >= 0.75) return "strong";
  if (ratio >= 0.55) return "good";
  if (ratio >= 0.35) return "neutral";
  return "weak";
}

function unavailable(key: ScoreFactor["key"], label: string, maxWeight: number, displayValue: string, note: string): ScoreFactor {
  return { key, label, score: null, maxWeight, tier: "unavailable", displayValue, note };
}

function scored(key: ScoreFactor["key"], label: string, maxWeight: number, ratio: number, displayValue: string, note: string): ScoreFactor {
  const score = round1(clamp(ratio, 0, 1) * maxWeight);
  return { key, label, score, maxWeight, tier: tierFor(score, maxWeight), displayValue, note };
}

function gradeWeight(grade: StakesGrade) {
  if (grade === "G1") return 1;
  if (grade === "G2") return 0.82;
  if (grade === "G3") return 0.66;
  if (grade === "Listed") return 0.48;
  return 0.32;
}

function stakesRatio(count: { g1: number; g2: number; g3: number; listed: number; blackType: number }, placing: boolean) {
  const raw = count.g1 * gradeWeight("G1")
    + count.g2 * gradeWeight("G2")
    + count.g3 * gradeWeight("G3")
    + count.listed * gradeWeight("Listed")
    + count.blackType * gradeWeight("Black-Type");
  const ceiling = placing ? 1.15 : 1;
  return clamp(raw / ceiling, 0, 1);
}

function stallionFeeFactor(input: ClaimPickScoreInput): ScoreFactor {
  const fee = input.studFee?.sireStudFeeCents ?? null;
  const year = input.studFee?.sireStudFeeYear ?? null;
  if (fee == null || fee <= 0) {
    return unavailable("stallionFee", "Sire stud fee", FACTOR_WEIGHTS.stallionFee, "Not on file", "No 2027 or 2026 stud fee is on file for this sire.");
  }
  const feeUsd = fee / 100;
  const claim = input.claimingPrice && input.claimingPrice > 0 ? input.claimingPrice : null;
  const ratio = claim ? feeUsd / claim : feeUsd / 20000;
  let points = 0.2;
  if (feeUsd >= 75000 || ratio >= 2) points = 1;
  else if (feeUsd >= 30000 || ratio >= 1) points = 0.78;
  else if (feeUsd >= 15000 || ratio >= 0.5) points = 0.55;
  else if (feeUsd >= 7500 || ratio >= 0.25) points = 0.38;
  if (isFemale(input.sex)) points = clamp(points + 0.08, 0, 1);
  if (isGelding(input.sex)) points = clamp(points * 0.7, 0, 1);
  const yearNote = year ? `${year} stud fee` : "stud fee";
  return scored(
    "stallionFee",
    "Sire stud fee",
    FACTOR_WEIGHTS.stallionFee,
    points,
    input.studFee?.sireStudFeeLabel ?? moneyLabel(fee),
    `${yearNote} ${input.studFee?.sireStudFeeLabel ?? moneyLabel(fee)} versus a ${claim ? `$${claim.toLocaleString("en-US")}` : "claim"} tag.`,
  );
}

function raceRecordFactor(record: RaceRecordFact | null): ScoreFactor {
  if (!record) {
    return unavailable("raceRecord", "Race record", FACTOR_WEIGHTS.raceRecord, "Not on file", "Starts, wins, places, and shows are not on file.");
  }
  const itm = (record.wins + record.places + record.shows) / record.starts;
  let points = 0.15;
  if (itm >= 0.55 && record.starts >= 6) points = 1;
  else if (itm >= 0.45) points = 0.78;
  else if (itm >= 0.32) points = 0.55;
  else if (itm >= 0.2) points = 0.35;
  if (record.starts >= 12) points = clamp(points + 0.05, 0, 1);
  return scored(
    "raceRecord",
    "Race record",
    FACTOR_WEIGHTS.raceRecord,
    points,
    record.label,
    `${Math.round(itm * 1000) / 10}% in the money across ${record.starts} starts.`,
  );
}

function salesFactor(input: ClaimPickScoreInput): ScoreFactor {
  const sale = input.salePriceUsd;
  if (sale == null || sale <= 0) {
    return unavailable("salesHistory", "Sales history", FACTOR_WEIGHTS.salesHistory, "Not on file", "No prior auction sale price is on file.");
  }
  const claim = input.claimingPrice && input.claimingPrice > 0 ? input.claimingPrice : null;
  const ratio = claim ? sale / claim : 1;
  let points = 0.25;
  if (ratio >= 3) points = 1;
  else if (ratio >= 2) points = 0.8;
  else if (ratio >= 1.2) points = 0.6;
  else if (ratio >= 0.8) points = 0.42;
  return scored(
    "salesHistory",
    "Sales history",
    FACTOR_WEIGHTS.salesHistory,
    points,
    `$${Math.round(sale).toLocaleString("en-US")}`,
    claim ? `Prior sale $${Math.round(sale).toLocaleString("en-US")} versus a $${claim.toLocaleString("en-US")} tag.` : `Prior sale $${Math.round(sale).toLocaleString("en-US")}.`,
  );
}

function siblingsFactor(): ScoreFactor {
  return unavailable("siblings", "Siblings", FACTOR_WEIGHTS.siblings, "Not on file", "Black-type siblings are not on file.");
}

function stakesWinsFactor(credentials: StakesCredentials, known: boolean): ScoreFactor {
  if (!known) {
    return unavailable("stakesWins", "Stakes wins", FACTOR_WEIGHTS.stakesWins, "Not on file", "Stakes wins are not on file.");
  }
  const count = credentials.stakesWins;
  const display = count.total ? `${count.total} stakes win${count.total === 1 ? "" : "s"}` : "No stakes wins on file";
  return scored(
    "stakesWins",
    "Stakes wins",
    FACTOR_WEIGHTS.stakesWins,
    stakesRatio(count, false),
    display,
    credentials.stakesGradeRespectLabel && count.total ? credentials.stakesGradeRespectLabel : "No stakes win is stored for this horse.",
  );
}

function stakesPlacedFactor(credentials: StakesCredentials, known: boolean): ScoreFactor {
  if (!known) {
    return unavailable("stakesPlaced", "Stakes placed", FACTOR_WEIGHTS.stakesPlaced, "Not on file", "Stakes placings are not on file.");
  }
  const count = credentials.stakesPlaced;
  const display = count.total ? `${count.total} stakes placing${count.total === 1 ? "" : "s"}` : "No stakes placings on file";
  return scored(
    "stakesPlaced",
    "Stakes placed",
    FACTOR_WEIGHTS.stakesPlaced,
    stakesRatio(count, true),
    display,
    count.g3 ? "Grade 3 stakes placing on file." : count.total ? "Stakes placing on file." : "No stakes placing is stored for this horse.",
  );
}

function winRatioFactor(record: RaceRecordFact | null): ScoreFactor {
  if (!record) {
    return unavailable("winRatio", "Win ratio", FACTOR_WEIGHTS.winRatio, "Not on file", "Win percentage needs a stored start count.");
  }
  const ratio = record.wins / record.starts;
  let points = 0.12;
  if (ratio >= 0.25) points = 1;
  else if (ratio >= 0.16) points = 0.75;
  else if (ratio >= 0.1) points = 0.52;
  else if (ratio >= 0.05) points = 0.32;
  return scored(
    "winRatio",
    "Win ratio",
    FACTOR_WEIGHTS.winRatio,
    points,
    `${Math.round(ratio * 1000) / 10}%`,
    `${record.wins}-for-${record.starts} (${Math.round(ratio * 1000) / 10}% wins).`,
  );
}

function earningsFactor(input: ClaimPickScoreInput, record: RaceRecordFact | null): ScoreFactor {
  if (input.earningsUsd == null || input.earningsUsd < 0 || !record) {
    return unavailable("earningsPerStart", "Earnings per start", FACTOR_WEIGHTS.earningsPerStart, "Not on file", "Career earnings or starts are not on file.");
  }
  const eps = input.earningsUsd / record.starts;
  const claim = input.claimingPrice && input.claimingPrice > 0 ? input.claimingPrice : null;
  const ratio = claim ? eps / claim : eps / 15000;
  let points = 0.12;
  if (ratio >= 0.45) points = 1;
  else if (ratio >= 0.25) points = 0.78;
  else if (ratio >= 0.12) points = 0.55;
  else if (ratio >= 0.06) points = 0.35;
  return scored(
    "earningsPerStart",
    "Earnings per start",
    FACTOR_WEIGHTS.earningsPerStart,
    points,
    `${usdLabel(eps)} / start`,
    `${usdLabel(eps)} earned per start across ${record.starts} outings.`,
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

export function combineFactorScores(factors: ScoreFactor[]) {
  let earned = 0;
  let possible = 0;
  let available = 0;
  for (const factor of factors) {
    if (factor.tier === "unavailable" || factor.score == null) continue;
    earned += factor.score;
    possible += factor.maxWeight;
    available += 1;
  }
  const overallScore = possible > 0 ? Math.round((earned / possible) * 100) : 0;
  return {
    overallScore: clamp(overallScore, 0, 100),
    factorsAvailableCount: available,
    factorsTotalCount: 8 as const,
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

export function estimateCommercialValue(input: ClaimPickScoreInput, credentials: StakesCredentials, record: RaceRecordFact | null): CommercialValueEstimate | null {
  const earnings = input.earningsUsd;
  const age = input.age;
  const sex = input.sex;
  if (earnings == null || earnings < 0 || age == null || !sex) return null;
  const hasBlack = credentials.highestStakesGrade != null || input.ownBlackType || input.ownStakesWinner === true || input.ownStakesPlaced === true;
  const hasFee = (input.studFee?.sireStudFeeCents ?? 0) > 0;
  const hasSale = (input.salePriceUsd ?? 0) > 0;
  if (!hasBlack && !hasFee && !hasSale) return null;

  const basis: string[] = [];
  const female = isFemale(sex);
  const starts = record?.starts ?? null;
  const eps = starts && starts > 0 ? earnings / starts : null;
  let racing = 0;
  if (eps != null) {
    racing = eps * remainingStarts(age) * 0.55;
    basis.push(`Racing residual from ${usdLabel(eps)} earned per start and age ${age}`);
  } else if (earnings > 0) {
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
    breeding = Math.max(earnings * 0.35, 15000) * gradePremium(credentials.highestStakesGrade, true);
    basis.push("Broodmare residual from stored black type and earnings");
  }

  let saleComp = 0;
  if (hasSale && input.salePriceUsd) {
    const ageHaircut = age <= 3 ? 0.85 : age <= 5 ? 0.55 : 0.35;
    saleComp = input.salePriceUsd * ageHaircut;
    basis.push(`Prior sale $${Math.round(input.salePriceUsd).toLocaleString("en-US")} aged to a current racing residual`);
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
  const signals = [hasBlack, hasFee, hasSale].filter(Boolean).length;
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
  if (!fee?.sireStudFeeCents) pushUnique(bad, "Sire stud fee is not on file");
  if (!(input.salePriceUsd && input.salePriceUsd > 0)) pushUnique(bad, "Prior auction sale price is not on file");
  pushUnique(bad, "Sibling black type is not on file");
  if (isGelding(input.sex)) pushUnique(bad, "Gelding — no breeding residual after racing");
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
  });
  const studFee = input.studFee ?? emptyStudFee();
  const scoredInput = { ...input, studFee };
  const factors: ScoreFactor[] = [
    stallionFeeFactor(scoredInput),
    raceRecordFactor(record),
    salesFactor(scoredInput),
    siblingsFactor(),
    stakesWinsFactor(credentials, known),
    stakesPlacedFactor(credentials, known),
    winRatioFactor(record),
    earningsFactor(scoredInput, record),
  ];
  const combined = combineFactorScores(factors);
  const commercial = estimateCommercialValue(scoredInput, credentials, record);
  const notes = buildProsCons(scoredInput, { credentials, record, factors, commercial });
  const valueTier = valueTierForOverallScore(combined.overallScore);
  return {
    ...studFee,
    ...credentials,
    siblingsAvailable: false,
    siblingsNote: "Not on file",
    overallScore: combined.overallScore,
    overallGrade: overallGradeFor(combined.overallScore),
    scoreBreakdown: {
      factors,
      factorsAvailableCount: combined.factorsAvailableCount,
      factorsTotalCount: 8,
    },
    whatsGood: notes.whatsGood,
    whatsNotGood: notes.whatsNotGood,
    commercialValueEstimate: commercial,
    valueTier,
    valueTierLabel: VALUE_TIER_FROM_SCORE[valueTier],
    valueTierPhrase: `Overall ${combined.overallScore} · ${VALUE_TIER_FROM_SCORE[valueTier]}`,
  };
}
