/**
 * Official meet windows stay in the track seed. A 2027 estimate is derived here and is not stored.
 * Day 1–10 is early, 11–20 is mid, and 21 through the end of the month is late.
 */
export type OfficialMeet = {
  season: string;
  start_date: string;
  end_date: string;
  label?: string;
  source_url: string;
  verified_at: string;
};

export type DayBand = "early" | "mid" | "late";

export type ConfirmedMeetWindow = {
  estimated: false;
  start_date: string;
  end_date: string;
  label?: string;
  source_url: string;
};

export type EstimatedMeetWindow = {
  estimated: true;
  basis_years: number[];
  start_band: DayBand;
  start_month: number;
  end_band: DayBand;
  end_month: number;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function dayBand(day: number): DayBand {
  if (day <= 10) return "early";
  if (day <= 20) return "mid";
  return "late";
}

function yearOf(iso: string) {
  return Number(iso.slice(0, 4));
}

function shiftYear(iso: string, years: number) {
  const [year, month, day] = iso.split("-");
  return `${Number(year) + years}-${month}-${day}`;
}

function dayOfYear(iso: string) {
  const [year, month, day] = iso.split("-").map(Number);
  return Math.round((Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / 86_400_000) + 1;
}

function monthDay(year: number, ordinal: number) {
  const at = new Date(Date.UTC(year, 0, ordinal));
  return { month: at.getUTCMonth() + 1, day: at.getUTCDate() };
}

function usable(meets: OfficialMeet[] | null | undefined) {
  return (meets ?? []).filter((meet) => DAY.test(meet.start_date) && DAY.test(meet.end_date) && meet.start_date <= meet.end_date && meet.source_url);
}

function covers2027(meet: OfficialMeet) {
  return meet.start_date >= "2027-01-01" || meet.end_date >= "2027-01-01";
}

function seasonYear(meet: OfficialMeet) {
  return /^\d{4}$/.test(meet.season) ? Number(meet.season) : yearOf(meet.end_date);
}

/** The next official 2027 window, or an estimate from the last one to three past seasons. */
export function meetWindow(meets: OfficialMeet[] | null | undefined, today: string): ConfirmedMeetWindow | EstimatedMeetWindow | null {
  const rows = usable(meets);
  if (!rows.length || !DAY.test(today)) return null;
  const published = rows.filter(covers2027).sort((a, b) => a.start_date.localeCompare(b.start_date));
  const next = published.find((meet) => meet.end_date >= today) ?? published[0];
  if (next) {
    return {
      estimated: false,
      start_date: next.start_date,
      end_date: next.end_date,
      ...(next.label ? { label: next.label } : {}),
      source_url: next.source_url,
    };
  }
  const pastByYear = new Map<number, OfficialMeet[]>();
  for (const meet of rows) {
    if (covers2027(meet)) continue;
    const year = seasonYear(meet);
    if (!Number.isInteger(year) || year >= 2027) continue;
    pastByYear.set(year, [...(pastByYear.get(year) ?? []), meet]);
  }
  const years = [...pastByYear.keys()].sort((a, b) => b - a).slice(0, 3).sort((a, b) => a - b);
  if (!years.length) return null;
  const shifted = years.flatMap((year) =>
    (pastByYear.get(year) ?? []).map((meet) => {
      const delta = 2027 - yearOf(meet.end_date);
      return { start: shiftYear(meet.start_date, delta), end: shiftYear(meet.end_date, delta) };
    }),
  );
  const startOrdinal = Math.round(shifted.reduce((sum, row) => sum + dayOfYear(row.start), 0) / shifted.length);
  const endOrdinal = Math.round(shifted.reduce((sum, row) => sum + dayOfYear(row.end), 0) / shifted.length);
  const start = monthDay(2027, startOrdinal);
  const end = monthDay(2027, endOrdinal);
  return {
    estimated: true,
    basis_years: years,
    start_band: dayBand(start.day),
    start_month: start.month,
    end_band: dayBand(end.day),
    end_month: end.month,
  };
}

export function monthName(month: number) {
  return MONTHS[month - 1] ?? "";
}
