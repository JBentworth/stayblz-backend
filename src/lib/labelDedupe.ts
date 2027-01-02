/** Keep the first copy of each label. "ICSI only; ICSI only" becomes "ICSI only". */
export function dedupeJoinedLabels(value: unknown, sep = ";"): string {
  if (typeof value !== "string") return "";
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const part of value.split(sep)) {
    const label = part.replace(/\s+/g, " ").trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(label);
  }
  return kept.join(`${sep} `);
}

export function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const label = value.replace(/\s+/g, " ").trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(label);
  }
  return kept;
}
