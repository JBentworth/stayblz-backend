import { parseQuarter, quarterBounds, quarterForDate } from "./quarters";

export type ChallengePeriod =
  | { kind: "quarter"; id: string; year: number; quarters: string[] }
  | { kind: "ytd"; id: string; year: number; quarters: string[] };

const YTD_RE = /^(?:(\d{4})-)?YTD$/i;

export function ytdPeriodId(year: number): string {
  return `${year}-YTD`;
}

export function quartersInYear(year: number): string[] {
  return [1, 2, 3, 4].map((quarter) => `${year}-Q${quarter}`);
}

export function yearBounds(year: number): { start: string; end: string } {
  return { start: `${year}-01-01`, end: `${year}-12-31` };
}

export function parseChallengePeriod(
  input: { quarter?: string; period?: string },
  fallbackQuarter: string,
): ChallengePeriod | null {
  const period = String(input.period ?? "").trim();
  const quarter = String(input.quarter ?? "").trim();
  const fallback = parseQuarter(fallbackQuarter);
  const fallbackYear = fallback?.year ?? new Date().getUTCFullYear();

  const ytdYear = (value: string): number | null => {
    const match = YTD_RE.exec(value);
    if (!match && value.toLowerCase() !== "ytd") return null;
    const year = match?.[1] ? Number(match[1]) : parseQuarter(quarter)?.year ?? fallbackYear;
    if (!Number.isInteger(year) || year < 2020 || year > 2100) return null;
    return year;
  };

  const asYtd = (year: number): ChallengePeriod => ({
    kind: "ytd",
    id: ytdPeriodId(year),
    year,
    quarters: quartersInYear(year),
  });

  if (period) {
    const year = ytdYear(period);
    if (year) return asYtd(year);
  }
  if (quarter) {
    const year = ytdYear(quarter);
    if (year) return asYtd(year);
    if (!parseQuarter(quarter)) return null;
    return { kind: "quarter", id: quarter, year: parseQuarter(quarter)!.year, quarters: [quarter] };
  }
  if (!parseQuarter(fallbackQuarter)) return null;
  return {
    kind: "quarter",
    id: fallbackQuarter,
    year: fallbackYear,
    quarters: [fallbackQuarter],
  };
}

export function periodDateBounds(period: ChallengePeriod): { start: string; end: string } {
  if (period.kind === "ytd") return yearBounds(period.year);
  return quarterBounds(period.id) ?? yearBounds(period.year);
}

export function periodForRaceDate(raceDate: string): ChallengePeriod {
  const quarter = quarterForDate(raceDate);
  return { kind: "quarter", id: quarter, year: Number(raceDate.slice(0, 4)), quarters: [quarter] };
}
