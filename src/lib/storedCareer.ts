/**
 * Stored career figures are shown only when the start counts agree.
 * A FormFav career summary and a career-prize figure are separate fields:
 * prize money is kept only when the stored race list covers those starts.
 * A shorter race list is labeled partial.
 */

export type StoredCareerInput = {
  starts: number;
  wins: number;
  places: number;
  shows: number;
  earnings: number | null;
  storedStarts: number;
  earningsFromPrize?: boolean;
  equibaseDerived?: boolean;
};

export type StoredCareerView = {
  starts: number;
  wins: number;
  places: number;
  shows: number;
  earnings: number | null;
  partial: boolean;
  consistent: boolean;
};

function whole(value: number) {
  return Number.isInteger(value) && value >= 0;
}

/** Wins, seconds, and thirds cannot exceed starts, and starts cannot be fewer than stored finishes. */
export function careerCountsConsistent(starts: number, wins: number, places: number, shows: number, storedStarts: number) {
  if (![starts, wins, places, shows, storedStarts].every(whole)) return false;
  if (starts < 1) return false;
  if (wins + places + shows > starts) return false;
  if (storedStarts > starts) return false;
  return true;
}

export function presentStoredCareer(input: StoredCareerInput): StoredCareerView | null {
  const shows = input.shows ?? 0;
  if (!careerCountsConsistent(input.starts, input.wins, input.places, shows, input.storedStarts)) return null;
  const partial = input.storedStarts < input.starts;
  let earnings = input.earnings;
  if (earnings != null && (!Number.isFinite(earnings) || earnings <= 0)) earnings = null;
  // Equibase-derived prize money stays off checked career rows.
  if (input.equibaseDerived) earnings = null;
  // A career-prize total is a different field from the start count. Keep it only
  // when every counted start is in the stored race list.
  if (input.earningsFromPrize && partial) earnings = null;
  return {
    starts: input.starts,
    wins: input.wins,
    places: input.places,
    shows,
    earnings,
    partial,
    consistent: true,
  };
}

export function storedCareerLabel(partial: boolean) {
  return partial ? "Partial stored record" : "Stored career";
}
