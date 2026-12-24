/**
 * Public barn-client invite preview, and the signed-in accept that links the new member.
 * Mounted at /api/public/client-invites. The preview shows a barn name and a first name only.
 */
import { Router, type Request } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { claimClientInvite, previewClientInvite } from "../lib/clientInvites";

const router = Router();
const lookupLimit = authLimit("client-invite-lookup", 60, 10 * 60_000);
const acceptLimit = authLimit("client-invite-accept", 30, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const me = (req: Request) => (req as AuthenticatedRequest).user;
const blank = { barnName: null, clientFirstName: null, clientName: null, valid: false, alreadyAccepted: false, expired: false, status: "invalid" };

router.get(
  "/:token",
  lookupLimit,
  asyncRoute(async (req, res) => {
    try {
      res.json(await previewClientInvite(req.params.token));
    } catch {
      console.error("[client-invite] preview failed");
      res.status(503).json({ ...blank, error: "That invite couldn't be checked. Try again." });
    }
  }),
);

router.post(
  "/:token/accept",
  requireAuth,
  acceptLimit,
  asyncRoute(async (req, res) => {
    try {
      const result = await claimClientInvite(me(req).id, req.params.token);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error, code: result.code });
        return;
      }
      res.json({ ok: true, alreadyAccepted: result.alreadyAccepted });
    } catch {
      console.error("[client-invite] accept failed");
      res.status(503).json({ error: "That invite couldn't be accepted. Try again.", code: "invites_unavailable" });
    }
  }),
);

export default router;
