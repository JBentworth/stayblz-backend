/**
 * Short public Challenge reads. Concurrent misses share one load. Writes drop every
 * Challenge key so the next visitor does not see the previous board.
 * Tests skip remembered answers unless FRESH_CACHE=on, but still share an in-flight load.
 */
import { dropFreshPrefix, remember } from "../freshCache";

export const CHALLENGE_READ_TTL_MS = 45_000;
export const CHALLENGE_READ_STALE_MS = 5 * 60_000;

const READ_OPTS = {
  ttlMs: CHALLENGE_READ_TTL_MS,
  staleMs: CHALLENGE_READ_STALE_MS,
  timeoutMs: 15_000,
  keepLast: true,
};

const inflight = new Map<string, Promise<unknown>>();

function cachePart(value: string | undefined, fallback: string): string {
  const text = String(value ?? "")
    .trim()
    .slice(0, 48);
  return text || fallback;
}

export function challengeReadKey(
  kind:
    | "config"
    | "config-row"
    | "pool-summary"
    | "leaderboard"
    | "leaderboard-board"
    | "activity"
    | "slots"
    | "slot-rows"
    | "ranking"
    | "my-barn"
    | "payout-ledger"
    | "waitlist",
  parts: Record<string, string | undefined> = {},
) {
  if (kind === "config") return `challenge:config:${cachePart(parts.breed, "QH")}`;
  if (kind === "config-row") return "challenge:config-row";
  if (kind === "slots") return `challenge:slots:${cachePart(parts.breed, "QH")}`;
  if (kind === "slot-rows") return "challenge:slot-rows";
  if (kind === "waitlist") return "challenge:waitlist";
  if (kind === "activity") return `challenge:activity:${cachePart(parts.breed, "QH")}`;
  if (kind === "ranking") {
    return `challenge:ranking:${cachePart(parts.quarter, "-")}:${cachePart(parts.period, "-")}`;
  }
  if (kind === "leaderboard-board") {
    return `challenge:leaderboard-board:${cachePart(parts.quarter, "-")}:${cachePart(parts.period, "-")}:${cachePart(parts.breed, "QH")}`;
  }
  if (kind === "my-barn") {
    return `challenge:my-barn:${cachePart(parts.userId, "-")}:${cachePart(parts.quarter, "-")}`;
  }
  if (kind === "payout-ledger") {
    return `challenge:payout-ledger:${cachePart(parts.userId, "-")}:${cachePart(parts.quarter, "-")}:${cachePart(parts.horseId, "-")}:${cachePart(parts.breed, "QH")}`;
  }
  if (kind === "pool-summary") {
    return `challenge:pool-summary:${cachePart(parts.quarter, "-")}:${cachePart(parts.period, "-")}:${cachePart(parts.breed, "QH")}`;
  }
  return `challenge:leaderboard:${cachePart(parts.quarter, "-")}:${cachePart(parts.period, "-")}:${cachePart(parts.division, "-")}:${cachePart(parts.breed, "QH")}`;
}

function shareInflight<T>(key: string, load: () => Promise<T>): Promise<T> {
  const running = inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const work = load().finally(() => {
    if (inflight.get(key) === work) inflight.delete(key);
  });
  inflight.set(key, work);
  return work;
}

export function rememberChallengeRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === "test" && process.env.FRESH_CACHE !== "on") {
    return shareInflight(key, load);
  }
  return remember(key, READ_OPTS, load);
}

export function dropChallengeReads() {
  dropFreshPrefix("challenge:");
  inflight.clear();
}
