import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { newMemberNotificationsOn } from "../lib/features";
import { listRecentNewMembers, newMemberFanoutHealth } from "../lib/newMemberNotifications";
import { schemaMissing } from "../lib/schemaGap";

/**
 * Recent new members, with each person's connect and follow state.
 * Hidden unless FEATURE_NEW_MEMBER_NOTIFICATIONS is exactly "on".
 *   GET /api/community/new-members
 *   GET /api/health/new-member-notifications
 */
const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });
const me = (req: Request) => (req as AuthenticatedRequest).user;

router.get(
  "/health/new-member-notifications",
  asyncRoute(async (_req, res) => {
    const health = await newMemberFanoutHealth();
    res.status(health.ok ? 200 : 503).json(health);
  }),
);

router.get(
  "/community/new-members",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!newMemberNotificationsOn()) return hidden(res);
    const viewer = me(req);
    if (!isUuid(viewer.id)) return res.status(409).json({ error: "Development profiles can't use the community." });
    try {
      res.set("Cache-Control", "no-store");
      res.json(await listRecentNewMembers(viewer.id));
    } catch (error) {
      if (schemaMissing(error as { code?: string; message?: string })) {
        return res.status(503).json({ error: "New members are unavailable right now.", code: "schema_pending" });
      }
      console.error("[new-members] list failed:", error instanceof Error ? error.message : "unknown");
      res.status(503).json({ error: "New members are unavailable right now. Please try again." });
    }
  }),
);

export default router;
