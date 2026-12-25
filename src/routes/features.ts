import { Router } from "express";
import { featureFlags, searchUpcomingEntries1223On } from "../lib/features";
import { stayblzHorseCount } from "../lib/searchUpcomingEntries";

const router = Router();
const FEATURES_TTL_MS = 15_000;
let flagsCache: { at: number; body: Record<string, unknown> } | null = null;

router.get("/", async (_req, res) => {
  res.set("Cache-Control", "private, max-age=15");
  if (flagsCache && Date.now() - flagsCache.at < FEATURES_TTL_MS && process.env.NODE_ENV !== "test") {
    res.json(flagsCache.body);
    return;
  }
  const flags = featureFlags();
  const body = searchUpcomingEntries1223On()
    ? { ...flags, stayblzHorseCount: await stayblzHorseCount() }
    : flags;
  if (process.env.NODE_ENV !== "test") flagsCache = { at: Date.now(), body };
  res.json(body);
});

export default router;
