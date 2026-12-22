import { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { roleRank } from "../lib/accounts";
import {
  buyHipAiPack,
  buyHipAiSalePass,
  hipAiFreeLookups,
  hipAiOffer,
  hipAiPaywallOn,
  hipAiPaywallReport,
  hipAiPriceArms,
  hipAiSalePassCents,
  holdHipAiPurchase,
  noteHipAiEvent,
  rememberHipAiViewer,
  undoHipAiPurchase,
  walletBalance,
} from "../lib/hipAiPaywall";

const router = Router();
const me = (req: AuthenticatedRequest) => req.user;

function viewer(req: AuthenticatedRequest) {
  const user = me(req);
  rememberHipAiViewer({ id: user.id, emailVerified: user.emailVerified === true });
  return user;
}

router.get(
  "/credits",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = viewer(req as AuthenticatedRequest);
    res.json({ balanceCents: await walletBalance(user.id), testMode: true });
  }),
);

router.post(
  "/ai/hip-analysis/pack",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!hipAiPaywallOn()) {
      res.status(404).json({ error: "Hip analysis purchase is off." });
      return;
    }
    const user = viewer(req as AuthenticatedRequest);
    const bought = await buyHipAiPack(user.id, `test-pack:${user.id}:${Date.now()}`);
    res.json({ ...bought, testMode: true, charged: false });
  }),
);

router.post(
  "/ai/hip-analysis/sale-pass",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!hipAiPaywallOn()) {
      res.status(404).json({ error: "Hip analysis purchase is off." });
      return;
    }
    const saleId = String(req.body?.saleId ?? "").trim();
    const user = viewer(req as AuthenticatedRequest);
    const bought = await buyHipAiSalePass(user.id, saleId, `test-pass:${user.id}:${saleId}`);
    if (!bought.ok) {
      res.status(400).json({ error: bought.error });
      return;
    }
    res.json({ ...bought, testMode: true, charged: false });
  }),
);

router.get(
  "/ai/hip-analysis/offer",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!hipAiPaywallOn()) {
      res.json({ paywall: false, unlocked: true });
      return;
    }
    const hipId = String(req.query.hipId ?? "").trim();
    const saleId = String(req.query.saleId ?? "").trim();
    if (!hipId) {
      res.status(400).json({ error: "Choose a hip." });
      return;
    }
    const user = viewer(req as AuthenticatedRequest);
    const offer = await hipAiOffer(user.id, hipId, saleId);
    if (offer.paywall) await noteHipAiEvent(user.id, "hip_ai_paywall_shown", hipId);
    res.json(offer);
  }),
);

router.post(
  "/ai/hip-analysis/purchase",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!hipAiPaywallOn()) {
      res.status(404).json({ error: "Hip analysis purchase is off." });
      return;
    }
    const hipId = String(req.body?.hipId ?? "").trim();
    const saleId = String(req.body?.saleId ?? "").trim();
    if (!hipId) {
      res.status(400).json({ error: "Choose a hip." });
      return;
    }
    const user = viewer(req as AuthenticatedRequest);
    const held = await holdHipAiPurchase(user.id, hipId, saleId);
    if (!held.ok) {
      res.status(held.status).json({ error: held.error, code: "code" in held ? held.code : undefined, offer: held.offer });
      return;
    }
    res.json({ held: !held.already, already: held.already, holdId: "holdId" in held ? held.holdId : null, offer: held.offer });
  }),
);

router.post(
  "/ai/hip-analysis/undo",
  requireAuth,
  asyncRoute(async (req, res) => {
    const hipId = String(req.body?.hipId ?? "").trim();
    const user = viewer(req as AuthenticatedRequest);
    const undone = await undoHipAiPurchase(user.id, hipId);
    if (!undone.ok) {
      res.status(409).json({ error: undone.error });
      return;
    }
    res.json(undone);
  }),
);

router.get(
  "/admin/hip-ai-paywall",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = me(req as AuthenticatedRequest);
    if (roleRank(user.role) < roleRank("admin")) {
      res.status(403).json({ error: "Admins only." });
      return;
    }
    res.json({
      arms: hipAiPaywallReport(),
      prices: hipAiPriceArms().map((arm) => arm.priceCents),
      freeLookups: hipAiFreeLookups(),
      salePassCents: hipAiSalePassCents(),
    });
  }),
);

export default router;
