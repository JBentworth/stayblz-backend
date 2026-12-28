/**
 * Dry-run comparison of a permissioned stallion roster against the published Stayblz directory.
 * BloodHorse and Stallion e-Search are not fetched: their terms forbid automated copying.
 */
import { nameKey } from "./stallionPedigree";

export const BLOCKED_DIRECTORY_HOSTS = [
  "bloodhorse.com",
  "stallionregister.com",
  "stallionesearch.com",
] as const;

export type DirectoryHorse = {
  name: string;
  breed: string;
  foaled?: number | null;
  registration?: string;
  sire?: string;
  dam?: string;
  farm?: string;
  source?: string;
  sourceUrl?: string;
  unclaimed?: boolean;
};

export type GapRow = {
  name: string;
  breed: string;
  foaled: number | null;
  registration: string;
  reason: "missing" | "update" | "claimed" | "duplicate" | "blocked_source";
};

export function directoryHostBlocked(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return BLOCKED_DIRECTORY_HOSTS.some((name) => host === name || host.endsWith(`.${name}`));
  } catch {
    return false;
  }
}

export function assertDirectoryFetchAllowed(url: string): void {
  if (directoryHostBlocked(url)) {
    throw new Error(
      `Refusing to fetch ${url}. BloodHorse and Stallion e-Search terms forbid automated copying without written permission.`,
    );
  }
}

function breedOf(value: string): string {
  const key = value.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (key === "tb" || key === "thoroughbred" || key === "thoroughbreds") return "thoroughbred";
  if (key === "qh" || key === "quarter horse" || key === "quarterhorse" || key === "quarter_horse") return "quarter_horse";
  return value.trim().toLowerCase().replace(/\s+/g, "_");
}

function yearOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d{4}$/.test(value.trim())) return Number(value.trim());
  return null;
}

export function horseKey(horse: DirectoryHorse): string {
  const breed = breedOf(horse.breed);
  const registration = (horse.registration ?? "").trim().toLowerCase();
  if (registration) return `${breed}|reg|${registration}`;
  const year = yearOf(horse.foaled);
  return `${breed}|name|${nameKey(horse.name)}|${year ?? ""}`;
}

export function compareDirectory(listed: DirectoryHorse[], incoming: DirectoryHorse[]) {
  const byKey = new Map<string, DirectoryHorse[]>();
  for (const horse of listed) {
    const key = horseKey(horse);
    const bucket = byKey.get(key) ?? [];
    bucket.push(horse);
    byKey.set(key, bucket);
  }
  const seen = new Set<string>();
  const missing: GapRow[] = [];
  const updates: GapRow[] = [];
  const claimed: GapRow[] = [];
  const duplicates: GapRow[] = [];
  const blocked: GapRow[] = [];
  for (const horse of incoming) {
    const row = (reason: GapRow["reason"]): GapRow => ({
      name: horse.name,
      breed: breedOf(horse.breed),
      foaled: yearOf(horse.foaled),
      registration: (horse.registration ?? "").trim(),
      reason,
    });
    if (horse.sourceUrl && directoryHostBlocked(horse.sourceUrl)) {
      blocked.push(row("blocked_source"));
      continue;
    }
    const key = horseKey(horse);
    if (seen.has(key)) {
      duplicates.push(row("duplicate"));
      continue;
    }
    seen.add(key);
    const matches = byKey.get(key) ?? [];
    if (!matches.length) {
      missing.push(row("missing"));
      continue;
    }
    if (matches.some((item) => item.unclaimed === false)) {
      claimed.push(row("claimed"));
      continue;
    }
    updates.push(row("update"));
  }
  return {
    listed: listed.length,
    incoming: incoming.length,
    missing,
    updates,
    claimed,
    duplicates,
    blocked,
    wouldInsert: missing.length,
    wouldUpdate: updates.length,
    wouldSkipClaimed: claimed.length,
  };
}
