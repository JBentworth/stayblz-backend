/**
 * GET /api/public/horse-owner-invites/:token
 * Public preview for /join?horseInvite=<token>. No email or phone is returned.
 */
import { Router } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { previewHorseOwnerInvite } from "../lib/horseOwnerInvites";

const router = Router();
const previewLimit = authLimit("horse-owner-invite-preview", 60, 10 * 60_000);

router.get(
  "/:token",
  previewLimit,
  asyncRoute(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json(await previewHorseOwnerInvite(req.params.token));
    } catch {
      res.json({ valid: false });
    }
  }),
);

export default router;
