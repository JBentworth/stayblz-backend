import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { NominationError } from "../lib/nominations";
import { createManualPayment, deleteManualPayment, horseTimeline, listManualPayments, upcomingPayments, updateManualPayment } from "../lib/nominationManualPayments";

const router = Router();
const me = (req: Request) => (req as AuthenticatedRequest).user.id;

function fail(res: Response, err: unknown) {
  if (err instanceof NominationError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error("[nomination-manual-payments] request failed");
  return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
}

router.get("/upcoming-payments", requireAuth, asyncRoute(async (req, res) => {
  try {
    res.json(await upcomingPayments(me(req)));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId/payment-timeline", requireAuth, asyncRoute(async (req, res) => {
  try {
    res.json(await horseTimeline(me(req), req.params.horseId));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId/manual-payments", requireAuth, asyncRoute(async (req, res) => {
  try {
    res.json(await listManualPayments(me(req), req.params.horseId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/horses/:horseId/manual-payments", requireAuth, asyncRoute(async (req, res) => {
  try {
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    res.status(201).json(await createManualPayment(me(req), req.params.horseId, body));
  } catch (err) {
    fail(res, err);
  }
}));

router.patch("/manual-payments/:paymentId", requireAuth, asyncRoute(async (req, res) => {
  try {
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    res.json(await updateManualPayment(me(req), req.params.paymentId, body));
  } catch (err) {
    fail(res, err);
  }
}));

router.delete("/manual-payments/:paymentId", requireAuth, asyncRoute(async (req, res) => {
  try {
    res.json(await deleteManualPayment(me(req), req.params.paymentId));
  } catch (err) {
    fail(res, err);
  }
}));

export default router;
