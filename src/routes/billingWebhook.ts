import express, { Router } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { supabase } from "../lib/supabase";
import { paymentProvider, type ProviderEvent } from "../lib/billing/provider";
import { WebhookRejected } from "../lib/billing/errors";
import { handleProviderEvent } from "../lib/billing/events";
import { handlePlanStripeEvent, verifyPlanWebhook } from "../lib/plans/webhooks";
import { billingPlansOn } from "../lib/plans/flags";

/**
 * POST /api/billing/webhook/:provider: the payment processor tells Stayblz what happened (payments that cleared or
 * failed, refunds, disputes, stable accounts, payouts). No sign-in: the processor proves itself with a signature over
 * the RAW body (provider.parseWebhook), so this route reads the body itself (app.ts skips its JSON parser here).
 *
 *   400 = not genuine (bad signature / too old / unreadable): nothing recorded.
 *   200 = handled, already handled, or nothing for Stayblz to do.
 *   500 = something failed while handling it: the processor sends it again later (handlers are idempotent).
 * Never echoes the body, the signature or any detail back.
 */
const router = Router();

router.post(
  "/:provider",
  express.raw({ type: () => true, limit: "256kb" }),
  asyncRoute(async (req, res) => {
    const provider = paymentProvider();
    if (req.params.provider !== provider.name) return res.status(404).json({ error: "Not found." });
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let event: ProviderEvent;
    try {
      event = provider.parseWebhook(raw, req.headers);
    } catch (error) {
      if (!(error instanceof WebhookRejected)) console.error("[billing] webhook could not be read");
      return res.status(400).json({ error: "Invalid webhook." });
    }
    if (typeof event?.id !== "string" || event.id.length < 3 || event.id.length > 200) return res.status(400).json({ error: "Invalid webhook." });
    if (billingPlansOn() && provider.name === "stripe") {
      try {
        const rawEvent = verifyPlanWebhook(raw, typeof req.headers["stripe-signature"] === "string" ? req.headers["stripe-signature"] : undefined);
        const planDone = await handlePlanStripeEvent(rawEvent);
        if (planDone.handled && event.kind === "ignored") return res.json({ received: true });
      } catch {
        return res.status(400).json({ error: "Invalid webhook." });
      }
    }
    // A test-mode event sent to a live server (or the reverse) is never applied.
    if (event.test !== !provider.live) return res.json({ received: true, ignored: "mode" });
    const ref =
      event.kind === "payment" || event.kind === "refund" || event.kind === "payout"
        ? event.providerRef
        : event.kind === "dispute"
          ? event.disputeRef
          : event.kind === "merchant"
            ? event.accountRef
            : null;
    const { data: claim, error: claimError } = await supabase.rpc("billing_provider_event_claim", {
      p_provider: provider.name,
      p_event: event.id,
      p_type: event.kind === "ignored" ? `ignored:${String(event.type).slice(0, 60)}` : event.kind,
      p_test: event.test,
      p_ref: typeof ref === "string" ? ref.slice(0, 200) : null,
    });
    if (claimError) return res.status(500).json({ error: "Try again later." });
    if (!(claim as { go?: boolean })?.go) return res.json({ received: true, duplicate: true });
    try {
      const done = await handleProviderEvent(provider, event);
      await supabase.rpc("billing_provider_event_done", { p_provider: provider.name, p_event: event.id, p_status: done.status, p_note: done.note });
      return res.json({ received: true });
    } catch (error) {
      console.error(`[billing] webhook ${event.kind} failed: ${String((error as { code?: string })?.code ?? "error").slice(0, 40)}`);
      await supabase.rpc("billing_provider_event_done", { p_provider: provider.name, p_event: event.id, p_status: "failed", p_note: "handler failed" });
      return res.status(500).json({ error: "Try again later." });
    }
  }),
);

export default router;
