const QUARTER_RE = /^(\d{4})-Q([1-4])$/;

export function parseQuarter(quarterId: string): { year: number; quarter: number } | null {
  const match = QUARTER_RE.exec(quarterId);
  if (!match) return null;
  return { year: Number(match[1]), quarter: Number(match[2]) };
}

export function quarterBounds(quarterId: string): { start: string; end: string } | null {
  const parsed = parseQuarter(quarterId);
  if (!parsed) return null;
  const startMonth = (parsed.quarter - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const start = `${parsed.year}-${String(startMonth).padStart(2, "0")}-01`;
  const endDate = new Date(Date.UTC(parsed.year, endMonth, 0));
  const end = `${parsed.year}-${String(endMonth).padStart(2, "0")}-${String(endDate.getUTCDate()).padStart(2, "0")}`;
  return { start, end };
}

export function racingYear(quarterId: string): number {
  return parseQuarter(quarterId)?.year ?? new Date().getUTCFullYear();
}

export function daysRemaining(quarterId: string, today: string): number {
  const bounds = quarterBounds(quarterId);
  if (!bounds) return 0;
  if (today > bounds.end) return 0;
  const from = today;
  const startMs = Date.parse(`${from}T00:00:00Z`);
  const endMs = Date.parse(`${bounds.end}T00:00:00Z`);
  return Math.max(0, Math.round((endMs - startMs) / 86_400_000));
}

export function quarterForDate(isoDate: string): string {
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const quarter = Math.min(4, Math.max(1, Math.ceil(month / 3)));
  return `${year}-Q${quarter}`;
}
