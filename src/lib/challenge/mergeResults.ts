import { foldHorseName } from "./equibase";
import { sourcePrecedence, type NormalizedChallengeStart } from "./resultsProvider";

/** Stable race+horse key used to collapse the same start from more than one source. */
export function challengeStartKey(start: Pick<NormalizedChallengeStart, "horseId" | "horseName" | "raceDate" | "trackCode" | "raceNumber">): string {
  const horse = start.horseId || foldHorseName(start.horseName) || "unknown";
  return `${start.raceDate}|${start.trackCode}|${start.raceNumber}|${horse}`;
}

/**
 * Keep one start per race+horse. Equibase beats The Racing API, which beats
 * Stayblz internal data. The kept row records the winning source.
 */
export function mergeChallengeStarts(starts: NormalizedChallengeStart[]): NormalizedChallengeStart[] {
  const byKey = new Map<string, NormalizedChallengeStart>();
  for (const start of starts) {
    const key = challengeStartKey(start);
    const current = byKey.get(key);
    if (!current || sourcePrecedence(start.source) < sourcePrecedence(current.source)) {
      byKey.set(key, start);
    }
  }
  return [...byKey.values()].sort(
    (a, b) => a.raceDate.localeCompare(b.raceDate) || a.raceNumber - b.raceNumber || a.horseName.localeCompare(b.horseName),
  );
}
