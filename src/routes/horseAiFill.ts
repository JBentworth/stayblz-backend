import { timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { readOptionalStableId } from "../middleware/stable";
import { BillingError, sendBillingError } from "../lib/billing/errors";
import { horseAiFillOn } from "../lib/features";
import { fillHorseWithGemini, horseAiFillHealthSnapshot, parseHorseAiFillBody, probeHorseAiFillProviders } from "../lib/horseAiFill";

const router = Router();
const perUser = (req: Request) => (req as AuthenticatedRequest).user?.id ?? null;
const fillLimit = authLimit("horse-ai-fill", 20, 60_000, perUser);
const healthLimit = authLimit("horse-ai-fill-health", 20, 60_000);

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

function healthTokenOk(req: Request) {
  const expected = (process.env.HORSE_AI_FILL_HEALTH_TOKEN ?? "").trim();
  if (expected.length < 16) return false;
  const header = String(req.headers.authorization ?? "");
  const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  const alt = String(req.headers["x-stayblz-ai-fill-health"] ?? "").trim();
  const provided = bearer || alt;
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

/** GET /api/horses/ai-fill/health — admin or service-token provider status. Secrets are never returned. */
router.get(
  "/ai-fill/health",
  healthLimit,
  (req, res, next) => (healthTokenOk(req) ? next() : requireAuth(req, res, next)),
  (req, res, next) => (healthTokenOk(req) ? next() : requireRole("admin")(req, res, next)),
  (req, res, next) => (horseAiFillOn() ? next() : hidden(res)),
  asyncRoute(async (req: Request, res: Response) => {
    const probe = String(req.query.probe ?? "") === "1";
    const health = probe ? await probeHorseAiFillProviders() : horseAiFillHealthSnapshot();
    res.json({ ok: true, probe, ...health });
  }),
);

/** POST /api/horses/ai-fill — signed-in Gemini fill for Add Horse. Never runs on a page view. */
router.post(
  "/ai-fill",
  requireAuth,
  (req, res, next) => (horseAiFillOn() ? next() : hidden(res)),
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
