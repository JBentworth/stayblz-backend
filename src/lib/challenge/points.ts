import { roundPoints } from "./config";
import type { ChallengeRules, NominationEligibility, PointBreakdown, RacePointInput } from "./types";

export function classKeyFor(raceClass: string | null | undefined): string {
  const text = String(raceClass ?? "").toLowerCase();
  if (!text) return "claiming";
  if (/\bgraded\b|\bgrade\s*[1-3]\b|\bg[1-3]\b/.test(text)) return "graded";
  if (/\bstakes\b|\bfuturity\b|\bderby\b|\bchampion/.test(text)) return "stakes";
  if (/\btrial\b/.test(text)) return "trial";
  if (/\ballowance\b/.test(text)) return "allowance";
  if (/\bmaiden\b/.test(text)) return "maiden";
  if (/\bclaim/.test(text)) return "claiming";
  return "claiming";
}

export function isEligibleForPoints(nomination: NominationEligibility | null | undefined, raceDate: string): boolean {
  if (!nomination) return false;
  if (nomination.status !== "eligible") return false;
  if (!nomination.qtrSustainingPaid) return false;
  if (nomination.sustainingPaidOn && nomination.sustainingPaidOn > raceDate) return false;
  return true;
}

export function eligibilityReason(nomination: NominationEligibility | null | undefined, raceDate: string): string | null {
  if (!nomination) return "no_nomination";
  if (nomination.status !== "eligible") return `status_${nomination.status}`;
  if (!nomination.qtrSustainingPaid) return "sustaining_unpaid";
  if (nomination.sustainingPaidOn && nomination.sustainingPaidOn > raceDate) return "sustaining_paid_after_race";
  return null;
}

export function computeRacePoints(
  race: RacePointInput,
  rules: ChallengeRules,
  nomination: NominationEligibility | null | undefined,
  raceDate: string,
): PointBreakdown {
  const classKey = classKeyFor(race.raceClass);
  const classMultiplier = rules.classMultipliers[classKey] ?? 1;
  const basePoints = rules.baseFinishPoints[String(race.finishPosition)] ?? 0;
  const horsesBeaten = Math.max(0, race.fieldSize - race.finishPosition);
  const fieldBonus = Math.min(rules.fieldBonusCap, roundPoints(horsesBeaten * rules.fieldBonusPerHorse));
  const rawPoints = race.isDisqualified ? 0 : roundPoints(basePoints * classMultiplier + fieldBonus);
  const eligible = !race.isDisqualified && isEligibleForPoints(nomination, raceDate);
  const reason = race.isDisqualified ? "disqualified" : eligibilityReason(nomination, raceDate);
  return {
    basePoints,
    classKey,
    classMultiplier,
    horsesBeaten,
    fieldBonus,
    rawPoints,
    eligible,
    pointsAwarded: eligible ? rawPoints : 0,
    reason: eligible ? null : reason,
  };
}
