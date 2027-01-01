/**
 * Fills the public catalog caches when the API starts, then again before those answers go stale.
 * A visitor then gets the saved answer instead of waiting on the first database read.
 * Tests do not start this.
 */
import { searchInput } from "./stallionInput";
import { loadCatalog } from "./nominations";
import { auctionSalesPage, warmUpcomingHipPages } from "../routes/auction";
import { racingDaysBody } from "../routes/publicRacing";
import { stallionDirectory } from "../routes/stallionsPublic";
import { yieldLoop } from "./yieldLoop";
import { enqueueWarmJob } from "./bootQueue";

const EVERY_MS = 4 * 60_000;
let warmRunning = false;

async function warmOnce() {
  if (warmRunning) return;
  warmRunning = true;
  try {
    const today = new Date().toISOString().slice(0, 10);
    // One warm-up at a time so catalog JSON parsing cannot hold the event loop beside live reads.
    const jobs = [
      () => loadCatalog(false),
      () => stallionDirectory("", searchInput({})),
      () => stallionDirectory("", searchInput({ breed: "quarter_horse" })),
      () => stallionDirectory("", searchInput({ breed: "thoroughbred" })),
      () => auctionSalesPage(null, 0, 200).then(() => warmUpcomingHipPages()),
      () => racingDaysBody(today),
    ];
    for (const job of jobs) {
      await job().catch(() => undefined);
      await yieldLoop();
    }
  } finally {
    warmRunning = false;
  }
}

export function startCatalogWarm() {
  if (process.env.NODE_ENV === "test") return false;
  const run = () => {
    enqueueWarmJob("catalog-warm", () => warmOnce());
  };
  run();
  const timer = setInterval(run, EVERY_MS);
  if (typeof timer.unref === "function") timer.unref();
  return true;
}
