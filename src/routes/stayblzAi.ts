import { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { BillingError } from "../lib/billing/errors";
import { visitorAddress } from "../lib/clientAddress";
import { FEATURE_HANDLERS } from "../lib/stayblzAiFeatures";
import {
  PAYMENT_REQUIRED_BODY,
  StayblzAiUnavailable,
  loadStatus,
  loadUsage,
  publicStatus,
  recordConsent,
  type StayblzAiFeature,
} from "../lib/stayblzAiEngine";
import { warnOnce } from "../lib/schemaGap";

const router = Router();
router.use(requireAuth);

const me = (req: AuthenticatedRequest) => req.user;

function fail(error: unknown, res: { status: (code: number) => { json: (body: unknown) => unknown } }) {
  if (error instanceof StayblzAiUnavailable) return !!res.status(503).json({ error: error.message, code: error.code });
  if (error instanceof BillingError && error.code === "PAYMENT_METHOD_REQUIRED") return !!res.status(402).json(PAYMENT_REQUIRED_BODY);
  if (error instanceof BillingError) return !!res.status(error.status).json({ error: error.message, code: error.code, ...error.extra });
  warnOnce("stayblz-ai-unexpected", "[stayblz-ai] a request failed before it could answer.");
  return !!res.status(503).json({ error: "Stayblz AI isn't ready yet.", code: "stayblz_ai_unavailable" });
}

router.get(
  "/status",
  asyncRoute(async (req, res) => {
    try {
      res.json(publicStatus(await loadStatus(me(req as AuthenticatedRequest))));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/consent",
  asyncRoute(async (req, res) => {
    try {
      if (req.body?.accepted !== true) {
        res.status(400).json({ error: "Approve the Stayblz price before continuing.", code: "consent_required" });
        return;
      }
      const user = me(req as AuthenticatedRequest);
      const agent = req.get("user-agent");
      const status = await recordConsent(user, visitorAddress(req), agent ? agent.slice(0, 300) : null);
      res.json(publicStatus(status));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/usage",
  asyncRoute(async (req, res) => {
    try {
      res.json(await loadUsage(me(req as AuthenticatedRequest)));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

const routes: [string, StayblzAiFeature][] = [
  ["/barn-copilot", "barn_copilot"],
  ["/sale-hip-analyze", "sale_hip_analyze"],
  ["/stallion-match", "stallion_match"],
  ["/race-briefing", "race_briefing"],
  ["/invoice-draft", "invoice_draft"],
  ["/listing-writer", "listing_writer"],
  ["/claim-value", "claiming_value"],
];

for (const [path, feature] of routes) {
  router.post(
    path,
    asyncRoute(async (req, res) => {
      try {
        const result = await FEATURE_HANDLERS[feature](me(req as AuthenticatedRequest), (req.body ?? {}) as Record<string, unknown>);
        res.status(result.status).json(result.body);
      } catch (error) {
        if (fail(error, res)) return;
        throw error;
      }
    }),
  );
}

export default router;
