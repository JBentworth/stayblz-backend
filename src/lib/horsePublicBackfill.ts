/**
 * Backfill public facts for owner horses. Skips unnamed Pending horses and horses under 2.
 * Automatic lookups are free. Errors retry with backoff and are not cached as misses.
 */
import { supabase } from "./supabase";
import { horsePublicLookupV2On } from "./features";
import { enqueueHorseLookup } from "./horseCareerStore";
import { schemaMissing, warnOnce } from "./schemaGap";

let timer: NodeJS.Timeout | null = null;
let running = false;

export function horseEligibleForBackfill(horse: { name?: string | null; foaled_year?: number | null }) {
  const name = String(horse.name ?? "").trim();
  if (!name || /^pending\b/i.test(name)) return false;
  const year = horse.foaled_year == null ? null : Number(horse.foaled_year);
  if (year && new Date().getUTCFullYear() - year < 2) return false;
  return true;
}

export async function backfillOwnerHorses(limit = 25) {
  if (!horsePublicLookupV2On()) return { skipped: "flag_off", queued: 0 };
  const { data, error } = await supabase
    .from("owner_horses")
    .select("id,name,sire,dam,dam_sire,foaled_year,sex,color,breed,status")
    .order("created_at", { ascending: true })
    .limit(500);
  if (error) {
    if (schemaMissing(error)) warnOnce("horse-public-backfill", "owner_horses could not be read for backfill.");
    return { skipped: "unavailable", queued: 0 };
  }
  let queued = 0;
  for (const horse of data ?? []) {
    if (!horseEligibleForBackfill(horse)) continue;
    const summary = await supabase.from("horse_career_summaries").select("starts").eq("owner_horse_id", horse.id).maybeSingle();
    if (summary.data?.starts != null) continue;
    await enqueueHorseLookup(horse, "backfill");
    queued += 1;
    if (queued >= limit) break;
  }
  return { skipped: null, queued };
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
  timer = setInterval(kick, 30 * 60_000);
  if (typeof timer.unref === "function") timer.unref();
  setTimeout(kick, 60_000).unref?.();
  return true;
}
