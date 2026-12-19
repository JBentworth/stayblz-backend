/** User-facing notes. Internal scrape and chart remarks stay off the response. */

const INTERNAL = /\b(scrap(?:e|ed|er)|apify|equibase chart|raw chart|chart note|internal note|source file|parsed from)\b/i;

export function publicNote(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  if (!text || INTERNAL.test(text)) return "";
  return text;
}

export function stripWorkoutNotes<T extends Record<string, unknown>>(row: T): T {
  const next: Record<string, unknown> = { ...row };
  for (const key of ["note", "notes", "detail", "comment"]) {
    if (key in next) {
      const cleaned = publicNote(next[key]);
      if (cleaned) next[key] = cleaned;
      else delete next[key];
    }
  }
  return next as T;
}
