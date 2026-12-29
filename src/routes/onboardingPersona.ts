/**
 * Onboarding personas, including Racing Fan.
 * Racing Fan needs no barn and no horse setup.
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { PERSONAS, loadPersona, savePersona } from "../lib/racingFanPersona";

const me = (req: Request) => (req as AuthenticatedRequest).user;
const router = Router();
router.use(requireAuth);

router.get("/personas", (_req, res) => {
  res.json({ personas: PERSONAS });
});

router.get("/persona", asyncRoute(async (req, res) => {
  try {
    res.json(await loadPersona(me(req).id));
  } catch {
    res.status(503).json({ error: "Persona could not be read.", code: "persona_unavailable" });
  }
}));

router.put(
  "/persona",
  authLimit("onboarding-persona", 20, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null),
  asyncRoute(async (req: Request, res: Response) => {
    const saved = await savePersona(me(req).id, String((req.body ?? {}).persona ?? ""));
    if (!saved.ok) {
      res.status(saved.status).json({ error: saved.error, code: saved.code });
      return;
    }
    res.json(saved.persona);
  }),
);

export default router;
