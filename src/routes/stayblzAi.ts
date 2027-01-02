import { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { BillingError } from "../lib/billing/errors";
import { visitorAddress } from "../lib/clientAddress";
import { FEATURE_HANDLERS, hipAnalysisJobStatus, listAiMares, raceBriefingPoll } from "../lib/stayblzAiFeatures";
import { WORKFLOW_PATHS, normalizeWorkflowBody, workflowFeature } from "../lib/stayblzAiWorkflows";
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
import { forgetUserKey, rememberUser } from "../lib/userCache";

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
      const user = me(req as AuthenticatedRequest);
      const started = Date.now();
      const body = publicStatus(await rememberUser(user.id, "ai-status", () => loadStatus(user), 30_000));
      res.set("Server-Timing", `ai-status;dur=${Date.now() - started}`);
      res.json(body);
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
      forgetUserKey(user.id, "ai-status");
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

const HIP_ANALYSIS_RESERVED = new Set(["payment-method", "offer", "checkout", "approve", "setup", "card-prompt", "purchase", "undo", "signal", "webhook"]);

router.get(
  "/hip-analysis/:jobId",
  (req, res, next) => {
    // Named hip-analysis routes belong to the paywall router, not a job id.
    if (HIP_ANALYSIS_RESERVED.has(String(req.params.jobId ?? ""))) return next();
    return asyncRoute(async (innerReq, innerRes) => {
      try {
        const result = await hipAnalysisJobStatus(me(innerReq as AuthenticatedRequest), String(innerReq.params.jobId ?? ""));
        innerRes.status(result.status).json(result.body);
      } catch (error) {
        if (fail(error, innerRes)) return;
        throw error;
      }
    })(req, res, next);
  },
);

router.get(
  "/race-briefing",
  asyncRoute(async (req, res) => {
    try {
      const result = await raceBriefingPoll(me(req as AuthenticatedRequest), (req.query ?? {}) as Record<string, unknown>);
      res.status(result.status).json(result.body);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/mares",
  asyncRoute(async (req, res) => {
    try {
      res.json(await listAiMares(me(req as AuthenticatedRequest)));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

// Each run reads a lot and calls the AI service, so one person can't start an endless stream of them.
const runLimit = authLimit("stayblz-ai-run", 60, 10 * 60_000, (req) => (req as AuthenticatedRequest).user?.id ?? null);
router.use((req, res, next) => (req.method === "POST" ? runLimit(req, res, next) : next()));

async function runFeature(
  feature: StayblzAiFeature,
  req: AuthenticatedRequest,
  res: { status: (code: number) => { json: (body: unknown) => unknown } },
) {
  const body = normalizeWorkflowBody(feature, (req.body ?? {}) as Record<string, unknown>);
  const result = await FEATURE_HANDLERS[feature](me(req), body);
  res.status(result.status).json(result.body);
}

for (const [path, feature] of WORKFLOW_PATHS) {
  router.post(
    path,
    asyncRoute(async (req, res) => {
      try {
        await runFeature(feature, req as AuthenticatedRequest, res);
      } catch (error) {
        if (fail(error, res)) return;
        throw error;
      }
    }),
  );
}

router.post(
  "/run",
  asyncRoute(async (req, res) => {
    const feature = workflowFeature(req.body?.workflow ?? req.body?.feature ?? req.body?.tool);
    if (!feature) {
      res.status(400).json({ error: "Name the Stayblz AI workflow.", code: "workflow_required" });
      return;
    }
    try {
      await runFeature(feature, req as AuthenticatedRequest, res);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/:workflow",
  asyncRoute(async (req, res) => {
    const feature = workflowFeature(req.params.workflow);
    if (!feature) {
      res.status(400).json({ error: "Name the Stayblz AI workflow.", code: "workflow_required" });
      return;
    }
    try {
      await runFeature(feature, req as AuthenticatedRequest, res);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

export default router;
