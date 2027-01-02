/**
 * North American racing age is the race-date calendar year minus the foaling year.
 * Sex stays whatever the source sent. A stored age is used only to recover a
 * foaling year when the card itself has no foaling year.
 */
export function raceYearOf(raceDate: string): number | null {
  const year = Number(String(raceDate ?? "").slice(0, 4));
  return Number.isInteger(year) && year >= 1980 && year <= 2100 ? year : null;
}

export function foalYearOf(value: unknown): number | null {
  const year = typeof value === "number" ? value : Number(value);
  return Number.isInteger(year) && year >= 1980 && year <= 2100 ? year : null;
}

export function ageNumber(value: unknown): number | null {
  const age = typeof value === "number" ? value : typeof value === "string" && /^\d{1,2}$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isInteger(age) && age >= 1 && age <= 30 ? age : null;
}

export function racingAgeOn(foalYear: unknown, raceDate: string): number | null {
  const year = foalYearOf(foalYear);
  const raceYear = raceYearOf(raceDate);
  if (year == null || raceYear == null) return null;
  const age = raceYear - year;
  return age >= 1 && age <= 30 ? age : null;
}

/** Foaling year from an explicit field, or from a source age that was true on `asOfDate`. */
export function foalYearFromRunner(runner: Record<string, unknown> | null | undefined, asOfDate: string): number | null {
  if (!runner) return null;
  const explicit = foalYearOf(runner.foalYear ?? runner.foaledYear ?? runner.foaled_year ?? runner.foaled ?? runner.foalingYear);
  if (explicit) return explicit;
  const age = ageNumber(runner.age);
  const asOfYear = raceYearOf(asOfDate);
  if (age == null || asOfYear == null) return null;
  return foalYearOf(asOfYear - age);
}

export function presentRunnerAgeSex<T extends Record<string, unknown>>(
  runner: T,
  raceDate: string,
  foalYear?: number | null,
): T {
  const year = foalYearOf(foalYear) ?? foalYearFromRunner(runner, raceDate);
  const age = racingAgeOn(year, raceDate) ?? ageNumber(runner.age);
  return {
    ...runner,
    age,
    sex: runner.sex ?? null,
    foalYear: year,
  };
}

export function presentRaceCardAges<T extends { form?: { runners?: unknown; date?: unknown } | null }>(
  body: T,
  raceDate: string,
  foalYears?: Map<string, number>,
): T {
  const runners = body.form && Array.isArray(body.form.runners) ? body.form.runners : null;
  if (!runners) return body;
  const date = typeof body.form?.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(body.form.date) ? body.form.date.slice(0, 10) : raceDate;
  body.form!.runners = runners.map((row) => {
    if (!row || typeof row !== "object") return row;
    const runner = row as Record<string, unknown>;
    const name = typeof runner.name === "string" ? runner.name.trim().toLowerCase() : "";
    return presentRunnerAgeSex(runner, date, name ? foalYears?.get(name) ?? null : null);
  });
  return body;
}
