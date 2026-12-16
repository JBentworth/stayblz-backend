import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { nominationPayOn } from "../lib/features";
import { NominationError } from "../lib/nominations";
import * as kit from "../lib/nominationKit";

const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });
const me = (req: Request) => (req as AuthenticatedRequest).user.id;

function fail(res: Response, err: unknown) {
  if (err instanceof NominationError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error("[nomination-pay] database error");
  return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
}

router.get("/races/:raceId/templates", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  if (!nominationPayOn()) return hidden(res);
  try {
    res.json(await kit.listTemplates(req.params.raceId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/templates", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  if (!nominationPayOn()) return hidden(res);
  try {
    res.status(201).json(await kit.saveTemplate(me(req), req.body ?? {}, null));
  } catch (err) {
    fail(res, err);
  }
}));

router.patch("/templates/:id", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  if (!nominationPayOn()) return hidden(res);
  try {
    res.json(await kit.saveTemplate(me(req), req.body ?? {}, req.params.id));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/templates/:id/fields", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  if (!nominationPayOn()) return hidden(res);
  try {
    res.json(await kit.templateFields(req.params.id));
  } catch (err) {
    fail(res, err);
  }
}));

export default router;
