/** Horse and owner P&L. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on". */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { horsePnl } from "../lib/barnHorsePnl";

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
  console.error("[horse-pnl]", error);
  res.status(500).json({ error: "Horse and owner profit is unavailable right now.", code: "horse_pnl_unavailable" });
}

function dayOr(value: unknown, fallback: string) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fallback;
}

router.get("/", asyncRoute(async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const from = dayOr(req.query.from, `${today.slice(0, 4)}-01-01`);
    const to = dayOr(req.query.to, today);
    if (from > to) throw new BillingError(400, "invalid_input", "The start date must be on or before the end date.");
    res.json(await horsePnl(st(req).id, from, to));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
