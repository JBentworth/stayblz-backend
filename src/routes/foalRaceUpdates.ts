import { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { foalRaceUpdatesOn } from "../lib/features";
import { listFoalRaces } from "../lib/foalRaceUpdates";

const router = Router();
router.use(requireAuth);

router.get(
  "/",
  asyncRoute(async (req, res) => {
    if (!foalRaceUpdatesOn()) return res.status(404).json({ error: "Foal race updates are off." });
    const userId = (req as AuthenticatedRequest).user.id;
    const listed = await listFoalRaces(userId);
    res.set("Cache-Control", "no-store");
    res.json(listed);
  }),
);

export default router;
