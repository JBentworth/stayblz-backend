/**
 * An owner note of career money ("Life Time Earnings", "Lifetime Earnings 2024"), not a race.
 * Spaces and a trailing colon or year do not make it a race. A stakes name that merely contains
 * the word is still a race ("Earnings Stakes" is not this).
 */
const EARNINGS_TITLE = /^(?:life[\s-]*time|career|total|overall)\s*earnings$|^earnings$/i;

export function isEarningsSummary(raceName: unknown): boolean {
  if (typeof raceName !== "string") return false;
  const title = raceName
    .trim()
    .replace(/[:.]+$/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s+\d{4}$/g, "")
    .trim();
  return EARNINGS_TITLE.test(title);
}

export type RaceStatRow = {
  race_name?: string | null;
  finish?: number | null;
  earnings_cents?: number | null;
  race_date?: string | null;
};

/** Starts, record and purse from race rows. An earnings note is not a start and is not added again. */
export function statsFromRaces(rows: RaceStatRow[]) {
  const races = rows.filter((row) => !isEarningsSummary(row.race_name));
  let wins = 0;
  let places = 0;
  let shows = 0;
  let earnings = 0;
  let last: string | null = null;
  for (const row of races) {
    if (row.finish === 1) wins += 1;
    else if (row.finish === 2) places += 1;
    else if (row.finish === 3) shows += 1;
    earnings += Number(row.earnings_cents) || 0;
    const day = row.race_date ? String(row.race_date).slice(0, 10) : "";
    if (day && (!last || day > last)) last = day;
  }
  return { starts: races.length, wins, places, shows, earnings_cents: earnings, last_race: last };
}

const money = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

/**
 * A stored race-result post whose title is an earnings note. The row stays as the owner saved it.
 * The page reads it as a horse update, not as a finish.
 */
export function presentPost<T extends { kind?: string; body?: string; result?: { raceName?: string; earningsCents?: number } | null }>(
  post: T,
): T {
  const result = post.result;
  if (!result || !isEarningsSummary(result.raceName)) return post;
  const kind = post.kind === "result" || post.kind === "achievement" ? "horse_update" : post.kind;
  const body = String(post.body ?? "").trim()
    ? post.body
    : typeof result.earningsCents === "number" && result.earningsCents > 0
      ? `${result.raceName} — ${money(result.earningsCents)}`
      : (result.raceName ?? "");
  return { ...post, kind, body, result: null };
}
