import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { readOptionalStableId } from "../middleware/stable";
import { BillingError, sendBillingError } from "../lib/billing/errors";
import { horseAiFillOn } from "../lib/features";
import { fillHorseWithGemini, parseHorseAiFillBody } from "../lib/horseAiFill";

const router = Router();
const perUser = (req: Request) => (req as AuthenticatedRequest).user?.id ?? null;
const fillLimit = authLimit("horse-ai-fill", 20, 60_000, perUser);

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

/** POST /api/horses/ai-fill — signed-in Gemini fill for Add Horse. Never runs on a page view. */
router.post(
  "/ai-fill",
  (req, res, next) => (horseAiFillOn() ? next() : hidden(res)),
  requireAuth,
  fillLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const parsed = parseHorseAiFillBody(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error, code: "horse_ai_fill_invalid" });
    const viewer = (req as AuthenticatedRequest).user;
    try {
      const filled = await fillHorseWithGemini({
        request: parsed.value,
        actor: viewer,
        stableId: readOptionalStableId(req),
      });
      res.json(filled);
    } catch (error) {
      if (error instanceof BillingError) return sendBillingError(res, error);
      throw error;
    }
  }),
);

export default router;
