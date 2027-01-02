/**
 * One display name and one dedupe key for a track.
 * FormFav, Horse Racing Nation, and racing_tracks spell the same oval differently
 * (`Parx` / `Parx Racing` / `PRX`). Claim Game uses this so those rows are one start.
 * `canonicalTrackName` in hrnRaceMoney stays the meetings rewrite (Parx Racing only).
 * `mappedTrackSlug` stays the Horse Racing Nation slug, including Belmont at the Big A
 * as belmont-park. Claim Game files that winter meet with Aqueduct, and leaves Belmont Park separate.
 */
import { mappedTrackAliasEntries, mappedTrackSlug } from "./hrnRaceMoney";

const CLAIM_ALIASES: Record<string, string> = {
  "belmont at the big a": "aqueduct",
  "belmont at aqueduct": "aqueduct",
  "the big a": "aqueduct",
  "big a": "aqueduct",
};

/** Title-case of the slug is wrong for these. */
const DISPLAY: Record<string, string> = {
  "santa-anita": "Santa Anita Park",
  "sam-houston": "Sam Houston Race Park",
  "sam-houston-park": "Sam Houston Race Park",
  "golden-gate": "Golden Gate Fields",
};

const SUFFIXES = [
  " race course and slots",
  " racecourse",
  " race course",
  " race track",
  " racetrack",
  " race park",
  " downs",
  " park",
  " racing",
  " fields",
  " races",
];

const PREFIXES = ["hollywood casino at ", "hollywood gaming at "];

export type CanonicalTrack = { name: string; key: string };

function fold(value: string) {
  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function kebab(folded: string) {
  return folded.replace(/ /g, "-");
}

function titleCase(slug: string) {
  return slug
    .split("-")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function stripSuffix(folded: string) {
  for (const suffix of SUFFIXES) {
    if (!folded.endsWith(suffix)) continue;
    const next = folded.slice(0, -suffix.length).trim();
    if (next.length >= 3) return next;
  }
  return null;
}

function stripPrefix(folded: string) {
  for (const prefix of PREFIXES) {
    if (!folded.startsWith(prefix)) continue;
    const next = folded.slice(prefix.length).trim();
    if (next.length >= 3) return next;
  }
  return null;
}

function resolve(folded: string, depth = 0): string | null {
  if (!folded || depth > 4) return null;
  const claim = CLAIM_ALIASES[folded];
  if (claim) return claim;
  const mapped = mappedTrackSlug(folded);
  if (mapped) return mapped;
  const stripped = stripSuffix(folded);
  if (stripped) {
    const via = resolve(stripped, depth + 1);
    if (via) return via;
  }
  const deprefixed = stripPrefix(folded);
  if (deprefixed) return resolve(deprefixed, depth + 1);
  return null;
}

/** Canonical display name and dedupe key. Blank input is null. */
export function canonicalTrack(name: unknown): CanonicalTrack | null {
  if (typeof name !== "string") return null;
  const trimmed = name.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  const folded = fold(trimmed);
  if (!folded) return null;
  const key = resolve(folded);
  if (!key) return { key: kebab(folded), name: trimmed };
  return { key, name: DISPLAY[key] ?? titleCase(key) };
}

/** Display name from a track name or code. Falls back to the trimmed name. */
export function shownTrackName(name: unknown, slug?: unknown): string | null {
  const fromName = canonicalTrack(name);
  if (fromName) return fromName.name;
  const fromSlug = canonicalTrack(slug);
  if (fromSlug) return fromSlug.name;
  return null;
}

const SLUG_TOKEN = /^[a-z0-9-]{2,80}$/;

/**
 * Spellings and slugs that belong to the same Claim Game track.
 * Used when stored race cards still say `Parx` and the board asks for `Parx Racing`.
 */
export function trackLookupAliases(name: unknown): { key: string; names: string[]; slugs: string[] } | null {
  const canon = canonicalTrack(name);
  if (!canon) return null;
  const names = new Set<string>([canon.name]);
  const slugs = new Set<string>([canon.key]);
  if (typeof name === "string") {
    const trimmed = name.replace(/\s+/g, " ").trim();
    if (trimmed) names.add(trimmed);
  }
  const consider = (alias: string) => {
    const mapped = canonicalTrack(alias);
    if (!mapped || mapped.key !== canon.key) return;
    names.add(alias);
    names.add(mapped.name);
    const aliasSlug = kebab(fold(alias));
    if (SLUG_TOKEN.test(aliasSlug)) slugs.add(aliasSlug);
    if (SLUG_TOKEN.test(mapped.key)) slugs.add(mapped.key);
  };
  for (const alias of Object.keys(CLAIM_ALIASES)) consider(alias);
  for (const [alias] of mappedTrackAliasEntries()) consider(alias);
  for (const [slug, display] of Object.entries(DISPLAY)) {
    consider(slug);
    consider(display);
  }
  return { key: canon.key, names: [...names], slugs: [...slugs].filter((slug) => SLUG_TOKEN.test(slug)) };
}
