/**
 * Backfill public facts for owner, community, and racing horses.
 * Skips unnamed Pending horses and horses under 2.
 * Automatic lookups are free. Errors retry with backoff and are not cached as misses.
 * Newer horses with no job are queued before older horses that already ran.
 */
import { supabase } from "./supabase";
import { horsePublicLookupV2On } from "./features";
import { enqueueHorseLookup, jobNeedsLookup, recentlyLookedUp, retryableLookupReason } from "./horseCareerStore";
import { schemaMissing, warnOnce } from "./schemaGap";
import { runAsBackground } from "./dbGate";
import { horseLookupBackfillDailyCap } from "./aiSpendGuard";
import { lookupHealthCounts, lookupProvidersPaymentRequired, lookupRateLimitedUntil } from "./horsePublicLookup";
import { aiSpendMeteringOn, withAiSpendContext } from "./aiSpendMeter";

let timer: NodeJS.Timeout | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let running = false;
let retrying = false;
const BACKFILL_PAYMENT_PAUSE_MS = 60 * 60 * 1000;
const BACKFILL_PAUSE_MAX_MS = 12 * 60 * 60 * 1000;
let backfillPausedUntil = 0;
let backfillPauseLogged = false;
let backfillPauseAttempt = 0;

export function isLookupPaymentRequired(reason: string | null | undefined) {
  return reason === "xai_http_402" || reason === "gemini_http_402";
}

export function backfillLookupsPaused() {
  if (backfillPausedUntil && Date.now() >= backfillPausedUntil) {
    backfillPausedUntil = 0;
    backfillPauseLogged = false;
  }
  return Date.now() < backfillPausedUntil;
}

export function pauseBackfillLookups(reason: string) {
  backfillPauseAttempt = Math.min(8, backfillPauseAttempt + 1);
  const pauseMs = Math.min(BACKFILL_PAUSE_MAX_MS, BACKFILL_PAYMENT_PAUSE_MS * 2 ** Math.max(0, backfillPauseAttempt - 1));
  backfillPausedUntil = Date.now() + pauseMs;
  if (!backfillPauseLogged) {
    console.warn(`[horse-public-lookup] backfill paused for ${Math.round(pauseMs / 60_000)} minutes after ${reason}`);
    backfillPauseLogged = true;
  }
}

export function backfillDailyCapReached() {
  return lookupHealthCounts().backfill >= horseLookupBackfillDailyCap();
}

export function resetBackfillPauseForTests() {
  if (process.env.NODE_ENV !== "test") return;
  backfillPausedUntil = 0;
  backfillPauseLogged = false;
  backfillPauseAttempt = 0;
}

export function backfillPauseMsForTests() {
  return Math.min(BACKFILL_PAUSE_MAX_MS, BACKFILL_PAYMENT_PAUSE_MS * 2 ** Math.max(0, backfillPauseAttempt - 1));
}

const OWNER_COLUMNS = "id,name,sire,dam,dam_sire,foaled_year,sex,color,breed,status,created_at";
const RACING_COLUMNS = "id,name,sire,dam,dam_sire,foaled_year,sex,color,breed,updated_at";

export function horseEligibleForBackfill(horse: { name?: string | null; foaled_year?: number | null }) {
  const name = String(horse.name ?? "").trim();
  if (!name || /^pending\b/i.test(name)) return false;
  const year = horse.foaled_year == null ? null : Number(horse.foaled_year);
  if (year && new Date().getUTCFullYear() - year < 2) return false;
  return true;
}

export function lookupErrorAlertNeeded(errorJobs: number) {
  return errorJobs > 0;
}

export function horsesNeedingLookup<T extends { id: string; name?: string | null; foaled_year?: number | null; created_at?: string | null }>(
  horses: T[],
  jobs: Map<string, { status?: string | null; reason?: string | null; next_retry_at?: string | null; started_at?: string | null; updated_at?: string | null; finished_at?: string | null }>,
) {
  return horses
    .filter((horse) => {
      const job = jobs.get(horse.id) ?? null;
      if (!horseEligibleForBackfill(horse) || recentlyLookedUp(job)) return false;
      if (job?.status === "error" && job.reason && !retryableLookupReason(job.reason) && job.reason !== "retry" && job.reason !== "backfill") return false;
      return jobNeedsLookup(job);
    })
    .sort((a, b) => Number(!!jobs.get(a.id)) - Number(!!jobs.get(b.id)) || String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
}

export function sendLookupErrorAlert(errorJobs: number, errorRuns = 0) {
  if (!lookupErrorAlertNeeded(errorJobs) && errorRuns <= 0) return false;
  console.error("[horse-public-lookup] alert", JSON.stringify({ errorJobs, errorRuns }));
  return true;
}

type JobRow = { owner_horse_id?: string | null; racing_horse_id?: string | null; status?: string | null; reason?: string | null; next_retry_at?: string | null; started_at?: string | null; updated_at?: string | null; finished_at?: string | null };

async function loadJobs() {
  const found = await supabase.from("horse_public_lookup_jobs").select("owner_horse_id,racing_horse_id,status,reason,next_retry_at,started_at,updated_at").limit(5000);
  if (found.error) {
    if (schemaMissing(found.error) || /racing_horse_id|column/i.test(found.error.message ?? "")) {
      const legacy = await supabase.from("horse_public_lookup_jobs").select("owner_horse_id,status,reason,next_retry_at,started_at,updated_at").limit(5000);
      if (legacy.error) {
        if (schemaMissing(legacy.error)) warnOnce("horse-public-backfill-jobs", "horse_public_lookup_jobs could not be read for backfill.");
        return { owner: new Map<string, JobRow>(), racing: new Map<string, JobRow>(), errorJobs: 0 };
      }
      const owner = new Map<string, JobRow>();
      let errorJobs = 0;
      for (const row of legacy.data ?? []) {
        if (row.owner_horse_id) owner.set(row.owner_horse_id, row);
        if (row.status === "error") errorJobs += 1;
      }
      return { owner, racing: new Map<string, JobRow>(), errorJobs };
    }
    return { owner: new Map<string, JobRow>(), racing: new Map<string, JobRow>(), errorJobs: 0 };
  }
  const owner = new Map<string, JobRow>();
  const racing = new Map<string, JobRow>();
  let errorJobs = 0;
  for (const row of found.data ?? []) {
    if (row.owner_horse_id) owner.set(row.owner_horse_id, row);
    if (row.racing_horse_id) racing.set(row.racing_horse_id, row);
    if (row.status === "error") errorJobs += 1;
  }
  return { owner, racing, errorJobs };
}

export async function backfillOwnerHorses(limit = 25) {
  if (aiSpendMeteringOn()) {
    return withAiSpendContext({ feature: "horse_lookup_backfill" }, () => backfillOwnerHorsesInner(limit));
  }
  return backfillOwnerHorsesInner(limit);
}

async function backfillOwnerHorsesInner(limit = 25) {
  if (!horsePublicLookupV2On()) return { skipped: "flag_off", queued: 0, racingQueued: 0 };
  if (backfillLookupsPaused()) return { skipped: "payment_required", queued: 0, racingQueued: 0 };
  if (lookupProvidersPaymentRequired()) return { skipped: "payment_required", queued: 0, racingQueued: 0 };
  if (lookupRateLimitedUntil() > Date.now() && lookupProvidersPaymentRequired()) return { skipped: "rate_limited", queued: 0, racingQueued: 0 };
  if (backfillDailyCapReached()) return { skipped: "backfill_cap", queued: 0, racingQueued: 0 };
  const { data, error } = await supabase
    .from("owner_horses")
    .select(OWNER_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) {
    if (schemaMissing(error)) warnOnce("horse-public-backfill", "owner_horses could not be read for backfill.");
    return { skipped: "unavailable", queued: 0, racingQueued: 0 };
  }
  const jobs = await loadJobs();
  const missing = horsesNeedingLookup(data ?? [], jobs.owner);
  let queued = 0;
  for (const horse of missing) {
    if (backfillLookupsPaused()) break;
    await enqueueHorseLookup(horse, jobs.owner.get(horse.id)?.status === "error" ? "retry" : "backfill", { wait: true });
    queued += 1;
    if (queued >= limit) break;
  }
  const racingQueued = queued >= limit ? 0 : await backfillRacingHorses(Math.max(0, Math.min(10, limit - queued)), jobs.racing);
  sendLookupErrorAlert((await loadJobs()).errorJobs);
  return { skipped: null, queued, racingQueued };
}

async function backfillRacingHorses(limit: number, existing: Map<string, JobRow>) {
  if (limit <= 0) return 0;
  const { data, error } = await supabase
    .from("racing_horses")
    .select(RACING_COLUMNS)
    .order("updated_at", { ascending: false })
    .limit(200);
  if (error) {
    if (schemaMissing(error)) warnOnce("horse-public-backfill-racing", "racing_horses could not be read for backfill.");
    return 0;
  }
  let queued = 0;
  for (const horse of data ?? []) {
    if (backfillLookupsPaused()) break;
    if (!horseEligibleForBackfill(horse)) continue;
    const job = existing.get(horse.id) ?? null;
    if (recentlyLookedUp(job) || !jobNeedsLookup(job)) continue;
    if (job?.status === "error" && job.reason && !retryableLookupReason(job.reason) && job.reason !== "retry" && job.reason !== "backfill") continue;
    await enqueueHorseLookup(horse, existing.get(horse.id)?.status === "error" ? "retry" : "backfill", { wait: true, kind: "racing" });
    queued += 1;
    if (queued >= limit) break;
  }
  return queued;
}

export async function retryErroredLookupJobs(limit = 10) {
  if (aiSpendMeteringOn()) {
    return withAiSpendContext({ feature: "horse_lookup_backfill" }, () => retryErroredLookupJobsInner(limit));
  }
  return retryErroredLookupJobsInner(limit);
}

async function retryErroredLookupJobsInner(limit = 10) {
  if (!horsePublicLookupV2On()) return { skipped: "flag_off", retried: 0, errorJobs: 0 };
  if (backfillLookupsPaused()) return { skipped: "payment_required", retried: 0, errorJobs: 0 };
  if (lookupProvidersPaymentRequired()) return { skipped: "payment_required", retried: 0, errorJobs: 0 };
  if (lookupRateLimitedUntil() > Date.now() && lookupProvidersPaymentRequired()) return { skipped: "rate_limited", retried: 0, errorJobs: 0 };
  if (backfillDailyCapReached()) return { skipped: "backfill_cap", retried: 0, errorJobs: 0 };
  const jobs = await loadJobs();
  const dueOwner = [...jobs.owner.entries()].filter(([, job]) => job.status === "error" && retryableLookupReason(job.reason) && jobNeedsLookup(job)).slice(0, limit);
  let retried = 0;
  for (const [horseId] of dueOwner) {
    if (backfillLookupsPaused()) break;
    const horse = await supabase.from("owner_horses").select(OWNER_COLUMNS).eq("id", horseId).maybeSingle();
    if (!horse.data || !horseEligibleForBackfill(horse.data)) continue;
    await enqueueHorseLookup(horse.data, "retry", { wait: true });
    retried += 1;
  }
  const remain = Math.max(0, limit - retried);
  const dueRacing = [...jobs.racing.entries()].filter(([, job]) => job.status === "error" && retryableLookupReason(job.reason) && jobNeedsLookup(job)).slice(0, remain);
  for (const [horseId] of dueRacing) {
    if (backfillLookupsPaused()) break;
    const horse = await supabase.from("racing_horses").select(RACING_COLUMNS).eq("id", horseId).maybeSingle();
    if (!horse.data || !horseEligibleForBackfill(horse.data)) continue;
    await enqueueHorseLookup(horse.data, "retry", { wait: true, kind: "racing" });
    retried += 1;
  }
  const errorJobs = (await loadJobs()).errorJobs;
  sendLookupErrorAlert(errorJobs);
  return { skipped: null, retried, errorJobs };
}

export function startHorsePublicBackfill() {
  if (!horsePublicLookupV2On() || process.env.NODE_ENV === "test" || process.env.HORSE_PUBLIC_BACKFILL === "off") return false;
  if (timer) return true;
  const kick = () => {
    if (running) return;
    running = true;
    void runAsBackground(() => backfillOwnerHorses()).finally(() => {
      running = false;
    });
  };
  const retry = () => {
    if (retrying) return;
    retrying = true;
    void runAsBackground(() => retryErroredLookupJobs()).finally(() => {
      retrying = false;
    });
  };
  timer = setInterval(kick, 30 * 60_000);
  retryTimer = setInterval(retry, 5 * 60_000);
  if (typeof timer.unref === "function") timer.unref();
  if (retryTimer && typeof retryTimer.unref === "function") retryTimer.unref();
  setTimeout(kick, 60_000).unref?.();
  setTimeout(retry, 90_000).unref?.();
  return true;
}
