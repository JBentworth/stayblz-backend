/** Per-horse owner statements. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on". */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { isUuid } from "../middleware/stable";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { horseStatement } from "../lib/barnStatements";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;

router.use((req, res, next) => {
  if (!barnAssistantOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

router.get("/:horseId", asyncRoute(async (req, res) => {
  try {
    const horseId = String(req.params.horseId || "");
    if (!isUuid(horseId)) throw new BillingError(404, "not_found", "That horse is not in this barn.");
    const clientId = typeof req.query.clientId === "string" && isUuid(req.query.clientId) ? req.query.clientId : null;
    res.json(await horseStatement(st(req).id, horseId, clientId));
  } catch (error) {
    if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
    console.error("[statements]", error);
    res.status(500).json({ error: "The statement is unavailable right now.", code: "statement_unavailable" });
  }
}));

export default router;
