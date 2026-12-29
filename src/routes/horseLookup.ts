import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { horseLookupOn } from "../lib/features";
import { HorseLookupError, lookupHorseForOwner, parseHorseLookupBody } from "../lib/horseLookup";

const router = Router();
const perUser = (req: Request) => (req as AuthenticatedRequest).user?.id ?? null;
const lookupLimit = authLimit("horse-lookup", 20, 60_000, perUser);

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

function sendLookupError(res: Response, error: HorseLookupError) {
  res.status(error.status).json({ error: error.message, code: error.code });
}

/**
 * POST /api/horses/lookup — private owner lookup.
 * Returns the grounded answer unmodified, with Search Suggestions HTML and the
 * original source URLs. No field parsing, redirect, interstitial, or click tracking.
 */
router.post(
  "/lookup",
  (req, res, next) => (horseLookupOn() ? next() : hidden(res)),
  requireAuth,
  lookupLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const parsed = parseHorseLookupBody(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error, code: "horse_lookup_invalid" });
    try {
      const result = await lookupHorseForOwner((req as AuthenticatedRequest).user.id, parsed.value);
      res.set("Cache-Control", "private, no-store");
      res.json(result);
    } catch (error) {
      if (error instanceof HorseLookupError) return sendLookupError(res, error);
      throw error;
    }
  }),
);

export default router;
