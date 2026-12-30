import type { ChallengeBreed } from "./breed";
import type { NominatedHorse } from "./stayblz";

/** Sources that can supply Challenge race starts. Fixture is the Equibase test double. */
export const CHALLENGE_RESULT_SOURCES = ["stayblz", "racing_api", "equibase", "fixture"] as const;
export type ChallengeResultSource = (typeof CHALLENGE_RESULT_SOURCES)[number];

/**
 * Normalized start from any results provider. Scoring matches these rows onto
 * nominated horses, then writes `challenge_race_results`.
 */
export type NormalizedChallengeStart = {
  source: ChallengeResultSource;
  horseId: string | null;
  horseName: string;
  sireName: string | null;
  sireId: string | null;
  foalYear: number | null;
  equibaseHorseId: string | null;
  registrationNumber: string | null;
  trackCode: string;
  trackName: string;
  raceDate: string;
  raceNumber: number;
  raceClass: string;
  finishPosition: number;
  fieldSize: number;
  officialEarnings: number;
  speedIndex: number | null;
  chartPdfUrl: string | null;
  isDisqualified: boolean;
  breed: ChallengeBreed | null;
};

export type ChallengeResultsRange = {
  from: string;
  to: string;
  nominated: NominatedHorse[];
};

export type ChallengeProviderStatus = {
  enabled: boolean;
  reason: string | null;
};

export interface ChallengeResultsProvider {
  readonly id: ChallengeResultSource;
  status(): ChallengeProviderStatus;
  fetchStarts(range: ChallengeResultsRange): Promise<NormalizedChallengeStart[]>;
}

export type ChallengeSourceOutcome = {
  source: ChallengeResultSource;
  status: "ok" | "skipped" | "failed";
  fetched: number;
  matched: number;
  upserted: number;
  unmatched: number;
  reason: string | null;
};

const SOURCE_ALIASES: Record<string, ChallengeResultSource> = {
  stayblz: "stayblz",
  racing_api: "racing_api",
  racingapi: "racing_api",
  theracingapi: "racing_api",
  equibase: "equibase",
  fixture: "fixture",
};

export function parseChallengeResultSource(raw: unknown): ChallengeResultSource | null {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return SOURCE_ALIASES[value] ?? null;
}

/**
 * Configured fetch list. Stayblz stays on even when omitted, so Challenge
 * scoring still runs when Equibase or The Racing API is unavailable.
 * Default: stayblz,racing_api,equibase.
 */
export function configuredChallengeSources(raw = process.env.CHALLENGE_RESULT_SOURCES): ChallengeResultSource[] {
  const listed = String(raw ?? "")
    .split(",")
    .map((part) => parseChallengeResultSource(part))
    .filter((part): part is ChallengeResultSource => !!part && part !== "fixture");
  const unique: ChallengeResultSource[] = [];
  for (const source of listed.length ? listed : (["stayblz", "racing_api", "equibase"] as ChallengeResultSource[])) {
    if (!unique.includes(source)) unique.push(source);
  }
  if (!unique.includes("stayblz")) unique.unshift("stayblz");
  return unique;
}

/** Highest-priority source wins when the same race+horse appears more than once. */
export const CHALLENGE_SOURCE_PRECEDENCE: ChallengeResultSource[] = ["equibase", "fixture", "racing_api", "stayblz"];

export function sourcePrecedence(source: ChallengeResultSource): number {
  const rank = CHALLENGE_SOURCE_PRECEDENCE.indexOf(source);
  return rank === -1 ? CHALLENGE_SOURCE_PRECEDENCE.length : rank;
}

export function eachIsoDate(from: string, to: string, cap = 366): string[] {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  const days: string[] = [];
  for (let at = start; at <= end && days.length < cap; at += 86_400_000) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

/** External feeds stay bounded so a YTD cron cannot fan out a year of HTTP calls. */
export function boundedExternalRange(from: string, to: string, maxDays = 31): { from: string; to: string } {
  const days = eachIsoDate(from, to, 400);
  if (days.length <= maxDays) return { from, to };
  return { from: days[days.length - maxDays], to: days[days.length - 1] };
}

export function asPositiveInt(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(String(value ?? "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function asIsoDate(value: unknown): string {
  const text = String(value ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

export function breedFromHint(...parts: Array<string | null | undefined>): ChallengeBreed | null {
  const text = parts.filter(Boolean).join(" ");
  if (/\b(qh|qtr|quarter[\s-]?horse)\b/i.test(text)) return "QH";
  if (/\b(tb|thoroughbred)\b/i.test(text)) return "TB";
  const code = String(parts.find((part) => part && /^[A-Za-z]{2}$/.test(part.trim())) ?? "")
    .trim()
    .toUpperCase();
  if (code === "QH") return "QH";
  if (code === "TB") return "TB";
  return null;
}
