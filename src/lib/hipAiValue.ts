import { supabase } from "./supabase";
import { promisedHipAiFreeLookups } from "./hipAiPaywall";

const SESSION_GAP_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type Signal = {
  freeUsed: number;
  firstSeenAt: number;
  lastSeenAt: number;
  lastSessionAt: number;
  sessionCount: number;
  days: Set<string>;
  hips: Set<string>;
  reachedLimitAt: number | null;
  shares: number;
  saves: number;
  hitFreeLimit: boolean;
  hookedAtFree: number | null;
  secondSessionAtFree: number | null;
  returnedLaterDay: boolean;
};

const memory = new Map<string, Signal>();

export function resetHipAiValueMemory() {
  memory.clear();
}

function dayKey(at = Date.now()) {
  return new Date(at).toISOString().slice(0, 10);
}

function row(userId: string, now = Date.now()): Signal {
  const existing = memory.get(userId);
  if (existing) return existing;
  const created: Signal = {
    freeUsed: 0,
    firstSeenAt: now,
    lastSeenAt: now,
    lastSessionAt: now,
    sessionCount: 1,
    days: new Set([dayKey(now)]),
    hips: new Set(),
    reachedLimitAt: null,
    shares: 0,
    saves: 0,
    hitFreeLimit: false,
    hookedAtFree: null,
    secondSessionAtFree: null,
    returnedLaterDay: false,
  };
  memory.set(userId, created);
  return created;
}

function noteSession(signal: Signal, now: number) {
  const today = dayKey(now);
  const firstDay = dayKey(signal.firstSeenAt);
  if (now - signal.lastSessionAt >= SESSION_GAP_MS) {
    signal.sessionCount += 1;
    if (signal.sessionCount === 2 && signal.secondSessionAtFree == null) signal.secondSessionAtFree = signal.freeUsed;
  }
  if (today !== firstDay && now - signal.firstSeenAt <= 14 * DAY_MS && !signal.returnedLaterDay) {
    signal.returnedLaterDay = true;
    if (signal.hookedAtFree == null) signal.hookedAtFree = signal.freeUsed;
  }
  signal.days.add(today);
  signal.lastSeenAt = now;
  signal.lastSessionAt = now;
}

async function persist(userId: string, signal: Signal) {
  await supabase.from("hip_ai_value_signals").upsert(
    {
      user_id: userId,
      free_used: signal.freeUsed,
      first_seen_at: new Date(signal.firstSeenAt).toISOString(),
      last_seen_at: new Date(signal.lastSeenAt).toISOString(),
      last_session_at: new Date(signal.lastSessionAt).toISOString(),
      session_count: signal.sessionCount,
      reached_limit_at: signal.reachedLimitAt ? new Date(signal.reachedLimitAt).toISOString() : null,
      shares: signal.shares,
      saves: signal.saves,
      hit_free_limit: signal.hitFreeLimit,
      hooked_at_free: signal.hookedAtFree,
      second_session_at_free: signal.secondSessionAtFree,
      returned_later_day: signal.returnedLaterDay,
    },
    { onConflict: "user_id" },
  );
}

/** Records a successful analysis. A cached re-view of the same hip does not count again. Runs even while the paywall UI is off. */
export async function recordHipAiAnalysis(userId: string, hipId: string, cached: boolean, now = Date.now()) {
  try {
    await recordHipAiAnalysisNow(userId, hipId, cached, now);
  } catch {
    /* Value tracking must not block a finished hip analysis. */
  }
}

async function recordHipAiAnalysisNow(userId: string, hipId: string, cached: boolean, now = Date.now()) {
  if (!userId || !hipId) return;
  const signal = row(userId, now);
  noteSession(signal, now);
  if (!cached && !signal.hips.has(hipId)) {
    signal.hips.add(hipId);
    signal.freeUsed += 1;
    const limit = await promisedHipAiFreeLookups(userId);
    if (signal.freeUsed >= limit && !signal.hitFreeLimit) {
      signal.hitFreeLimit = true;
      signal.reachedLimitAt = now;
    }
  }
  await persist(userId, signal);
  await supabase.from("hip_ai_value_days").upsert({ user_id: userId, day: dayKey(now) }, { onConflict: "user_id,day" });
  if (!cached) await supabase.from("hip_ai_value_hips").upsert({ user_id: userId, hip_id: hipId }, { onConflict: "user_id,hip_id" });
}

export async function recordHipAiShareOrSave(userId: string, kind: "share" | "save") {
  const signal = row(userId);
  noteSession(signal, Date.now());
  if (kind === "share") signal.shares += 1;
  else signal.saves += 1;
  await persist(userId, signal);
}

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function bucketOf(used: number) {
  if (used <= 1) return "1";
  if (used <= 3) return "2-3";
  if (used <= 6) return "4-6";
  if (used <= 10) return "7-10";
  return "11-15";
}

function withinFirst14(signal: Signal, day: string) {
  const start = dayKey(signal.firstSeenAt);
  const end = dayKey(signal.firstSeenAt + 13 * DAY_MS);
  return day >= start && day <= end;
}

export function hipAiValueReport() {
  const users = [...memory.values()];
  const count = users.length;
  const avg = (pick: (signal: Signal) => number) => (count ? users.reduce((sum, signal) => sum + pick(signal), 0) / count : 0);
  const hours = users
    .filter((signal) => signal.reachedLimitAt)
    .map((signal) => (signal.reachedLimitAt! - signal.firstSeenAt) / 3_600_000);
  const buckets = ["1", "2-3", "4-6", "7-10", "11-15"].map((bucket) => {
    const rows = users.filter((signal) => signal.freeUsed > 0 && bucketOf(signal.freeUsed) === bucket);
    const returned = rows.filter((signal) => signal.returnedLaterDay).length;
    return { bucket, users: rows.length, returnRate: rows.length ? Number((returned / rows.length).toFixed(4)) : 0 };
  });
  return {
    users: count,
    averageFreeAnalyses: Number(avg((signal) => signal.freeUsed).toFixed(2)),
    averageActiveDaysFirst14: Number(avg((signal) => [...signal.days].filter((day) => withinFirst14(signal, day)).length).toFixed(2)),
    averageReturnVisitsFirst14: Number(
      avg((signal) => Math.max(0, [...signal.days].filter((day) => withinFirst14(signal, day)).length - 1)).toFixed(2),
    ),
    medianHoursToFifteenth: median(hours) == null ? null : Number(median(hours)!.toFixed(2)),
    shares: users.reduce((sum, signal) => sum + signal.shares, 0),
    saves: users.reduce((sum, signal) => sum + signal.saves, 0),
    hitFreeLimitShare: count ? Number((users.filter((signal) => signal.hitFreeLimit).length / count).toFixed(4)) : 0,
    medianHookedAtFree: median(users.map((signal) => signal.hookedAtFree).filter((value): value is number => value != null)),
    medianSecondSessionAtFree: median(users.map((signal) => signal.secondSessionAtFree).filter((value): value is number => value != null)),
    returnRateByAnalyses: buckets,
  };
}

/** Test helper: move a user's clock without waiting a day. */
export function shiftHipAiValueClock(userId: string, ms: number) {
  const signal = memory.get(userId);
  if (!signal) return;
  signal.firstSeenAt -= ms;
  signal.lastSeenAt -= ms;
  signal.lastSessionAt -= ms;
}
