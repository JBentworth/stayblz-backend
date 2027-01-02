/**
 * Admin Claim Game usage. GET only. Admins and superadmins.
 * Mounted at /api/admin/claim-game.
 */
import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { claimGameUsage } from "../lib/claimGameUsage";

const router = Router();
router.use(requireAuth, requireRole("admin"));

router.get(
  "/usage",
  asyncRoute(async (_req, res) => {
    try {
      const started = Date.now();
      res.set("Cache-Control", "no-store");
      const body = await claimGameUsage();
      res.set("Server-Timing", `admin-claim-game-usage;dur=${Date.now() - started}`);
      res.json(body);
    } catch {
      res.status(503).json({ error: "Claim Game usage counts are unavailable." });
    }
  }),
);

export default router;
