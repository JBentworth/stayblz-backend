/**
 * Process-local daily AI spend guards.
 * Defaults match today's effective limits: no extra per-user or global daily
 * Stayblz AI cap. Proposed lower values for Jason: 40 per user, 400 globally.
 * Horse-lookup caps stay on the existing env defaults (500 / 25 / 200).
 * A cache hit or a stored-facts answer does not consume budget.
 * Tests skip the guard unless AI_SPEND_GUARD_IN_TESTS=1 so existing suites stay unchanged.
 */

export const AI_BUDGET_CODE = "ai_daily_budget";
export const AI_BUDGET_MESSAGE =
  "Stayblz AI has reached today's usage limit. Please try again tomorrow.";

/** Proposed lower values. Not applied unless Jason sets the matching env. */
export const PROPOSED_AI_USER_DAILY_BUDGET = 40;
export const PROPOSED_AI_GLOBAL_DAILY_BUDGET = 400;
export const PROPOSED_HORSE_LOOKUP_BACKFILL_DAILY_CAP = 40;
export const PROPOSED_HORSE_LOOKUP_GLOBAL_DAILY_CAP = 80;
export const PROPOSED_HORSE_LOOKUP_USER_DAILY_CAP = 15;

export const DEFAULT_HORSE_LOOKUP_BACKFILL_DAILY_CAP = 200;
export const DEFAULT_HORSE_LOOKUP_GLOBAL_DAILY_CAP = 500;
export const DEFAULT_HORSE_LOOKUP_USER_DAILY_CAP = 25;

type DayHits = { day: string; global: number; users: Map<string, number> };

const hits: DayHits = { day: "", global: 0, users: new Map() };

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

function rollDay() {
  const day = utcDay();
  if (hits.day !== day) {
    hits.day = day;
    hits.global = 0;
    hits.users.clear();
  }
}

function envCap(name: string): number | null {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export function aiUserDailyBudget() {
  return envCap("STAYBLZ_AI_USER_DAILY_BUDGET");
}

export function aiGlobalDailyBudget() {
  return envCap("STAYBLZ_AI_GLOBAL_DAILY_BUDGET");
}

export function horseLookupBackfillDailyCap() {
  const raw = (process.env.HORSE_PUBLIC_LOOKUP_BACKFILL_DAILY_CAP ?? "").trim();
  if (!raw) return DEFAULT_HORSE_LOOKUP_BACKFILL_DAILY_CAP;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_HORSE_LOOKUP_BACKFILL_DAILY_CAP;
}

export function aiSpendGuardsOn() {
  if (process.env.NODE_ENV === "test" && process.env.AI_SPEND_GUARD_IN_TESTS !== "1") return false;
  return aiUserDailyBudget() != null || aiGlobalDailyBudget() != null;
}

export function resetAiSpendGuardForTests() {
  if (process.env.NODE_ENV !== "test") return;
  hits.day = "";
  hits.global = 0;
  hits.users.clear();
}

export function aiSpendGuardSnapshot() {
  rollDay();
  return { day: hits.day, global: hits.global, users: hits.users.size };
}

export function peekAiDailyBudget(userId: string | null) {
  if (!aiSpendGuardsOn()) return { ok: true as const };
  rollDay();
  const globalCap = aiGlobalDailyBudget();
  const userCap = aiUserDailyBudget();
  if (globalCap != null && hits.global >= globalCap) {
    return { ok: false as const, scope: "global" as const, message: AI_BUDGET_MESSAGE, code: AI_BUDGET_CODE };
  }
  if (userId && userCap != null) {
    const used = hits.users.get(userId) ?? 0;
    if (used >= userCap) {
      return { ok: false as const, scope: "user" as const, message: AI_BUDGET_MESSAGE, code: AI_BUDGET_CODE };
    }
  }
  return { ok: true as const };
}

/** Count one live AI call. Returns the same refusal shape as peek when the cap is already hit. */
export function takeAiDailyBudget(userId: string | null) {
  const peeked = peekAiDailyBudget(userId);
  if (!peeked.ok) return peeked;
  if (!aiSpendGuardsOn()) return peeked;
  rollDay();
  hits.global += 1;
  if (userId) hits.users.set(userId, (hits.users.get(userId) ?? 0) + 1);
  return { ok: true as const };
}
