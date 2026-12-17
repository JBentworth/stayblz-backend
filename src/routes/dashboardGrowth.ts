/**
 * Dashboard retention and acquisition.
 *   GET  /api/dashboard/growth
 *   POST /api/dashboard/visit
 *   POST /api/dashboard/checklist/dismiss
 * A missing migration answers 200 with empty defaults, not 500.
 */
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { dismissChecklist, emptyGrowth, growthFor, recordVisit } from "../lib/dashboardGrowth";

const router = Router();
router.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: false,
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler: (_req, res) => {
      res.status(429).json({ error: "Too many attempts. Please try again later.", code: "auth_rate_limited" });
    },
  }),
);
router.use(requireAuth);

router.get(
  "/growth",
  asyncRoute(async (req, res) => {
    const id = (req as AuthenticatedRequest).user.id;
    try {
      res.set("Cache-Control", "no-store");
      res.json(await growthFor(id));
    } catch {
      console.warn("[dashboard] growth read failed");
      res.json(emptyGrowth(id));
    }
  }),
);

router.post(
  "/visit",
  asyncRoute(async (req, res) => {
    const id = (req as AuthenticatedRequest).user.id;
    try {
      const saved = await recordVisit(id);
      res.json({ ok: true, saved });
    } catch {
      res.json({ ok: true, saved: false });
    }
  }),
);

router.post(
  "/checklist/dismiss",
  asyncRoute(async (req, res) => {
    const id = (req as AuthenticatedRequest).user.id;
    try {
      const saved = await dismissChecklist(id);
      res.json({ ok: true, saved });
    } catch {
      res.json({ ok: true, saved: false });
    }
  }),
);

export default router;
