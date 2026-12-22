import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { resultsArchiveOn } from "../lib/features";
import { listResults, searchResults, trackResults } from "../lib/resultsArchive";
import { noteTrackView } from "../lib/alertTriggers";
import type { AuthenticatedRequest } from "../middleware/auth";

/**
 * Stayblz Data Results archive (signed in).
 * Past results stay available when FEATURE_ENTRIES_AHEAD is off.
 * FEATURE_RESULTS_ARCHIVE must be exactly "on".
 */
const router = Router();
router.use(requireAuth);

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

function one(req: Request, name: string) {
  const value = req.query[name];
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") return null;
  return value;
}

router.get(
  "/",
  asyncRoute(async (req, res) => {
    if (!resultsArchiveOn()) return hidden(res);
    const from = one(req, "from");
    const to = one(req, "to");
    const view = one(req, "view");
    if (from === null || to === null || view === null) return void res.status(400).json({ error: "That results lookup isn't valid." });
    const body = await listResults(from, to, view !== "compact");
    if (!body) return void res.status(400).json({ error: "That results lookup isn't valid." });
    res.set("Cache-Control", "private, max-age=30");
    res.json(body);
  }),
);

router.get(
  "/search",
  asyncRoute(async (req, res) => {
    if (!resultsArchiveOn()) return hidden(res);
    const q = one(req, "q");
    if (!q) return void res.status(400).json({ error: "That results lookup isn't valid." });
    const body = await searchResults(q);
    if (!body) return void res.status(400).json({ error: "That results lookup isn't valid." });
    res.json(body);
  }),
);

router.get(
  "/:date/:slug",
  asyncRoute(async (req, res) => {
    if (!resultsArchiveOn()) return hidden(res);
    const body = await trackResults(String(req.params.date), String(req.params.slug));
    if (!body) return void res.status(404).json({ error: "Not found." });
    const userId = (req as AuthenticatedRequest).user?.id;
    if (userId) void noteTrackView(userId, String(req.params.slug)).catch(() => undefined);
    res.json(body);
  }),
);

export default router;
