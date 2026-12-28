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

const TRACK_ALIASES: Record<string, string> = {
  "los alamitos race course": "los alamitos",
  "los alamitos quarter horse": "los alamitos",
  "nd horse park": "north dakota horse park",
  "north dakota horse park": "north dakota horse park",
  "grants pass downs": "grants pass",
  "remington park heritage place": "remington park",
};

export function trackKey(name: unknown, state: unknown): string {
  let label = typeof name === "string" ? name.replace(/\s+\([^)]*\)\s*$/, "").replace(/\s+/g, " ").trim().toLowerCase() : "";
  label = label.replace(/\brace course\b/g, "").replace(/\s+/g, " ").trim();
  label = TRACK_ALIASES[label] ?? label;
  const place = typeof state === "string" ? state.trim().toLowerCase() : "";
  return `${label}|${place}`;
}

/** Same stakes under a year-prefixed or year-suffixed title, at the same track and season. */
export function raceDedupeKey(track: unknown, name: unknown, year: unknown): string {
  const trackPart = trackKey(track, "").split("|")[0] ?? "";
  let title = typeof name === "string" ? name.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim() : "";
  title = title.replace(/\b20\d{2}\b/g, " ").replace(/\s+/g, " ").trim();
  const season = year == null ? "" : String(year).trim();
  return `${trackPart}|${title}|${season}`;
}
