/** Shop labels. A race title does not repeat its year or the track name already shown beside it. */

export function cleanRaceName(name: unknown, year: unknown, trackName: unknown): string {
  let text = typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
  const yearText = year == null ? "" : String(year).trim();
  if (yearText && /^\d{4}$/.test(yearText)) {
    const yearPattern = new RegExp(`(?:^|\\s)${yearText}(?=\\s|$)`, "g");
    const hits = text.match(yearPattern) ?? [];
    if (hits.length > 1) text = text.replace(yearPattern, " ").replace(/\s+/g, " ").trim();
  }
  const track = typeof trackName === "string" ? trackName.replace(/\s+/g, " ").trim() : "";
  if (track) {
    const doubled = new RegExp(`^${track.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+${track.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    if (doubled.test(text)) text = text.slice(track.length).trim();
  }
  return text;
}

export function trackKey(name: unknown, state: unknown): string {
  const label = typeof name === "string" ? name.replace(/\s+\([^)]*\)\s*$/, "").replace(/\s+/g, " ").trim().toLowerCase() : "";
  const place = typeof state === "string" ? state.trim().toLowerCase() : "";
  return `${label}|${place}`;
}
