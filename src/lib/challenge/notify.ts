/**
 * Stage 1 notification hook. Records the sustaining-fee nudge so tests and later
 * stages can see it. Real push / bell delivery is Stage 4.
 */
export type SustainingNudge = {
  ownerUserId: string | null;
  horseId: string;
  horseName: string;
  raceDate: string;
  reason: string;
};

const pending: SustainingNudge[] = [];

export function nudgeSustainingFee(nudge: SustainingNudge): void {
  pending.push(nudge);
  if (process.env.NODE_ENV !== "test") {
    console.info(
      `[challenge] sustaining-fee nudge stub horse=${nudge.horseId} date=${nudge.raceDate} reason=${nudge.reason}`,
    );
  }
}

export function pendingSustainingNudges(): SustainingNudge[] {
  return [...pending];
}

export function clearSustainingNudges(): void {
  pending.length = 0;
}
