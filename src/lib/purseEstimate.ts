/**
 * A purse estimate is derived from past official purses. It is not written into the race row.
 * History entries are official amounts with a source URL. An empty history leaves the purse hidden.
 */
import history from "../data/nominationPurseHistory.json";

export type PurseHistory = {
  name: string;
  trackSlug?: string;
  year: number;
  amountCents: number;
  sourceUrl: string;
};

export type PurseEstimate = {
  estimated: true;
  amount_cents: number;
  basis_years: number[];
};

const ROWS = history as PurseHistory[];

/** Two significant figures, in cents. $448,000 becomes $450,000. */
export function roundPurseCents(cents: number) {
  if (!Number.isFinite(cents) || cents <= 0) return 0;
  const dollars = cents / 100;
  const power = Math.floor(Math.log10(dollars));
  const step = 10 ** (power - 1);
  return Math.round(dollars / step) * step * 100;
}

function fold(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function sameStakes(raceName: string, officialName: string) {
  const name = fold(raceName);
  const official = fold(officialName);
  if (official.length < 8) return false;
  return name === official || name.includes(official);
}

/**
 * The published purse wins. Otherwise the last one to three earlier years.
 * Stable purses (the high is within 10% of the low) are averaged. A spread uses the latest year.
 */
export function estimatePurse(
  rows: PurseHistory[],
  race: { name: string; year: number | null; trackSlug?: string },
  publishedCents: number | null,
): PurseEstimate | null {
  if (publishedCents != null && publishedCents > 0) return null;
  if (race.year == null) return null;
  const byYear = new Map<number, number>();
  for (const row of rows) {
    if (!Number.isInteger(row.year) || row.year >= race.year) continue;
    if (!Number.isFinite(row.amountCents) || row.amountCents <= 0) continue;
    if (!row.sourceUrl?.startsWith("https://")) continue;
    if (row.trackSlug && race.trackSlug && row.trackSlug !== race.trackSlug) continue;
    if (!sameStakes(race.name, row.name)) continue;
    if (!byYear.has(row.year)) byYear.set(row.year, row.amountCents);
  }
  const years = [...byYear.keys()].sort((a, b) => b - a).slice(0, 3).sort((a, b) => a - b);
  if (!years.length) return null;
  const amounts = years.map((year) => byYear.get(year) ?? 0);
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  const stable = high <= low * 1.1;
  const latest = years[years.length - 1];
  const chosen = stable ? amounts.reduce((sum, amount) => sum + amount, 0) / amounts.length : (byYear.get(latest) ?? 0);
  const amount = roundPurseCents(chosen);
  if (!amount) return null;
  return { estimated: true, amount_cents: amount, basis_years: stable ? years : [latest] };
}

export function purseEstimateFor(race: { name: string; year: number | null; trackSlug?: string }, publishedCents: number | null) {
  return estimatePurse(ROWS, race, publishedCents);
}
