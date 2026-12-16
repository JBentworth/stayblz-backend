import express, { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { nominationChecksOn, nominationMailOn, nominationPayOn } from "../lib/features";
import { NominationError } from "../lib/nominations";
import * as kit from "../lib/nominationKit";
import { mailNomination, quoteMail } from "../lib/nominationMail";

const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });
const kitBody = express.json({ limit: "2mb" });

const me = (req: Request) => (req as AuthenticatedRequest).user.id;

function fail(res: Response, err: unknown) {
  if (err instanceof NominationError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error("[nomination-pay] database error");
  return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
}

router.get("/races/:raceId/kit", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationPayOn()) return hidden(res);
  try {
    const horseId = typeof req.query.horseId === "string" ? req.query.horseId : "";
    const documentId = typeof req.query.documentId === "string" ? req.query.documentId : "";
    const deadlineId = typeof req.query.deadlineId === "string" ? req.query.deadlineId : null;
    res.json(await kit.previewKit(me(req), req.params.raceId, horseId, documentId, deadlineId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/races/:raceId/kit", requireAuth, kitBody, asyncRoute(async (req, res) => {
  if (!nominationPayOn()) return hidden(res);
  try {
    res.status(201).json(await kit.createKit(me(req), req.params.raceId, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/mail/quote", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationMailOn()) return hidden(res);
  try {
    res.json(await quoteMail(me(req), req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/mail", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationMailOn()) return hidden(res);
  try {
    res.status(201).json(await mailNomination(me(req), req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/filled-forms/:id/payments", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationChecksOn()) return hidden(res);
  try {
    res.status(201).json(await kit.createPaymentHook(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/payments/:id", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationChecksOn()) return hidden(res);
  try {
    res.json(await kit.paymentStatus(me(req), req.params.id));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/payments/webhook", requireAuth, asyncRoute(async (_req, res) => {
  if (!nominationChecksOn()) return hidden(res);
  return res.status(404).json({ error: "No nomination payment provider is connected.", code: "no_provider" });
}));

export default router;
