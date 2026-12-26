import { Router } from "express";
import { featureFlags, searchUpcomingEntries1223On } from "../lib/features";
import { stayblzHorseCount } from "../lib/searchUpcomingEntries";
import { remember } from "../lib/freshCache";

const router = Router();
const FEATURES_CACHE = { ttlMs: 15_000, staleMs: 5 * 60_000, timeoutMs: 1_500 };

router.get("/", async (_req, res) => {
  res.set("Cache-Control", "private, max-age=15");
  const started = Date.now();
  const body = await remember("features:shell", FEATURES_CACHE, async () => {
    const flags = featureFlags();
    return searchUpcomingEntries1223On()
      ? { ...flags, stayblzHorseCount: await stayblzHorseCount() }
      : flags;
  });
  res.set("Server-Timing", `features;dur=${Date.now() - started}`);
  res.json(body);
});

export default router;
