import Stripe from "stripe";

const API_VERSION = "2026-11-18.endive";

export type ChallengeStripeSettings = {
  secretKey: string;
  publishableKey: string;
  webhookSecret: string;
};

/** Test keys only. Live keys are refused so this module cannot charge real cards or send real transfers. */
export function challengeStripeSettings(env: NodeJS.ProcessEnv = process.env): ChallengeStripeSettings | null {
  const secretKey = (env.STRIPE_SECRET_KEY ?? "").trim();
  const publishableKey = (env.STRIPE_PUBLISHABLE_KEY ?? "").trim();
  const webhookSecret = (env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  if (!secretKey) return null;
  if (secretKey.includes("_live_") || publishableKey.startsWith("pk_live_")) return null;
  if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(secretKey)) return null;
  return { secretKey, publishableKey, webhookSecret };
}

export function challengeStripeLiveRefused(env: NodeJS.ProcessEnv = process.env) {
  const secretKey = (env.STRIPE_SECRET_KEY ?? "").trim();
  const publishableKey = (env.STRIPE_PUBLISHABLE_KEY ?? "").trim();
  return secretKey.includes("_live_") || publishableKey.startsWith("pk_live_");
}

let client: Stripe | null = null;
let clientKey = "";

export function challengeStripe(): Stripe | null {
  const settings = challengeStripeSettings();
  if (!settings) return null;
  if (!client || clientKey !== settings.secretKey) {
    client = new Stripe(settings.secretKey, { apiVersion: API_VERSION, maxNetworkRetries: 2, timeout: 30_000 });
    clientKey = settings.secretKey;
  }
  return client;
}

export function resetChallengeStripeClient() {
  client = null;
  clientKey = "";
}

export function dollarsToCents(amount: number): number {
  return Math.round(amount * 100);
}

function siteOrigin() {
  const raw = (process.env.AUTH_SITE_URL ?? process.env.FRONTEND_URL ?? "").trim().replace(/\/$/, "");
  return /^https?:\/\//.test(raw) ? raw : "https://stayblz-app.com";
}

export async function createChallengeCheckout(input: {
  paymentId: string;
  userId: string;
  kind: string;
  amount: number;
  productName: string;
  subscription: boolean;
}): Promise<{ checkoutId: string; checkoutUrl: string; paymentIntentId: string | null }> {
  const stripe = challengeStripe();
  if (!stripe) throw new Error("stripe_unconfigured");
  const origin = siteOrigin();
  const session = await stripe.checkout.sessions.create(
    {
      mode: input.subscription ? "subscription" : "payment",
      success_url: `${origin}/challenge/nominate/success?payment=${input.paymentId}`,
      cancel_url: `${origin}/challenge/nominate/cancel?payment=${input.paymentId}`,
      client_reference_id: input.paymentId,
      metadata: {
        purpose: "supreme_q",
        paymentId: input.paymentId,
        userId: input.userId,
        kind: input.kind,
      },
      line_items: [
        input.subscription
          ? {
              quantity: 1,
              price_data: {
                currency: "usd",
                unit_amount: dollarsToCents(input.amount),
                recurring: { interval: "month", interval_count: 3 },
                product_data: { name: input.productName },
              },
            }
          : {
              quantity: 1,
              price_data: {
                currency: "usd",
                unit_amount: dollarsToCents(input.amount),
                product_data: { name: input.productName },
              },
            },
      ],
      ...(input.subscription
        ? { subscription_data: { metadata: { purpose: "supreme_q", paymentId: input.paymentId, kind: input.kind } } }
        : { payment_intent_data: { metadata: { purpose: "supreme_q", paymentId: input.paymentId, kind: input.kind } } }),
    },
    { idempotencyKey: `supreme-q-checkout:${input.paymentId}` },
  );
  if (!session.id || !session.url) throw new Error("checkout_failed");
  return {
    checkoutId: session.id,
    checkoutUrl: session.url,
    paymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null,
  };
}

export async function createChallengeTransfer(input: {
  amount: number;
  destination: string;
  idempotencyKey: string;
  quarterId: string;
  stakeholder: string;
}): Promise<string> {
  const stripe = challengeStripe();
  if (!stripe) throw new Error("stripe_unconfigured");
  const transfer = await stripe.transfers.create(
    {
      amount: dollarsToCents(input.amount),
      currency: "usd",
      destination: input.destination,
      metadata: { purpose: "supreme_q", quarterId: input.quarterId, stakeholder: input.stakeholder },
    },
    { idempotencyKey: input.idempotencyKey },
  );
  return transfer.id;
}
