/**
 * Backfill public facts for owner, community, and racing horses.
 * Skips unnamed Pending horses and horses under 2.
 * Automatic lookups are free. Errors retry with backoff and are not cached as misses.
 * Newer horses with no job are queued before older horses that already ran.
 */
import { supabase } from "./supabase";
import { horsePublicLookupV2On } from "./features";
import { enqueueHorseLookup, jobNeedsLookup, retryableLookupReason } from "./horseCareerStore";
import { schemaMissing, warnOnce } from "./schemaGap";

let timer: NodeJS.Timeout | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let running = false;
let retrying = false;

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
  jobs: Map<string, { status?: string | null; next_retry_at?: string | null; started_at?: string | null; updated_at?: string | null }>,
) {
  return horses
    .filter((horse) => horseEligibleForBackfill(horse) && jobNeedsLookup(jobs.get(horse.id) ?? null))
    .sort((a, b) => Number(!!jobs.get(a.id)) - Number(!!jobs.get(b.id)) || String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
}

export function sendLookupErrorAlert(errorJobs: number, errorRuns = 0) {
  if (!lookupErrorAlertNeeded(errorJobs) && errorRuns <= 0) return false;
  console.error("[horse-public-lookup] alert", JSON.stringify({ errorJobs, errorRuns }));
  return true;
}

type JobRow = { owner_horse_id?: string | null; racing_horse_id?: string | null; status?: string | null; reason?: string | null; next_retry_at?: string | null; started_at?: string | null; updated_at?: string | null };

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
  if (!horsePublicLookupV2On()) return { skipped: "flag_off", queued: 0, racingQueued: 0 };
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
    await enqueueHorseLookup(horse, jobs.owner.get(horse.id)?.status === "error" ? "retry" : "backfill", { wait: true });
    queued += 1;
    if (queued >= limit) break;
  }
  const racingQueued = queued >= limit ? 0 : await backfillRacingHorses(Math.max(0, Math.min(10, limit - queued)), jobs.racing);
  const startsQueued = await backfillMissingStarts(Math.max(0, Math.min(10, limit)), data ?? [], jobs.owner);
  sendLookupErrorAlert((await loadJobs()).errorJobs);
  return { skipped: null, queued: queued + startsQueued, racingQueued };
}

async function horsesWithSavedStarts(names: string[]) {
  const saved = new Set<string>();
  if (!names.length) return saved;
  const found = await supabase.from("horse_career_starts").select("horse_name").in("horse_name", names).limit(5000);
  if (found.error) {
    if (schemaMissing(found.error)) warnOnce("horse-career-starts", "horse_career_starts is not on this database yet.");
    return saved;
  }
  for (const row of found.data ?? []) saved.add(String(row.horse_name ?? "").trim().toLowerCase());
  return saved;
}

async function backfillMissingStarts(limit: number, horses: Array<{ id: string; name?: string | null; foaled_year?: number | null }>, jobs: Map<string, JobRow>) {
  if (limit <= 0) return 0;
  const finished = horses.filter((horse) => {
    const status = jobs.get(horse.id)?.status;
    return horseEligibleForBackfill(horse) && (status === "found" || status === "partial");
  });
  const saved = await horsesWithSavedStarts(finished.map((horse) => String(horse.name ?? "").trim()).filter(Boolean));
  let queued = 0;
  for (const horse of finished) {
    if (saved.has(String(horse.name ?? "").trim().toLowerCase())) continue;
    await enqueueHorseLookup(horse, "backfill", { wait: true, startsRefresh: true });
    queued += 1;
    if (queued >= limit) break;
  }
  return queued;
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
    if (!horseEligibleForBackfill(horse)) continue;
    if (!jobNeedsLookup(existing.get(horse.id) ?? null)) continue;
    await enqueueHorseLookup(horse, existing.get(horse.id)?.status === "error" ? "retry" : "backfill", { wait: true, kind: "racing" });
    queued += 1;
    if (queued >= limit) break;
  }
  return queued;
}

export async function retryErroredLookupJobs(limit = 10) {
  if (!horsePublicLookupV2On()) return { skipped: "flag_off", retried: 0, errorJobs: 0 };
  const jobs = await loadJobs();
  const dueOwner = [...jobs.owner.entries()].filter(([, job]) => job.status === "error" && jobNeedsLookup(job)).slice(0, limit);
  let retried = 0;
  for (const [horseId] of dueOwner) {
    const horse = await supabase.from("owner_horses").select(OWNER_COLUMNS).eq("id", horseId).maybeSingle();
    if (!horse.data || !horseEligibleForBackfill(horse.data)) continue;
    await enqueueHorseLookup(horse.data, "retry", { wait: true });
    retried += 1;
  }
  const remain = Math.max(0, limit - retried);
  const dueRacing = [...jobs.racing.entries()].filter(([, job]) => job.status === "error" && jobNeedsLookup(job)).slice(0, remain);
  for (const [horseId] of dueRacing) {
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
    void backfillOwnerHorses().finally(() => {
      running = false;
    });
  };
  const retry = () => {
    if (retrying) return;
    retrying = true;
    void retryErroredLookupJobs().finally(() => {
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
