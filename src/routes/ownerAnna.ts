/** Owner-side Anna. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on". */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { AuthenticatedRequest } from "../middleware/auth";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { ownerAnnaStatus, ownerAnnaTurn } from "../lib/ownerAnna";

const router = Router();
const me = (req: Request) => (req as AuthenticatedRequest).user;

router.use((req, res, next) => {
  if (!barnAssistantOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[owner-anna]", error);
  res.status(500).json({ error: "Anna is unavailable right now.", code: "assistant_unavailable" });
}

router.get("/", asyncRoute(async (req, res) => {
  try {
    res.json(await ownerAnnaStatus(me(req).id, me(req).email ?? ""));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/chat", asyncRoute(async (req, res) => {
  try {
    const message = typeof req.body?.message === "string" ? req.body.message : "";
    if (!message.trim()) throw new BillingError(400, "message_required", "Ask Anna about your bills, horses, or nomination payments.");
    res.json(await ownerAnnaTurn(me(req).id, me(req).email ?? "", message));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
