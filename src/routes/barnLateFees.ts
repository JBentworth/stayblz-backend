/** Late fees. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on". */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { applyLateFees, lateFeeExplanation, loadLateFeeRule, previewLateFees, saveLateFeeRule } from "../lib/barnLateFees";
import { isTransientDbFailure } from "../lib/dbBusy";
import { withDatabaseDeadline } from "../lib/dbGate";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  if (!barnAssistantOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[late-fees]", error);
  if (isTransientDbFailure(error)) {
    res.status(503).json({ error: "Late fees are busy. Try again in a moment.", code: "late_fees_unavailable" });
    return;
  }
  res.status(500).json({ error: "Late fees are unavailable right now.", code: "late_fees_unavailable" });
}

router.get("/", asyncRoute(async (req, res) => {
  try {
    const rule = await withDatabaseDeadline(2_500, () => loadLateFeeRule(st(req).id));
    res.json({ rule, explanation: lateFeeExplanation(rule) });
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/", asyncRoute(async (req, res) => {
  try {
    if (req.body?.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the late-fee rule before it is saved.");
    res.json(await saveLateFeeRule(st(req).id, me(req).id, {
      kind: String(req.body?.kind || ""),
      amountCents: req.body?.amountCents == null ? null : Number(req.body.amountCents),
      percentBps: req.body?.percentBps == null ? null : Number(req.body.percentBps),
      graceDays: Number(req.body?.graceDays) || 0,
      standingRule: req.body?.standingRule === true,
    }));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/preview", asyncRoute(async (req, res) => {
  try {
    res.json(await previewLateFees(st(req).id));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/apply", asyncRoute(async (req, res) => {
  try {
    const placement = req.body?.placement === "next_invoice" ? "next_invoice" : "separate";
    res.json(await applyLateFees(st(req).id, me(req).id, req.body?.confirm === true, placement));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
