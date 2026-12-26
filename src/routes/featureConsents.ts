import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { sendBillingError } from "../lib/billing/errors";
import { acceptPaidFeatureConsent, consentRequestMeta, isPaidFeatureKey, listPaidFeatureConsents, paidFeature, paidFeatureCatalog } from "../lib/paidFeatures";
import { recordUserBillingConsent, revokeUserBillingConsent } from "../lib/billing/consents";
import { supabase } from "../lib/supabase";
import { BillingError } from "../lib/billing/errors";

/** Any member of the active stable can read Stayblz price approvals. Writes are owner or manager only. */
const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

function requireOwnerOrManager(req: Request) {
  const role = st(req).role;
  if (role !== "owner" && role !== "manager") {
    throw new BillingError(403, "billing_staff_only", "Only this stable's owner and managers can approve a Stayblz price.");
  }
}

router.get(
  "/",
  asyncRoute(async (req, res) => {
    try {
      if (!st(req).id) {
        return res.json({
          hasPaymentMethod: false,
          stableRequired: true,
          features: paidFeatureCatalog().map((feature) => ({ ...feature, approved: false, acceptedAt: null, acceptedByUserId: null })),
        });
      }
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
      if (st(req).id) requireOwnerOrManager(req);
      const meta = consentRequestMeta(req);
      const saved = await acceptPaidFeatureConsent({
        userId: me(req).id,
        stableId: st(req).id || null,
        body: req.body ?? {},
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      await recordUserBillingConsent({
        userId: me(req).id,
        stableId: st(req).id || null,
        consentKind: "paid_feature",
        featureKey: saved.featureKey,
        termsVersion: saved.termsVersion,
        disclosureSummary: saved.priceSummary,
        amountCents: saved.priceCents,
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      res.status(201).json(saved);
    } catch (error) {
      sendBillingError(res, error);
    }
  }),
);

router.post(
  "/:featureKey/revoke",
  asyncRoute(async (req: Request, res: Response) => {
    try {
      if (st(req).id) requireOwnerOrManager(req);
      const key = typeof req.params.featureKey === "string" ? req.params.featureKey : "";
      if (!isPaidFeatureKey(key) || !paidFeature(key)) {
        throw new BillingError(400, "invalid_feature", "That feature isn't a Stayblz paid feature.");
      }
      const now = new Date().toISOString();
      let query = supabase.from("paid_feature_consents").update({ revoked_at: now }).eq("feature_key", key).is("revoked_at", null);
      if (st(req).id) query = query.eq("stable_id", st(req).id);
      else query = query.eq("user_id", me(req).id);
      const { error } = await query;
      if (error) {
        if (/paid_feature_consents/i.test(String(error.message ?? "")) && /does not exist|schema cache|Could not find the table/i.test(String(error.message ?? ""))) {
          throw new BillingError(503, "consent_unavailable", "Paid feature records aren't ready yet.");
        }
        throw new BillingError(503, "consent_unavailable", "The approval couldn't be revoked. Try again.");
      }
      await revokeUserBillingConsent({
        userId: me(req).id,
        consentKind: "paid_feature",
        stableId: st(req).id || null,
        featureKey: key,
        revokedBy: me(req).id,
      });
      res.json({ ok: true, featureKey: key, revokedAt: now });
    } catch (error) {
      sendBillingError(res, error);
    }
  }),
);

export default router;
