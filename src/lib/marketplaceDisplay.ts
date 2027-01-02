/**
 * Marketplace cards: display-only spelling and unborn-foal facts.
 * Stored rows stay as written. A later apply request can correct the saved location.
 */

const LOCATION_WORDS: Record<string, string> = {
  californa: "California",
  calfornia: "California",
  califonia: "California",
};

/** Show a known misspelling with the usual state name. Other words stay as stored. */
export function shownListingLocation(value: unknown): string {
  const raw = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!raw) return "";
  return raw.replace(/[A-Za-z]+/g, (word) => LOCATION_WORDS[word.toLowerCase()] ?? word);
}

const UNBORN = /\b(in[\s-]?utero|unborn)\b/i;

/** True when the listing is a foal that has not been born, so age and height are not known. */
export function unbornListing(row: { name?: unknown; horse_type?: unknown; type?: unknown; foaled_year?: unknown; foaledYear?: unknown }): boolean {
  const name = typeof row.name === "string" ? row.name : "";
  if (UNBORN.test(name)) return true;
  const type = String(row.horse_type ?? row.type ?? "").toLowerCase();
  const year = Number(row.foaled_year ?? row.foaledYear);
  if (type === "foal" && Number.isInteger(year) && year > new Date().getUTCFullYear()) return true;
  return false;
}

export function listingAge(row: { age?: unknown; name?: unknown; horse_type?: unknown; type?: unknown; foaled_year?: unknown; foaledYear?: unknown }): number | null {
  if (unbornListing(row)) return null;
  return typeof row.age === "number" && Number.isFinite(row.age) ? row.age : row.age == null ? null : Number(row.age);
}

export function listingHeightIn(row: { height_in?: unknown; heightIn?: unknown; name?: unknown; horse_type?: unknown; type?: unknown; foaled_year?: unknown; foaledYear?: unknown }): number | null {
  if (unbornListing(row)) return null;
  const value = row.height_in ?? row.heightIn;
  return typeof value === "number" && Number.isFinite(value) ? value : value == null ? null : Number(value);
}

/** Keyword for the listings `q` filter. SQL wildcards are stripped. */
export function listingKeyword(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const words = value.replace(/[%_*\\,()."':]/g, " ").replace(/\s+/g, " ").trim();
  if (!words) return undefined;
  return words.slice(0, 80);
}
