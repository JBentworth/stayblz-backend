/**
 * Autopilot tick. Starts only when FEATURE_AI_COLLECTIONS is exactly "on".
 * Each tick re-checks the flag. A missing table is logged once and does not crash the API.
 */
import { supabase } from "./supabase";
import { aiCollectionsOn } from "./features";
import { runAutopilot } from "./collectionsStore";

let timer: ReturnType<typeof setInterval> | null = null;
let warned = false;

export function startCollectionsAutopilot() {
  if (!aiCollectionsOn() || timer) return false;
  const tick = async () => {
    if (!aiCollectionsOn()) return;
    try {
      const { data, error } = await supabase.from("billing_collection_settings").select("stable_id").eq("autopilot", true);
      if (error) throw error;
      for (const row of data ?? []) {
        const stableId = (row as { stable_id?: string }).stable_id;
        if (stableId) await runAutopilot(stableId);
      }
    } catch {
      if (!warned) {
        warned = true;
        console.error("[collections] autopilot skipped");
      }
    }
  };
  timer = setInterval(() => void tick(), 60 * 60_000);
  timer.unref?.();
  return true;
}
