import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { InputError } from "../lib/communityInput";
import { previewHorseOnboard, saveHorseOnboard } from "../lib/horseOnboard";

const router = Router();
const perUser = (req: Request) => (req as AuthenticatedRequest).user?.id ?? null;
const previewLimit = authLimit("horse-onboard-preview", 30, 60_000, perUser);
const saveLimit = authLimit("horse-onboard-save", 20, 60_000, perUser);

function fail(res: Response, error: unknown) {
  if (error instanceof InputError) return res.status(400).json({ error: error.message, code: "horse_onboard_invalid" });
  console.error("[horse-onboard] request failed");
  return res.status(503).json({ error: "Horse onboarding is temporarily unavailable. Please try again." });
}

/** POST /api/horses/onboard/preview — parse owner-provided names, a spreadsheet, or papers photos. */
router.post(
  "/onboard/preview",
  requireAuth,
  previewLimit,
  asyncRoute(async (req: Request, res: Response) => {
    try {
      const preview = await previewHorseOnboard((req as AuthenticatedRequest).user.id, (req.body ?? {}) as Record<string, unknown>);
      res.json(preview);
    } catch (error) {
      fail(res, error);
    }
  }),
);

/** POST /api/horses/onboard/save — save the reviewed preview. A name alone is enough. */
router.post(
  "/onboard/save",
  requireAuth,
  saveLimit,
  asyncRoute(async (req: Request, res: Response) => {
    try {
      const saved = await saveHorseOnboard((req as AuthenticatedRequest).user.id, (req.body ?? {}) as Record<string, unknown>);
      res.status(saved.saved.length ? 201 : 200).json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;
