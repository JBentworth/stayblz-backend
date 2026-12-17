import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { sendBillingError } from "../lib/billing/errors";
import { acceptPaidFeatureConsent, consentRequestMeta, listPaidFeatureConsents } from "../lib/paidFeatures";

/** Any member of the active stable can read and record a Stayblz price approval. */
const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.get(
  "/",
  asyncRoute(async (req, res) => {
    try {
      res.json(await listPaidFeatureConsents(me(req).id, st(req).id));
    } catch (error) {
      sendBillingError(res, error);
    }
  }),
);

router.post(
  "/",
  asyncRoute(async (req: Request, res: Response) => {
    try {
      const meta = consentRequestMeta(req);
      const saved = await acceptPaidFeatureConsent({
        userId: me(req).id,
        stableId: st(req).id,
        body: req.body ?? {},
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      res.status(201).json(saved);
    } catch (error) {
      sendBillingError(res, error);
    }
  }),
);

export default router;
