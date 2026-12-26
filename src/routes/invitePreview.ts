/**
 * GET /api/public/invite-preview?ref=<uuid>
 * Public, read-only preview of who sent a member invite. Always HTTP 200 for a bad or unknown ref.
 */
import { Router } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { invitePreview } from "../lib/invitePreview";

const router = Router();
const previewLimit = authLimit("invite-preview", 60, 10 * 60_000);

router.get(
  "/invite-preview",
  previewLimit,
  asyncRoute(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ref = typeof req.query.ref === "string" ? req.query.ref : undefined;
    try {
      res.json(await invitePreview(ref));
    } catch {
      res.json({ valid: false });
    }
  }),
);

export default router;
