import express, { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { roleRank } from "../lib/accounts";
import {
  configuredHipAiFreeLookups,
  hipAiCard,
  hipAiOffer,
  hipAiPaywallOn,
  hipAiPaywallReport,
  hipAiPrices,
  holdHipAiPurchase,
  noteHipAiCardPrompt,
  noteHipAiEvent,
  rememberHipAiViewer,
  undoHipAiPurchase,
  walletBalance,
  hipAiCardSavedReport,
} from "../lib/hipAiPaywall";
import {
  approveHipAiSavedCard,
  confirmHipAiCheckout,
  handleHipAiStripeEvent,
  removeHipAiCard,
  startHipAiCheckout,
  startHipAiSetup,
} from "../lib/hipAiCheckout";
import { hipAiValueReport, recordHipAiShareOrSave } from "../lib/hipAiValue";
import { notePaywallWinbackEvent, paywallWinbackReport } from "../lib/paywallWinback";

const router = Router();
const me = (req: AuthenticatedRequest) => req.user;

function viewer(req: AuthenticatedRequest) {
  const user = me(req);
  rememberHipAiViewer({ id: user.id, emailVerified: user.emailVerified === true });
  return user;
}

router.post(
  "/ai/hip-analysis/webhook",
  express.raw({ type: () => true, limit: "256kb" }),
  asyncRoute(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const signature = String(req.headers["stripe-signature"] ?? "");
    const handled = await handleHipAiStripeEvent(raw, signature);
    if (!handled.ok) {
      res.status(400).json({ error: "Invalid webhook." });
      return;
    }
    res.json({ received: true });
  }),
);

router.get(
  "/credits",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = viewer(req as AuthenticatedRequest);
    res.json({ balanceCents: await walletBalance(user.id), testMode: true });
  }),
);

router.post(
  "/ai/hip-analysis/checkout",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!hipAiPaywallOn()) {
      res.status(404).json({ error: "Hip analysis purchase is off." });
      return;
    }
    const kind = req.body?.kind === "month_pass" ? "month_pass" : "pack";
    const user = viewer(req as AuthenticatedRequest);
    const started = await startHipAiCheckout(user.id, kind);
    if (!started.ok) {
      res.status(started.status).json({ error: started.error });
      return;
    }
    res.json(started);
  }),
);

router.post(
  "/ai/hip-analysis/approve",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!hipAiPaywallOn()) {
      res.status(404).json({ error: "Hip analysis purchase is off." });
      return;
    }
    const kind = req.body?.kind === "month_pass" ? "month_pass" : "pack";
    const user = viewer(req as AuthenticatedRequest);
    const approved = await approveHipAiSavedCard(user.id, kind);
    if (!approved.ok) {
      res.status(approved.status).json({ error: approved.error, code: "code" in approved ? approved.code : undefined, clientSecret: "clientSecret" in approved ? approved.clientSecret : undefined });
      return;
    }
    notePaywallWinbackEvent(user.id, "winback_purchased");
    res.json(approved);
  }),
);

router.post(
  "/ai/hip-analysis/checkout/confirm",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = viewer(req as AuthenticatedRequest);
    const ref = String(req.body?.stripeRef ?? "").trim();
    const where = String(req.body?.savedWhere ?? "wall");
    const confirmed = await confirmHipAiCheckout(user.id, ref, where);
    if (!confirmed.ok) {
      res.status(confirmed.status).json({ error: confirmed.error, code: "code" in confirmed ? confirmed.code : undefined, clientSecret: "clientSecret" in confirmed ? confirmed.clientSecret : undefined });
      return;
    }
    res.json(confirmed);
  }),
);

router.post(
  "/ai/hip-analysis/setup",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!hipAiPaywallOn()) {
      res.status(404).json({ error: "Hip analysis purchase is off." });
      return;
    }
    const user = viewer(req as AuthenticatedRequest);
    const which = req.body?.where === "near_end" ? "near_end" : "after_third";
    noteHipAiCardPrompt(user.id, which, false);
    await noteHipAiEvent(user.id, "card_prompt_shown", which);
    const started = await startHipAiSetup(user.id);
    if (!started.ok) {
      res.status(started.status).json({ error: started.error });
      return;
    }
    res.json(started);
  }),
);

router.post(
  "/ai/hip-analysis/card-prompt",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = viewer(req as AuthenticatedRequest);
    const which = req.body?.where === "near_end" ? "near_end" : "after_third";
    noteHipAiCardPrompt(user.id, which, true);
    await noteHipAiEvent(user.id, "card_prompt_dismissed", which);
    notePaywallWinbackEvent(user.id, "save_card_dismissed");
    res.json({ ok: true });
  }),
);

router.get(
  "/ai/hip-analysis/payment-method",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = viewer(req as AuthenticatedRequest);
    const card = hipAiCard(user.id);
    res.json({ card: card?.paymentMethodId ? { brand: card.brand, last4: card.last4, wallet: card.wallet } : null });
  }),
);

router.delete(
  "/ai/hip-analysis/payment-method",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = viewer(req as AuthenticatedRequest);
    res.json(await removeHipAiCard(user.id));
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
    if (offer.paywall) {
      await noteHipAiEvent(user.id, "hip_ai_paywall_shown", hipId);
      notePaywallWinbackEvent(user.id, "paywall_shown_no_purchase", `Hip ${hipId}`);
    }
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

router.post(
  "/ai/hip-analysis/signal",
  requireAuth,
  asyncRoute(async (req, res) => {
    const kind = req.body?.kind === "share" ? "share" : "save";
    const user = viewer(req as AuthenticatedRequest);
    await recordHipAiShareOrSave(user.id, kind);
    res.json({ ok: true });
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
      ...(await Promise.resolve(hipAiPaywallReport())),
      prices: await hipAiPrices(),
      freeLookups: await configuredHipAiFreeLookups(),
      value: hipAiValueReport(),
      cards: hipAiCardSavedReport(),
      winback: paywallWinbackReport(),
    });
  }),
);

export default router;
