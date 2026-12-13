/** Automatic matches stay suggested until an owner confirms them. They are never stored as verified. */

export const MATCH_THRESHOLD = 0.8;

export type MatchStatus = "suggested" | "confirmed" | "unmatched";

export type MatchHorse = {
  id: string;
  kind: "owner" | "racing";
  name: string;
  sire?: string;
  dam?: string;
  trainer?: string;
  location?: string;
};

export type NameParts = {
  name: string;
  sire?: string;
  dam?: string;
  trainer?: string;
  track?: string;
};

export function normalizeHorseName(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function chooseMatch(row: NameParts, horses: MatchHorse[]): { horse: MatchHorse | null; confidence: number; secondKey: string; status: MatchStatus } {
  const name = normalizeHorseName(row.name);
  const same = horses.filter((horse) => normalizeHorseName(horse.name) === name);
  if (!same.length) return { horse: null, confidence: 0, secondKey: "", status: "unmatched" };
  const scored = same.map((horse) => {
    if (row.sire && horse.sire && normalizeHorseName(row.sire) === normalizeHorseName(horse.sire)) return { horse, confidence: 0.95, secondKey: "sire" };
    if (row.dam && horse.dam && normalizeHorseName(row.dam) === normalizeHorseName(horse.dam)) return { horse, confidence: 0.95, secondKey: "dam" };
    if (row.trainer && horse.trainer && normalizeHorseName(row.trainer) === normalizeHorseName(horse.trainer)) return { horse, confidence: 0.9, secondKey: "trainer" };
    const place = `${horse.location ?? ""} ${row.track ?? ""}`.toLowerCase();
    if (row.track && place.includes(normalizeHorseName(row.track))) return { horse, confidence: 0.85, secondKey: "track" };
    return { horse, confidence: 0.8, secondKey: "name" };
  });
  scored.sort((a, b) => b.confidence - a.confidence);
  const best = scored[0];
  const tied = scored.filter((item) => item.confidence === best.confidence && item.horse.id !== best.horse.id);
  if (tied.length || best.confidence < MATCH_THRESHOLD) return { horse: null, confidence: best.confidence, secondKey: best.secondKey, status: "unmatched" };
  return { ...best, status: "suggested" };
}

export const SUGGESTED_LABEL = "Suggested match · Not verified";

/** A web address for a matched horse. Unmatched names have no slug. */
export function horseSlug(name: string) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return slug || null;
}

/**
 * A horse named on purpose in a title ("Work of the Day: Flightline").
 * A race-card title such as "Los Alamitos NIGHTTIME Full Card" has no horse name.
 */
export function broadcastHorseName(title: string) {
  const marked = title.match(/(?:workout|work of the day|under tack|breeze)[:\-\s]+([A-Z][A-Za-z0-9'’. -]{1,40})/i);
  const name = marked?.[1]?.replace(/\s+/g, " ").replace(/[.,]$/, "").trim() ?? "";
  return name.length > 2 ? name : null;
}

/** Horse-like names in a YouTube title. "Work of the Day: Flightline" → Flightline. */
export function namesFromTitle(title: string) {
  const found = new Set<string>();
  const marked = title.match(/(?:workout|work of the day|under tack|breeze)[:\-\s]+([A-Z][A-Za-z0-9'’. -]{1,40})/i);
  if (marked?.[1]) found.add(marked[1].replace(/\s+/g, " ").trim());
  for (const part of title.split(/[|\-–—:]/)) {
    const words = part.trim().split(/\s+/);
    if (words.length >= 2 && words.every((word) => /^[A-Z]/.test(word))) found.add(words.join(" "));
  }
  return [...found].map((name) => name.replace(/[.,]$/, "")).filter((name) => name.length > 2);
}
