/**
 * Collections for Barn office. Mounted under /api/workspace/billing, which already requires a signed-in
 * owner or manager of the stable in the X-Stayblz-Stable header. The flag is checked here, after that auth.
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import type { StableRequest } from "../middleware/stable";
import { aiCollectionsOn } from "../lib/features";
import { DEFAULT_CADENCE, type Tone } from "../lib/collectionsMath";
import * as store from "../lib/collectionsStore";
import { smsAvailable } from "../lib/sms";
import { textClient, SmsError } from "../lib/smsDelivery";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { requirePaidFeatureConsent } from "../lib/paidFeatures";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  if (!aiCollectionsOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

const aiLimit = authLimit("collections-ai", 20, 60 * 60_000, (req) => st(req).id);

function toneOf(value: unknown): Tone {
  return value === "firm" || value === "final" ? value : "friendly";
}

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  const code = (error as { code?: string }).code;
  if (code === "rate_limited") {
    res.status(429).json({ error: "Collections help is busy. Try again in an hour.", code });
    return;
  }
  console.error("[collections] request failed");
  res.status(500).json({ error: "Collections is unavailable right now.", code: "collections_unavailable" });
}

router.get(
  "/",
  asyncRoute(async (req, res) => {
    try {
      const board = await store.collectionBoard(st(req).id);
      const clientId = typeof req.query.clientId === "string" ? req.query.clientId : null;
      const activity = await store.activityFor(st(req).id, clientId);
      res.json({ ...board, activity });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/draft",
  aiLimit,
  asyncRoute(async (req, res) => {
    try {
      const clientId = typeof req.body?.clientId === "string" ? req.body.clientId : "";
      if (!clientId) {
        res.status(400).json({ error: "Pick a client first.", code: "client_required" });
        return;
      }
      const draft = await store.draftForClient(st(req).id, clientId, toneOf(req.body?.tone));
      if (!draft) {
        res.status(404).json({ error: "That client has no open balance.", code: "not_found" });
        return;
      }
      res.json({ subject: draft.subject, body: draft.body, channel: "email", sms: smsAvailable(), clientId: draft.clientId, invoiceIds: draft.invoiceIds });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/send",
  asyncRoute(async (req, res) => {
    try {
      const clientId = typeof req.body?.clientId === "string" ? req.body.clientId : "";
      const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
      if (!clientId || !body) {
        res.status(400).json({ error: "Write the note before sending.", code: "body_required" });
        return;
      }
      if (req.body?.confirm !== true) {
        res.status(400).json({ error: "Confirm this message before it is sent.", code: "confirm_required" });
        return;
      }
      const invoices = (await store.loadStableInvoices(st(req).id)).filter((invoice) => invoice.clientId === clientId);
      if (!invoices.length) {
        res.status(404).json({ error: "That client is not in this barn.", code: "not_found" });
        return;
      }
      if (req.body?.channel === "sms") {
        try {
          await textClient({ stableId: st(req).id, accountId: me(req).id, clientId, invoiceId: invoices[0]?.id ?? null, text: body });
        } catch (error) {
          if (error instanceof SmsError) {
            const blocked = error;
            res.status(blocked.status).json({ error: blocked.message, message: blocked.message, code: blocked.code, delivered: false });
            return;
          }
          throw error;
        }
        await store.addEvent({
          stableId: st(req).id,
          clientId,
          invoiceId: invoices[0]?.id ?? null,
          kind: "sent",
          channel: "sms",
          body,
          actorId: me(req).id,
        });
        res.json({ sent: true, delivered: true, channel: "sms", deliveryNote: "Reminder texted to the client.", sms: smsAvailable() });
        return;
      }
      const emailed = await store.sendManualCollectionEmail({
        stableId: st(req).id,
        actorId: me(req).id,
        clientId,
        body,
      });
      res.json(emailed);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/promise",
  asyncRoute(async (req, res) => {
    try {
      const clientId = typeof req.body?.clientId === "string" ? req.body.clientId : "";
      const on = typeof req.body?.on === "string" ? req.body.on.slice(0, 10) : "";
      const amountCents = Number(req.body?.amountCents);
      if (!clientId || !/^\d{4}-\d{2}-\d{2}$/.test(on) || !Number.isInteger(amountCents) || amountCents < 0) {
        res.status(400).json({ error: "A promise needs a client, a date, and an amount.", code: "bad_promise" });
        return;
      }
      await store.addEvent({
        stableId: st(req).id,
        clientId,
        invoiceId: typeof req.body?.invoiceId === "string" ? req.body.invoiceId : null,
        kind: "promised",
        amountCents,
        on,
        body: typeof req.body?.note === "string" ? req.body.note : "",
        actorId: me(req).id,
      });
      res.status(201).json({ ok: true });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/note",
  asyncRoute(async (req, res) => {
    try {
      const clientId = typeof req.body?.clientId === "string" ? req.body.clientId : "";
      const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
      if (!clientId || !body) {
        res.status(400).json({ error: "Write the note first.", code: "body_required" });
        return;
      }
      await store.addEvent({ stableId: st(req).id, clientId, kind: "note", body, actorId: me(req).id });
      res.status(201).json({ ok: true });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/task",
  asyncRoute(async (req, res) => {
    try {
      const clientId = typeof req.body?.clientId === "string" ? req.body.clientId : "";
      const on = typeof req.body?.on === "string" ? req.body.on.slice(0, 10) : "";
      const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
      if (!clientId || !/^\d{4}-\d{2}-\d{2}$/.test(on) || !body) {
        res.status(400).json({ error: "A follow-up needs a client, a date, and a note.", code: "bad_task" });
        return;
      }
      await store.addEvent({ stableId: st(req).id, clientId, kind: "task", on, body, actorId: me(req).id });
      res.status(201).json({ ok: true });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/ask",
  aiLimit,
  asyncRoute(async (req, res) => {
    try {
      const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
      if (!question) {
        res.status(400).json({ error: "Ask a question about what you're owed.", code: "question_required" });
        return;
      }
      const answer = await store.answerQuestion(st(req).id, question);
      res.json(answer);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.put(
  "/settings",
  asyncRoute(async (req, res) => {
    try {
      const current = await store.readSettings(st(req).id);
      if (req.body?.enabled === true && !current.enabled) await requirePaidFeatureConsent(me(req), "ai_collections", st(req).id);
      const cadence = Array.isArray(req.body?.cadenceDays) ? req.body.cadenceDays.map(Number).filter((day: number) => Number.isInteger(day) && day >= -30 && day <= 90) : current.cadenceDays;
      const next = {
        enabled: req.body?.enabled === true,
        includeImported: req.body?.includeImported === true,
        includeHeld: req.body?.includeHeld === true,
        cadenceDays: cadence.length ? cadence : [...DEFAULT_CADENCE],
        quietStartHour: Number.isInteger(req.body?.quietStartHour) ? Number(req.body.quietStartHour) : current.quietStartHour,
        quietEndHour: Number.isInteger(req.body?.quietEndHour) ? Number(req.body.quietEndHour) : current.quietEndHour,
        emailOptIn: typeof req.body?.emailOptIn === "boolean" ? req.body.emailOptIn : current.emailOptIn,
        emailOptInBy: current.emailOptInBy,
        emailOptInAt: current.emailOptInAt,
        emailOptInReady: current.emailOptInReady,
      };
      if (req.body?.emailOptIn === true && !current.emailOptInReady) {
        res.status(503).json({ error: "Automatic collection emails aren't ready yet.", code: "schema_pending" });
        return;
      }
      if (req.body?.emailOptIn === true && !current.emailOptIn && req.body?.emailConfirm !== true) {
        res.status(400).json({ error: "Confirm that clients will be emailed automatically.", code: "email_opt_in_required" });
        return;
      }
      await store.writeSettings(st(req).id, next, me(req).id);
      const saved = await store.readSettings(st(req).id);
      res.json({ settings: { ...saved, sms: smsAvailable() } });
    } catch (error) {
      if (error instanceof BillingError) {
        console.error("[collections] settings refused", error.code);
        const message = error.code === "PAYMENT_METHOD_REQUIRED"
          ? "Add a card or bank account on file to use this feature."
          : error.code === "FEATURE_CONSENT_REQUIRED"
            ? error.message
            : "Collections settings didn't save. Try again.";
        res.status(error.status).json({ ...error.extra, error: message, code: error.code });
        return;
      }
      fail(res, error);
    }
  }),
);

router.post(
  "/autopilot/run",
  asyncRoute(async (req, res) => {
    try {
      await requirePaidFeatureConsent(me(req), "ai_collections", st(req).id);
      const result = await store.runAutopilot(st(req).id, new Date(), me(req).id);
      res.json(result);
    } catch (error) {
      if (error instanceof BillingError) return res.status(error.status).json({ ...error.extra, error: error.message, code: error.code });
      fail(res, error);
    }
  }),
);

router.post(
  "/digest",
  asyncRoute(async (req, res) => {
    try {
      const digest = await store.weeklyDigest(st(req).id, me(req).id);
      res.json({ digest });
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;
