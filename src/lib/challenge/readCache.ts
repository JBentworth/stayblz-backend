/**
 * Short public Challenge reads. Concurrent misses share one load. Writes drop every
 * Challenge key so the next visitor does not see the previous board.
 * Tests skip this unless FRESH_CACHE=on.
 */
import { dropFreshPrefix, remember } from "../freshCache";

export const CHALLENGE_READ_TTL_MS = 20_000;

const READ_OPTS = {
  ttlMs: CHALLENGE_READ_TTL_MS,
  staleMs: CHALLENGE_READ_TTL_MS,
  timeoutMs: 15_000,
};

function cachePart(value: string | undefined, fallback: string): string {
  const text = String(value ?? "")
    .trim()
    .slice(0, 24);
  return text || fallback;
}

export function challengeReadKey(
  kind: "config" | "config-row" | "pool-summary" | "leaderboard" | "activity",
  parts: Record<string, string | undefined> = {},
) {
  if (kind === "config") return "challenge:config";
  if (kind === "config-row") return "challenge:config-row";
  if (kind === "activity") return `challenge:activity:${cachePart(parts.breed, "ALL")}`;
  if (kind === "pool-summary") {
    return `challenge:pool-summary:${cachePart(parts.quarter, "-")}:${cachePart(parts.period, "-")}:${cachePart(parts.breed, "ALL")}`;
  }
  return `challenge:leaderboard:${cachePart(parts.quarter, "-")}:${cachePart(parts.period, "-")}:${cachePart(parts.division, "-")}:${cachePart(parts.breed, "ALL")}`;
}

export function rememberChallengeRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  return remember(key, READ_OPTS, load);
}

export function dropChallengeReads() {
  dropFreshPrefix("challenge:");
}
