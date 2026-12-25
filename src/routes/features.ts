import { Router } from "express";
import { featureFlags, searchUpcomingEntries1223On } from "../lib/features";
import { stayblzHorseCount } from "../lib/searchUpcomingEntries";

const router = Router();

router.get("/", async (_req, res) => {
  res.set("Cache-Control", "private, max-age=15");
  const flags = featureFlags();
  if (!searchUpcomingEntries1223On()) {
    res.json(flags);
    return;
  }
  res.json({ ...flags, stayblzHorseCount: await stayblzHorseCount() });
});

export default router;
