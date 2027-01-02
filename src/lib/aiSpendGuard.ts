/**
 * Process-local daily AI spend guards. Caps are code constants, not env flags.
 * A cache hit or a stored-facts answer does not consume budget.
 * Tests skip the guard unless AI_SPEND_GUARD_IN_TESTS=1 so existing suites stay unchanged.
 */

export const AI_USER_DAILY_BUDGET = 40;
export const AI_GLOBAL_DAILY_BUDGET = 400;
export const AI_BUDGET_CODE = "ai_daily_budget";
export const AI_BUDGET_MESSAGE =
  "Stayblz AI has reached today's usage limit. Please try again tomorrow.";

export const HORSE_LOOKUP_BACKFILL_DAILY_CAP = 40;
export const HORSE_LOOKUP_GLOBAL_DAILY_CAP = 80;
export const HORSE_LOOKUP_USER_DAILY_CAP = 15;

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

export function aiSpendGuardsOn() {
  if (process.env.NODE_ENV === "test" && process.env.AI_SPEND_GUARD_IN_TESTS !== "1") return false;
  return true;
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
  if (hits.global >= AI_GLOBAL_DAILY_BUDGET) {
    return { ok: false as const, scope: "global" as const, message: AI_BUDGET_MESSAGE, code: AI_BUDGET_CODE };
  }
  if (userId) {
    const used = hits.users.get(userId) ?? 0;
    if (used >= AI_USER_DAILY_BUDGET) {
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
