/**
 * Backfill generated catalog pages for owner, community, racing, and saved search horses.
 * A nightly run regenerates pages whose inputs changed and revalidates the rest.
 */
import { generatedCatalogPagesOn } from "../features";
import { listHorsesForCatalog } from "./inputs";
import { generateAndStore } from "./store";
import { readCatalogHealth } from "./health";

let backfillTimer: NodeJS.Timeout | null = null;
let nightlyTimer: NodeJS.Timeout | null = null;
let running = false;

export async function backfillGeneratedCatalogPages(limit = 50) {
  if (!generatedCatalogPagesOn()) return { skipped: "flag_off", generated: 0, ready: 0, incomplete: 0, conflict: 0 };
  const horses = await listHorsesForCatalog();
  let generated = 0;
  let ready = 0;
  let incomplete = 0;
  let conflict = 0;
  for (const horse of horses) {
    const stored = await generateAndStore(horse.kind, horse.id);
    if (!stored) continue;
    generated += 1;
    if (stored.status === "ready") ready += 1;
    else if (stored.status === "conflict") conflict += 1;
    else incomplete += 1;
    if (generated >= limit) break;
  }
  await readCatalogHealth();
  return { skipped: null, generated, ready, incomplete, conflict, scanned: horses.length };
}

export async function regenerateGeneratedCatalogPages(limit = 200) {
  if (!generatedCatalogPagesOn()) return { skipped: "flag_off", generated: 0 };
  const horses = await listHorsesForCatalog();
  let generated = 0;
  for (const horse of horses) {
    await generateAndStore(horse.kind, horse.id, { force: true });
    generated += 1;
    if (generated >= limit) break;
  }
  const health = await readCatalogHealth();
  return { skipped: null, generated, health };
}

export function startGeneratedCatalogJobs() {
  if (!generatedCatalogPagesOn() || process.env.NODE_ENV === "test" || process.env.GENERATED_CATALOG_JOBS === "off") return false;
  if (backfillTimer || nightlyTimer) return true;
  const kick = () => {
    if (running) return;
    running = true;
    void backfillGeneratedCatalogPages(25).finally(() => {
      running = false;
    });
  };
  backfillTimer = setInterval(kick, 30 * 60_000);
  if (typeof backfillTimer.unref === "function") backfillTimer.unref();
  setTimeout(kick, 90_000).unref?.();
  nightlyTimer = setInterval(() => {
    if (running) return;
    running = true;
    void regenerateGeneratedCatalogPages(400).finally(() => {
      running = false;
    });
  }, 24 * 60 * 60_000);
  if (typeof nightlyTimer.unref === "function") nightlyTimer.unref();
  return true;
}
