/**
 * Suggested payment reminders for Barn office. Mounted under /api/workspace/billing.
 * Hidden unless FEATURE_AI_PAYMENT_REMINDERS is exactly "on". Sends need confirm: true.
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { aiPaymentRemindersOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import * as reminders from "../lib/paymentReminders";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  if (!aiPaymentRemindersOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[reminders] request failed");
  res.status(500).json({ error: "Payment reminders are unavailable right now.", code: "reminders_unavailable" });
}

router.get(
  "/",
  asyncRoute(async (req, res) => {
    try {
      res.json(await reminders.listReminderDrafts(st(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.put(
  "/settings",
  asyncRoute(async (req, res) => {
    try {
      const settings = await reminders.writeReminderSettings(st(req).id, {
        enabled: typeof req.body?.enabled === "boolean" ? req.body.enabled : undefined,
        defaultTone: req.body?.defaultTone,
        cadenceDays: Array.isArray(req.body?.cadenceDays) ? req.body.cadenceDays : undefined,
        quietStartHour: req.body?.quietStartHour,
        quietEndHour: req.body?.quietEndHour,
        rules: Array.isArray(req.body?.rules) ? req.body.rules : undefined,
      }, me(req).id);
      res.json({ settings });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/invoices/:invoiceId/draft",
  asyncRoute(async (req, res) => {
    try {
      const draft = await reminders.ensureInvoiceDraft(st(req).id, String(req.params.invoiceId ?? ""), me(req).id);
      res.json({ draft });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/generate",
  asyncRoute(async (req, res) => {
    try {
      res.json(await reminders.generateReminderDrafts(st(req).id, me(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.put(
  "/:id",
  asyncRoute(async (req, res) => {
    try {
      const draft = await reminders.updateReminderDraft(st(req).id, String(req.params.id ?? ""), {
        body: typeof req.body?.body === "string" ? req.body.body : undefined,
        subject: typeof req.body?.subject === "string" ? req.body.subject : undefined,
        channel: typeof req.body?.channel === "string" ? req.body.channel : undefined,
        tone: typeof req.body?.tone === "string" ? req.body.tone : undefined,
      });
      res.json({ draft });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/:id/dismiss",
  asyncRoute(async (req, res) => {
    try {
      res.json(await reminders.dismissReminderDraft(st(req).id, String(req.params.id ?? ""), me(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/:id/send",
  asyncRoute(async (req, res) => {
    try {
      res.json(await reminders.sendReminderDraft(st(req).id, String(req.params.id ?? ""), me(req).id, req.body?.confirm === true));
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;
