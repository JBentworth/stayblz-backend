/**
 * Barn texting. Mounted under /api/workspace/billing after the owner/manager check.
 * Hidden unless FEATURE_SMS is exactly "on".
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid as uuidOk } from "../middleware/stable";
import type { StableRequest } from "../middleware/stable";
import { assignNumber, clientThread, deliverText, smsUsage, textInvoice, SmsError } from "../lib/smsDelivery";
import { provisionBarnNumber, releaseBarnNumber, smsNumberStatus, smsSelfServeNumbersOn } from "../lib/smsNumbers";
import { addPoolNumber, deactivatePoolNumber, listPoolNumbers } from "../lib/smsPool";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { consentRequestMeta } from "../lib/paidFeatures";
import { roleRank } from "../lib/accounts";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  const texting =
    req.path === "/sms/usage" ||
    req.path === "/sms/number" ||
    req.path === "/sms/number/status" ||
    req.path.endsWith("/sms");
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
  if (error instanceof SmsError) {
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
      res.json({ from: usage.from, priceCentsPerSegment: usage.priceCentsPerSegment });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/sms/number/status",
  asyncRoute(async (req, res) => {
    try {
      if (!smsSelfServeNumbersOn()) {
        res.status(404).json({ error: "Route not found.", code: "route_not_found" });
        return;
      }
      res.json(await smsNumberStatus(st(req).id, me(req).id, st(req).role));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/sms/number",
  asyncRoute(async (req, res) => {
    try {
      if (!smsSelfServeNumbersOn()) {
        res.status(404).json({ error: "Route not found.", code: "route_not_found" });
        return;
      }
      if (st(req).role !== "owner") {
        res.status(403).json({ error: "Only the barn's owner can turn on its texting number.", code: "owner_only" });
        return;
      }
      const meta = consentRequestMeta(req);
      const saved = await provisionBarnNumber({
        stableId: st(req).id,
        accountId: me(req).id,
        role: me(req).role,
        areaCode: req.body?.areaCode,
        accepted: req.body?.accepted,
        termsVersion: req.body?.termsVersion,
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      res.status(saved.alreadyAssigned ? 200 : 201).json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.delete(
  "/sms/number",
  asyncRoute(async (req, res) => {
    try {
      if (!smsSelfServeNumbersOn()) {
        res.status(404).json({ error: "Route not found.", code: "route_not_found" });
        return;
      }
      if (st(req).role !== "owner") {
        res.status(403).json({ error: "Only the barn's owner can turn off its texting number.", code: "owner_only" });
        return;
      }
      res.json(await releaseBarnNumber(st(req).id));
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
      const saved = await assignNumber(st(req).id, String(req.body?.from ?? ""), req.body?.telnyxPhoneNumberId ?? null, req.body?.messagingProfileId ?? null);
      res.json(saved);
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
      const sent = await deliverText({ stableId: st(req).id, accountId: me(req).id, clientId: req.params.clientId, to: thread.phone ?? "", text: body });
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
      const sent = await textInvoice({ stableId: st(req).id, accountId: me(req).id, invoiceId: req.params.invoiceId });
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
      const saved = await assignNumber(req.params.stableId, String(req.body?.from ?? ""), req.body?.telnyxPhoneNumberId ?? null, req.body?.messagingProfileId ?? null);
      res.json(saved);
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
adminSmsRouter.get(
  "/pool",
  asyncRoute(async (req, res) => {
    if ((process.env.FEATURE_SMS ?? "").trim() !== "on") {
      res.status(404).json({ error: "Route not found.", code: "route_not_found" });
      return;
    }
    try {
      res.json({ numbers: await listPoolNumbers() });
    } catch (error) {
      fail(res, error);
    }
  }),
);
adminSmsRouter.post(
  "/pool",
  asyncRoute(async (req, res) => {
    if ((process.env.FEATURE_SMS ?? "").trim() !== "on") {
      res.status(404).json({ error: "Route not found.", code: "route_not_found" });
      return;
    }
    try {
      const saved = await addPoolNumber(String(req.body?.from ?? ""), req.body?.telnyxPhoneNumberId ?? null, req.body?.messagingProfileId ?? null);
      res.status(201).json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);
adminSmsRouter.post(
  "/pool/:id/deactivate",
  asyncRoute(async (req, res) => {
    if ((process.env.FEATURE_SMS ?? "").trim() !== "on") {
      res.status(404).json({ error: "Route not found.", code: "route_not_found" });
      return;
    }
    try {
      if (!uuidOk(req.params.id)) {
        res.status(404).json({ error: "That pool number wasn't found.", code: "not_found" });
        return;
      }
      res.json(await deactivatePoolNumber(req.params.id));
    } catch (error) {
      fail(res, error);
    }
  }),
);
