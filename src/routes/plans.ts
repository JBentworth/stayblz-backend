import { Router, type Request } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { BillingError, sendBillingError } from "../lib/billing/errors";
import { billingPlansOn, paywallsOn, usageBillingOn } from "../lib/plans/flags";
import { publicCatalog, type BillingInterval, type PlanKey } from "../lib/plans/catalog";
import { openPortal, planStatus, startCheckout } from "../lib/plans/subscribe";
import { markPrompt } from "../lib/plans/store";
import { usageSnapshot } from "../lib/plans/usage";

const router = Router();
router.use(requireAuth);

const me = (req: Request) => (req as AuthenticatedRequest).user;
const PLANS = new Set(["free", "pro", "barn", "association"]);

function handle(fn: (req: Request, res: import("express").Response) => Promise<unknown>) {
  return asyncRoute(async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      sendBillingError(res, error);
    }
  });
}

router.get(
  "/catalog",
  handle(async (_req, res) => {
    res.json({ ...publicCatalog(), enabled: billingPlansOn(), usageBilling: usageBillingOn(), paywalls: paywallsOn() });
  }),
);

router.get(
  "/status",
  handle(async (req, res) => {
    res.json(await planStatus(me(req).id));
  }),
);

router.get(
  "/usage",
  handle(async (req, res) => {
    res.json(await usageSnapshot(me(req).id));
  }),
);

router.post(
  "/checkout",
  handle(async (req, res) => {
    const plan = String(req.body?.plan ?? "");
    const interval = req.body?.interval === "year" ? "year" : "month";
    if (!PLANS.has(plan)) throw new BillingError(400, "invalid_input", "Choose a plan.");
    const user = me(req);
    res.json(
      await startCheckout({
        accountId: user.id,
        email: user.email,
        name: user.displayName,
        plan: plan as PlanKey,
        interval: interval as BillingInterval,
        confirmLegacy: req.body?.confirm === true,
      }),
    );
  }),
);

router.post(
  "/portal",
  handle(async (req, res) => {
    const user = me(req);
    res.json(await openPortal(user.id, user.email, user.displayName));
  }),
);

router.post(
  "/prompt/dismiss",
  handle(async (req, res) => {
    await markPrompt(me(req).id, "dismissed_at");
    res.json({ ok: true });
  }),
);

export default router;
