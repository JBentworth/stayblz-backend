/** Vet and farrier owner approvals. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on". */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { isUuid } from "../middleware/stable";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { approveCareBill, listCareApprovals, loadCareThreshold, saveCareThreshold } from "../lib/barnCareApproval";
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
  console.error("[care-approval]", error);
  if (isTransientDbFailure(error)) {
    res.status(503).json({ error: "Care approvals are busy. Try again in a moment.", code: "care_approval_unavailable" });
    return;
  }
  res.status(500).json({ error: "Care approvals are unavailable right now.", code: "care_approval_unavailable" });
}

router.get("/", asyncRoute(async (req, res) => {
  try {
    const [thresholdCents, approvals] = await withDatabaseDeadline(2_500, () =>
      Promise.all([loadCareThreshold(st(req).id), listCareApprovals(st(req).id)]),
    );
    res.json({ thresholdCents, approvals });
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/threshold", asyncRoute(async (req, res) => {
  try {
    res.json(await saveCareThreshold(st(req).id, me(req).id, Number(req.body?.thresholdCents), req.body?.confirm === true));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/:approvalId/approve", asyncRoute(async (req, res) => {
  try {
    const approvalId = String(req.params.approvalId || "");
    if (!isUuid(approvalId)) throw new BillingError(404, "not_found", "That approval wasn't found.");
    res.json(await approveCareBill(st(req).id, me(req).id, approvalId, req.body?.confirm === true));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
