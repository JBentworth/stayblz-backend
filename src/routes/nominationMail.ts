import express, { Router, type Request, type Response } from "express";
import Stripe from "stripe";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { nominationMailOn } from "../lib/features";
import { NominationError } from "../lib/nominations";
import { applyChequeUpdate, applyCheckoutEvent, listMailings, mailWebhookSecret, mailQuote, mailStatus, reasonOf, startMail } from "../lib/nominationMail";
import { verifyPostgridSignature } from "../lib/nominationMailMath";
import { postgridConfig } from "../lib/postgridCheque";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { requirePaidFeatureConsent } from "../lib/paidFeatures";

const router = Router();
const admin = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });
const me = (req: Request) => (req as AuthenticatedRequest).user.id;

function fail(res: Response, err: unknown) {
  if (err instanceof NominationError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error("[nomination-mail] request failed");
  return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
}

router.get("/mail/quote", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationMailOn()) return hidden(res);
  try {
    const horseId = typeof req.query.horseId === "string" ? req.query.horseId : "";
    const raceId = typeof req.query.raceId === "string" ? req.query.raceId : "";
    res.json(await mailQuote(me(req), horseId, raceId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/mail", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationMailOn()) return hidden(res);
  try {
    const horseId = typeof req.body?.horseId === "string" ? req.body.horseId : "";
    const raceId = typeof req.body?.raceId === "string" ? req.body.raceId : "";
    await requirePaidFeatureConsent((req as AuthenticatedRequest).user, "postgrid_mail", null);
    const started = await startMail(me(req), horseId, raceId, req.body?.acknowledgedFinalAt);
    res.status(201).json({
      mailingId: started.mailingId,
      ...(started.checkoutUrl ? { checkoutUrl: started.checkoutUrl } : {}),
      ...(started.clientSecret ? { clientSecret: started.clientSecret } : {}),
    });
  } catch (err) {
    if (err instanceof BillingError) return res.status(err.status).json(billingErrorJson(err));
    fail(res, err);
  }
}));

router.get("/mail/:mailingId", requireAuth, asyncRoute(async (req, res) => {
  if (!nominationMailOn()) return hidden(res);
  if (req.params.mailingId === "quote" || req.params.mailingId === "postgrid") return hidden(res);
  try {
    res.json(await mailStatus(me(req), req.params.mailingId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post(
  "/mail/postgrid",
  express.raw({ type: () => true, limit: "256kb" }),
  asyncRoute(async (req, res) => {
    if (!nominationMailOn()) return hidden(res);
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const header = req.header("PostGrid-Signature");
    if (!verifyPostgridSignature(raw, header, postgridConfig().webhookSecret)) {
      return res.status(400).json({ error: "Invalid webhook." });
    }
    let body: { data?: { id?: string; status?: string; imbStatus?: string; trackingNumber?: string } };
    try {
      body = JSON.parse(raw.toString("utf8")) as typeof body;
    } catch {
      return res.status(400).json({ error: "Invalid webhook." });
    }
    const data = body.data;
    const id = data?.id;
    if (!id) return res.status(400).json({ error: "Invalid webhook." });
    try {
      await applyChequeUpdate({ id, status: data?.status, imbStatus: data?.imbStatus, trackingNumber: data?.trackingNumber });
    } catch {
      return res.status(500).json({ error: "Try again." });
    }
    return res.json({ received: true });
  }),
);

const loggedAt = new Map<string, number>();
/** Anyone can call the webhook, so each of these messages is logged at most once a minute. */
function logRefused(message: string) {
  const now = Date.now();
  if (now - (loggedAt.get(message) ?? 0) < 60_000) return;
  loggedAt.set(message, now);
  console.error("[nomination-mail] Stripe webhook refused:", message);
}

/**
 * Stripe says a mailing's checkout was paid, so the check goes out even when the member never comes back.
 *   400 = not genuine (bad signature or too old): nothing changes.
 *   503 = this server isn't set up for it (webhook secret, or a key from the other mode): Stripe sends it again.
 *   200 = done, already done, or nothing to do.  500 = not finished: Stripe sends the event again.
 */
router.post(
  "/mail/stripe",
  express.raw({ type: () => true, limit: "256kb" }),
  asyncRoute(async (req, res) => {
    if (!nominationMailOn()) return hidden(res);
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const { secret, problem } = mailWebhookSecret();
    if (!secret) {
      logRefused(problem ?? "no webhook secret");
      return res.status(503).json({ error: "Not ready." });
    }
    let event: Stripe.Event;
    try {
      event = Stripe.webhooks.constructEvent(raw, req.header("Stripe-Signature") ?? "", secret);
    } catch {
      logRefused(problem ? `the signature doesn't match STRIPE_WEBHOOK_SECRET, used because ${problem}` : "the signature doesn't match, so the request is not from Stripe or STRIPE_NOMINATION_WEBHOOK_SECRET is wrong");
      return res.status(400).json({ error: "Invalid webhook." });
    }
    const checkout = event?.data?.object as unknown as Parameters<typeof applyCheckoutEvent>[1] | undefined;
    if (typeof event?.type !== "string" || !checkout) return res.status(400).json({ error: "Invalid webhook." });
    const mailingId = String(checkout.metadata?.mailingId ?? "no mailing").slice(0, 40);
    // A live event is never applied with a test key, or the reverse.
    if (event.livemode !== (process.env.STRIPE_SECRET_KEY ?? "").trim().startsWith("sk_live_")) {
      console.error("[nomination-mail] Stripe event not applied: it and the server's Stripe key are from different modes (test and live)", mailingId);
      return res.status(503).json({ error: "Not ready." });
    }
    try {
      await applyCheckoutEvent(event.type, checkout);
    } catch (error) {
      console.error("[nomination-mail] Stripe event not finished; Stripe will send it again", mailingId, reasonOf(error));
      return res.status(500).json({ error: "Try again." });
    }
    return res.json({ received: true });
  }),
);

admin.get("/mailings", requireAuth, requireRole("admin"), asyncRoute(async (_req, res) => {
  if (!nominationMailOn()) return hidden(res);
  try {
    res.json({ mailings: await listMailings() });
  } catch (err) {
    fail(res, err);
  }
}));

export { admin as nominationMailAdminRoutes };
export default router;
