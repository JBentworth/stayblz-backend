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

/** Case, punctuation, apostrophes, and spaces do not make a different horse. */
export function profileMatchKey(name: string) {
  return normalizeHorseName(name).replace(/[\s']+/g, "");
}

export type WorkoutIndexAlias = {
  id: string;
  name: string;
  nameKey?: string;
  aliases?: string[] | null;
  redirectHorseId?: string | null;
};

export type ProfileMatch = {
  horse: MatchHorse | null;
  confidence: number;
  secondKey: string;
  status: MatchStatus;
  stubId: string | null;
};

function nameDistance(left: string, right: string) {
  if (left === right) return 0;
  if (Math.abs(left.length - right.length) > 2) return 3;
  const prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const next = prev[j];
      prev[j] = left[i - 1] === right[j - 1] ? diagonal : Math.min(prev[j], prev[j - 1], diagonal) + 1;
      diagonal = next;
    }
  }
  return prev[right.length];
}

function stubKeys(stub: WorkoutIndexAlias) {
  return [stub.name, stub.nameKey ?? "", ...(stub.aliases ?? [])].map(profileMatchKey).filter(Boolean);
}

/**
 * Match a sanitized workout name to Stayblz horses.
 * One exact name or alias hit is confirmed. Several hits, or a close spelling, stay suggested.
 */
export function matchWorkoutProfile(name: string, horses: MatchHorse[], stubs: WorkoutIndexAlias[] = []): ProfileMatch {
  const key = profileMatchKey(name);
  if (!key) return { horse: null, confidence: 0, secondKey: "", status: "unmatched", stubId: null };
  const stub = stubs.find((row) => stubKeys(row).includes(key)) ?? null;
  const searchKeys = new Set<string>([key, ...(stub ? stubKeys(stub) : [])]);
  const exact = [...new Map(
    horses
      .filter((horse) => searchKeys.has(profileMatchKey(horse.name)))
      .map((horse) => [`${horse.kind}:${horse.id}`, horse]),
  ).values()];
  if (stub?.redirectHorseId) {
    const redirected = horses.find((horse) => horse.kind === "owner" && horse.id === stub.redirectHorseId) ?? null;
    if (redirected && (exact.length === 0 || (exact.length === 1 && exact[0].kind === "owner" && exact[0].id === redirected.id))) {
      return { horse: redirected, confidence: 1, secondKey: "alias", status: "confirmed", stubId: stub.id };
    }
  }
  if (exact.length === 1) {
    const horse = exact[0];
    const viaAlias = !!stub && profileMatchKey(horse.name) !== key;
    return { horse, confidence: 1, secondKey: viaAlias ? "alias" : "name", status: "confirmed", stubId: stub?.id ?? null };
  }
  if (exact.length > 1) {
    return { horse: null, confidence: 0.5, secondKey: "ambiguous", status: "suggested", stubId: stub?.id ?? null };
  }
  const close = horses
    .map((horse) => ({ horse, distance: nameDistance(profileMatchKey(horse.name), key) }))
    .filter((row) => row.distance > 0 && row.distance <= 2);
  const uniqueClose = [...new Map(close.map((row) => [`${row.horse.kind}:${row.horse.id}`, row])).values()];
  if (uniqueClose.length === 1) {
    return { horse: uniqueClose[0].horse, confidence: 0.6, secondKey: "near", status: "suggested", stubId: stub?.id ?? null };
  }
  if (uniqueClose.length > 1) {
    return { horse: null, confidence: 0.4, secondKey: "ambiguous", status: "suggested", stubId: stub?.id ?? null };
  }
  return { horse: null, confidence: 0, secondKey: "", status: "unmatched", stubId: stub?.id ?? null };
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

/**
 * A horse a title names on purpose ("Work of the Day: Flightline").
 * Capitalized phrases that are not labeled as a horse ("RaceView Network", "Drone Footage") are not names.
 */
export function namesFromTitle(title: string) {
  const marked = title.match(/(?:workout|work of the day|under tack|breeze)[:\-\s]+([A-Z][A-Za-z0-9'’. -]{1,40})/i);
  const name = marked?.[1]?.replace(/\s+/g, " ").replace(/[.,]$/, "").trim() ?? "";
  return name.length > 2 ? [name] : [];
}
