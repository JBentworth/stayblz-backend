import express, { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { nominationMailOn } from "../lib/features";
import { NominationError } from "../lib/nominations";
import { applyChequeUpdate, listMailings, mailQuote, mailStatus, startMail } from "../lib/nominationMail";
import { verifyPostgridSignature } from "../lib/nominationMailMath";
import { postgridConfig } from "../lib/postgridCheque";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { requirePaidFeatureConsent } from "../lib/paidFeatures";

const router = Router();
const admin = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });
const me = (req: Request) => (req as AuthenticatedRequest).user.id;

function fail(res: Response, err: unknown) {
  if (err instanceof NominationError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error("[nomination-mail] request failed");
  return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
}

router.get("/mail/quote", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationMailOn()) return hidden(res);
  try {
    const horseId = typeof req.query.horseId === "string" ? req.query.horseId : "";
    const raceId = typeof req.query.raceId === "string" ? req.query.raceId : "";
    res.json(await mailQuote(me(req), horseId, raceId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/mail", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationMailOn()) return hidden(res);
  try {
    const horseId = typeof req.body?.horseId === "string" ? req.body.horseId : "";
    const raceId = typeof req.body?.raceId === "string" ? req.body.raceId : "";
    await requirePaidFeatureConsent((req as AuthenticatedRequest).user, "postgrid_mail", null);
    const started = await startMail(me(req), horseId, raceId, req.body?.acknowledgedFinalAt);
    res.status(201).json({
      mailingId: started.mailingId,
      ...(started.checkoutUrl ? { checkoutUrl: started.checkoutUrl } : {}),
      ...(started.clientSecret ? { clientSecret: started.clientSecret } : {}),
    });
  } catch (err) {
    if (err instanceof BillingError) return res.status(err.status).json(billingErrorJson(err));
    fail(res, err);
  }
}));

router.get("/mail/:mailingId", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationMailOn()) return hidden(res);
  if (req.params.mailingId === "quote" || req.params.mailingId === "postgrid") return hidden(res);
  try {
    res.json(await mailStatus(me(req), req.params.mailingId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post(
  "/mail/postgrid",
  express.raw({ type: () => true, limit: "256kb" }),
  asyncRoute(async (req, res) => {
    if (!nominationMailOn()) return hidden(res);
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const header = req.header("PostGrid-Signature");
    if (!verifyPostgridSignature(raw, header, postgridConfig().webhookSecret)) {
      return res.status(400).json({ error: "Invalid webhook." });
    }
    let body: { data?: { id?: string; status?: string; imbStatus?: string; trackingNumber?: string } };
    try {
      body = JSON.parse(raw.toString("utf8")) as typeof body;
    } catch {
      return res.status(400).json({ error: "Invalid webhook." });
    }
    const data = body.data;
    const id = data?.id;
    if (!id) return res.status(400).json({ error: "Invalid webhook." });
    try {
      await applyChequeUpdate({ id, status: data?.status, imbStatus: data?.imbStatus, trackingNumber: data?.trackingNumber });
    } catch {
      return res.status(500).json({ error: "Try again." });
    }
    return res.json({ received: true });
  }),
);

admin.get("/mailings", requireAuth, requireRole("admin"), asyncRoute(async (_req, res) => {
  if (!nominationMailOn()) return hidden(res);
  try {
    res.json({ mailings: await listMailings() });
  } catch (err) {
    fail(res, err);
  }
}));

export { admin as nominationMailAdminRoutes };
export default router;
