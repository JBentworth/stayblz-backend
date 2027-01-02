import express, { Router, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { BillingError } from "../lib/billing/errors";
import { AppleIapError } from "../lib/appleIap";
import { aiPaidRunsOn } from "../lib/aiPaidRunsConfig";
import { AiCreditsUnavailable, loadAiCreditsView } from "../lib/aiCreditLedger";
import { handleAiCreditsStripeEvent, purchaseAiCreditPack } from "../lib/aiCreditsStripe";
import { setAutoRefill } from "../lib/aiCreditsAutoRefill";
import { handleAppleAiCreditNotification, verifyAppleAiCreditPurchase } from "../lib/aiCreditsApple";

const router = Router();

function hidden(res: Response) {
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
}

function fail(error: unknown, res: Response) {
  if (error instanceof AiCreditsUnavailable) return !!res.status(503).json({ error: error.message, code: error.code });
  if (error instanceof AppleIapError) return !!res.status(error.status).json({ error: error.message, code: error.code });
  if (error instanceof BillingError) return !!res.status(error.status).json({ error: error.message, code: error.code, ...error.extra });
  const status = error && typeof error === "object" && "status" in error ? Number((error as { status?: number }).status) : 0;
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: string }).code ?? "") : "";
  if (status && code) {
    res.status(status).json({ error: error instanceof Error ? error.message : "Stayblz AI credits aren't ready yet.", code });
    return true;
  }
  return false;
}

router.post(
  "/webhook",
  express.raw({ type: () => true, limit: "256kb" }),
  asyncRoute(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === "string" ? req.body : "");
    const signature = String(req.headers["stripe-signature"] ?? "");
    const handled = await handleAiCreditsStripeEvent(raw, signature);
    if (!handled.ok) {
      res.status(handled.status).json({ error: handled.status === 404 ? "Route not found." : "Invalid webhook." });
      return;
    }
    res.json({ received: true });
  }),
);

router.post(
  "/apple/notifications",
  asyncRoute(async (req, res) => {
    if (!aiPaidRunsOn()) return hidden(res);
    try {
      const signedPayload = typeof req.body?.signedPayload === "string" ? req.body.signedPayload : "";
      res.json(await handleAppleAiCreditNotification(signedPayload));
    } catch (error) {
      if (fail(error, res)) return;
      res.status(503).json({ error: "Apple purchases are unavailable. Try again shortly.", code: "iap_unavailable" });
    }
  }),
);

router.use(requireAuth);

router.get(
  "/",
  asyncRoute(async (req, res) => {
    if (!aiPaidRunsOn()) return hidden(res);
    try {
      res.json(await loadAiCreditsView((req as AuthenticatedRequest).user));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/purchase",
  asyncRoute(async (req, res) => {
    if (!aiPaidRunsOn()) return hidden(res);
    try {
      const packId = typeof req.body?.packId === "string" ? req.body.packId.trim() : "";
      const result = await purchaseAiCreditPack((req as AuthenticatedRequest).user.id, packId);
      if (result.status === "requires_action") {
        res.status(402).json({ code: "requires_action", client_secret: result.clientSecret, paymentIntentId: result.paymentIntentId });
        return;
      }
      res.json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/auto-refill",
  asyncRoute(async (req, res) => {
    if (!aiPaidRunsOn()) return hidden(res);
    try {
      const enabled = req.body?.enabled === true;
      const packId = typeof req.body?.packId === "string" ? req.body.packId.trim() : null;
      const threshold = Number(req.body?.threshold);
      if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100000) {
        res.status(400).json({ error: "Choose an auto-refill threshold.", code: "invalid_threshold" });
        return;
      }
      await setAutoRefill((req as AuthenticatedRequest).user.id, { enabled, packId, threshold });
      res.json(await loadAiCreditsView((req as AuthenticatedRequest).user));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/apple/verify",
  asyncRoute(async (req, res) => {
    if (!aiPaidRunsOn()) return hidden(res);
    try {
      const signedTransaction = typeof req.body?.signedTransaction === "string" ? req.body.signedTransaction : "";
      const granted = await verifyAppleAiCreditPurchase((req as AuthenticatedRequest).user.id, signedTransaction);
      res.json({ ...granted, credits: await loadAiCreditsView((req as AuthenticatedRequest).user) });
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

export default router;
