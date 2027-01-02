/** Publish racing lists US tracks unless the caller asks for every country. */
export function adminRacingCountry(query: unknown): "us" | "all" {
  const raw = typeof query === "string" ? query.trim().toLowerCase() : "";
  return raw === "all" || raw === "*" ? "all" : "us";
}

export function isUsRacingCountry(country: unknown): boolean {
  const raw = typeof country === "string" ? country.trim().toUpperCase() : "";
  return raw === "" || raw === "US" || raw === "USA";
}

export function filterUsTracks<T extends { country?: unknown }>(rows: T[], scope: "us" | "all"): T[] {
  if (scope === "all") return rows;
  return rows.filter((row) => isUsRacingCountry(row.country));
}

export function filterUsDays<T extends { track?: { country?: unknown } | null }>(rows: T[], scope: "us" | "all"): T[] {
  if (scope === "all") return rows;
  return rows.filter((row) => isUsRacingCountry(row.track?.country));
}
