/**
 * Barn texting. Mounted under /api/workspace/billing after the owner/manager check.
 * Hidden unless FEATURE_SMS is exactly "on".
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid as uuidOk } from "../middleware/stable";
import type { StableRequest } from "../middleware/stable";
import { clientThread, deliverText, requireSmsReady, smsUsage, textInvoice, SmsError } from "../lib/smsDelivery";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { roleRank } from "../lib/accounts";
import { assignOwnedNumber, barnCampaignState, listOwnedNumbers, numberCampaignAssignment, provisionBarnNumber } from "../lib/smsNumbers";
import { optInLink } from "../lib/barnSmsConsent";
import { BarnSmsError } from "../lib/barnSmsConsent";
import { authLimit } from "../middleware/authLimits";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  const texting = req.path === "/sms/usage" || req.path === "/sms/number" || req.path === "/sms/number/provision" || req.path.endsWith("/sms");
  if (!texting) {
    next();
    return;
  }
  if ((process.env.FEATURE_SMS ?? "").trim() !== "on") {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  if (error instanceof SmsError || error instanceof BarnSmsError) {
    const blocked = error;
    res.status(blocked.status).json({ error: blocked.message, message: blocked.message, code: blocked.code });
    return;
  }
  console.error("[sms] request failed");
  res.status(500).json({ error: "Texting is unavailable right now.", code: "sms_unavailable" });
}

router.get(
  "/sms/usage",
  asyncRoute(async (req, res) => {
    try {
      res.json(await smsUsage(st(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/sms/number",
  asyncRoute(async (req, res) => {
    try {
      const usage = await smsUsage(st(req).id);
      const campaign = await barnCampaignState().catch(() => ({ configured: false, approved: false, campaignStatus: "unavailable", campaignId: null }));
      const assignment = usage.from ? await numberCampaignAssignment(usage.from) : { active: false, assignmentStatus: "unassigned" };
      res.json({
        from: usage.from,
        priceCentsPerSegment: usage.priceCentsPerSegment,
        campaignConfigured: campaign.configured,
        campaignApproved: campaign.approved,
        campaignStatus: campaign.campaignStatus,
        assignmentStatus: assignment.assignmentStatus,
        sendingReady: !!usage.from && assignment.active,
        pendingCarrierApproval: !!usage.from && !assignment.active,
      });
    } catch (error) {
      fail(res, error);
    }
  }),
);

const provisionLimit = authLimit("sms-number-provision", 8, 60 * 60_000, (req) => (req as StableRequest).user?.id ?? null);

router.post(
  "/sms/number/provision",
  provisionLimit,
  asyncRoute(async (req, res) => {
    try {
      if (st(req).role !== "owner" && st(req).role !== "manager") {
        res.status(403).json({ error: "Only this barn's owner or a manager can turn on texting.", code: "billing_staff_only" });
        return;
      }
      await requireSmsReady({ id: me(req).id, role: me(req).role }, st(req).id);
      const saved = await provisionBarnNumber({ stableId: st(req).id, accountId: me(req).id });
      res.status(saved.reused && !saved.purchased ? 200 : 201).json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.put(
  "/sms/number",
  asyncRoute(async (req, res) => {
    try {
      if (st(req).role !== "owner") {
        res.status(403).json({ error: "Only the barn's owner can assign its texting number.", code: "owner_only" });
        return;
      }
      // Numbers belong to Stayblz's Telnyx account. Without this check any member could open a barn and claim
      // any number first (Stayblz's own included), text from it on Stayblz's bill and receive its replies.
      if (roleRank(me(req).role) < roleRank("admin")) {
        res.status(403).json({ error: "Stayblz sets up each barn's texting number. Contact Stayblz support to get one.", code: "staff_assigns_numbers" });
        return;
      }
      const saved = await assignOwnedNumber(st(req).id, String(req.body?.from ?? ""), me(req).id);
      res.json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/clients/:clientId/sms-opt-in-link",
  asyncRoute(async (req, res) => {
    try {
      if (!uuidOk(req.params.clientId)) {
        res.status(404).json({ error: "That client wasn't found.", code: "not_found" });
        return;
      }
      const token = await optInLink(st(req).id, req.params.clientId);
      res.status(201).json({ token, path: `/barn-texting/${token}` });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/clients/:clientId/sms",
  asyncRoute(async (req, res) => {
    try {
      if (!uuidOk(req.params.clientId)) {
        res.status(404).json({ error: "That client wasn't found.", code: "not_found" });
        return;
      }
      const thread = await clientThread(st(req).id, req.params.clientId);
      if (!thread) {
        res.status(404).json({ error: "That client wasn't found.", code: "not_found" });
        return;
      }
      res.json(thread);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/clients/:clientId/sms",
  asyncRoute(async (req, res) => {
    try {
      if (!uuidOk(req.params.clientId)) {
        res.status(404).json({ error: "That client wasn't found.", code: "not_found" });
        return;
      }
      const thread = await clientThread(st(req).id, req.params.clientId);
      if (!thread) {
        res.status(404).json({ error: "That client wasn't found.", code: "not_found" });
        return;
      }
      const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
      if (!body) {
        res.status(400).json({ error: "Write the text first.", code: "body_required" });
        return;
      }
      const sent = await deliverText({ stableId: st(req).id, accountId: me(req).id, role: me(req).role, clientId: req.params.clientId, to: thread.phone ?? "", text: body });
      res.status(201).json(sent);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/invoices/:invoiceId/sms",
  asyncRoute(async (req, res) => {
    try {
      if (!uuidOk(req.params.invoiceId)) {
        res.status(404).json({ error: "That invoice wasn't found.", code: "not_found" });
        return;
      }
      const sent = await textInvoice({ stableId: st(req).id, accountId: me(req).id, role: me(req).role, invoiceId: req.params.invoiceId });
      res.status(201).json(sent);
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;

export const adminSmsRouter = Router();
adminSmsRouter.put(
  "/stables/:stableId",
  asyncRoute(async (req, res) => {
    if ((process.env.FEATURE_SMS ?? "").trim() !== "on") {
      res.status(404).json({ error: "Route not found.", code: "route_not_found" });
      return;
    }
    try {
      if (!uuidOk(req.params.stableId)) {
        res.status(404).json({ error: "That barn wasn't found.", code: "not_found" });
        return;
      }
      const saved = await assignOwnedNumber(req.params.stableId, String(req.body?.from ?? ""), null);
      res.json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);
adminSmsRouter.get(
  "/numbers",
  asyncRoute(async (_req, res) => {
    if ((process.env.FEATURE_SMS ?? "").trim() !== "on") {
      res.status(404).json({ error: "Route not found.", code: "route_not_found" });
      return;
    }
    try {
      res.json({ numbers: await listOwnedNumbers() });
    } catch (error) {
      fail(res, error);
    }
  }),
);
adminSmsRouter.get(
  "/stables/:stableId",
  asyncRoute(async (req, res) => {
    if ((process.env.FEATURE_SMS ?? "").trim() !== "on") {
      res.status(404).json({ error: "Route not found.", code: "route_not_found" });
      return;
    }
    if (!uuidOk(req.params.stableId)) {
      res.status(404).json({ error: "That barn wasn't found.", code: "not_found" });
      return;
    }
    res.json(await smsUsage(req.params.stableId));
  }),
);
