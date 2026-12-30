/**
 * Counts of ready, incomplete, and conflict catalog pages.
 * A drop in the ready count is stored and logged as an alert.
 */
import { supabase } from "../supabase";
import { schemaMissing, warnOnce } from "../schemaGap";
import { generatedCatalogPagesOn } from "../features";
import { catalogStatusCounts } from "./store";

export type CatalogHealth = {
  ok: boolean;
  enabled: boolean;
  ready: number;
  incomplete: number;
  conflict: number;
  previousReady: number;
  readyDrop: number;
  alert: string;
  checkedAt: string;
};

export async function readCatalogHealth(): Promise<CatalogHealth> {
  const enabled = generatedCatalogPagesOn();
  const checkedAt = new Date().toISOString();
  if (!enabled) {
    return { ok: true, enabled, ready: 0, incomplete: 0, conflict: 0, previousReady: 0, readyDrop: 0, alert: "", checkedAt };
  }
  const counts = await catalogStatusCounts();
  const stored = await supabase.from("generated_catalog_health").select("*").eq("id", 1).maybeSingle();
  if (stored.error && schemaMissing(stored.error)) {
    warnOnce("generated_catalog_health", "generated_catalog_health is not on this database yet.");
    return { ok: true, enabled, ...counts, previousReady: 0, readyDrop: 0, alert: "", checkedAt };
  }
  const previousReady = Number(stored.data?.ready_count ?? 0);
  const readyDrop = Math.max(0, previousReady - counts.ready);
  const alert = readyDrop > 0 ? `Ready catalog pages dropped from ${previousReady} to ${counts.ready}.` : "";
  if (alert) console.warn(`[generated-catalog] ${alert}`);
  await supabase.from("generated_catalog_health").upsert({
    id: 1,
    ready_count: counts.ready,
    incomplete_count: counts.incomplete,
    conflict_count: counts.conflict,
    previous_ready_count: previousReady,
    ready_drop: readyDrop,
    alert,
    checked_at: checkedAt,
  }, { onConflict: "id" });
  return { ok: readyDrop === 0, enabled, ...counts, previousReady, readyDrop, alert, checkedAt };
}
