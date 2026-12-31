/** Pre-bill check. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on". */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { billCheck } from "../lib/barnBillCheck";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;

router.use((req, res, next) => {
  if (!barnAssistantOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[bill-check]", error);
  res.status(500).json({ error: "The bill check is unavailable right now.", code: "bill_check_unavailable" });
}

router.get("/", asyncRoute(async (req, res) => {
  try {
    const through = typeof req.query.through === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.through)
      ? req.query.through
      : new Date().toISOString().slice(0, 10);
    res.json(await billCheck(st(req).id, through));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
