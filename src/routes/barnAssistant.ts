/**
 * Barn Office assistant. Mounted under /api/workspace/billing, which already requires
 * a signed-in owner or manager. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on".
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import type { StableRequest } from "../middleware/stable";
import { isUuid } from "../middleware/stable";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { requirePaidFeatureConsent } from "../lib/paidFeatures";
import {
  assistantAudit,
  assistantStatus,
  cancelAssistantAction,
  confirmAssistantAction,
  runAssistantTurn,
  setupChecklist,
} from "../lib/barnAssistant";
import { parseAssistantAttachments } from "../lib/globalAssistantVision";
import { listSchedules } from "../lib/barnAssistantSchedules";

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

const chatLimit = authLimit("barn-assistant", 40, 60 * 60_000, (req) => st(req).id);

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[barn-assistant] request failed");
  res.status(500).json({ error: "Anna is unavailable right now.", code: "assistant_unavailable" });
}

router.get(
  "/",
  asyncRoute(async (req, res) => {
    try {
      res.json(await assistantStatus(st(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/chat",
  chatLimit,
  asyncRoute(async (req, res) => {
    try {
      const message = typeof req.body?.message === "string" ? req.body.message : "";
      const threadId = typeof req.body?.threadId === "string" && isUuid(req.body.threadId) ? req.body.threadId : null;
      const attachments = parseAssistantAttachments(req.body?.attachments);
      res.json(await runAssistantTurn({ stableId: st(req).id, userId: me(req).id, user: me(req), message, threadId, attachments }));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/actions/:id/confirm",
  chatLimit,
  asyncRoute(async (req, res) => {
    try {
      await requirePaidFeatureConsent(me(req), "barn_assistant", st(req).id);
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: "That confirm card wasn't found.", code: "not_found" });
        return;
      }
      const meta = { ip: req.ip ?? null, userAgent: req.get("user-agent") ?? null };
      res.json(await confirmAssistantAction(st(req).id, me(req).id, req.params.id, meta));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/actions/:id/cancel",
  asyncRoute(async (req, res) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: "That confirm card wasn't found.", code: "not_found" });
        return;
      }
      res.json(await cancelAssistantAction(st(req).id, me(req).id, req.params.id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/schedules",
  asyncRoute(async (req, res) => {
    try {
      res.json({ schedules: await listSchedules(st(req).id) });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/setup",
  asyncRoute(async (req, res) => {
    try {
      res.json(await setupChecklist(st(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/audit",
  asyncRoute(async (req, res) => {
    try {
      await requirePaidFeatureConsent(me(req), "barn_assistant", st(req).id);
      res.json(await assistantAudit(st(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;
