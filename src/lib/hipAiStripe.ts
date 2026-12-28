import Stripe from "stripe";

const API_VERSION = "2026-11-18.endive";

export type HipAiStripeSettings = {
  secretKey: string;
  publishableKey: string;
  webhookSecret: string;
};

/** Test keys only. A live key is refused so this unfinished paywall cannot charge real cards. */
export function hipAiStripeSettings(env: NodeJS.ProcessEnv = process.env): HipAiStripeSettings | null {
  const secretKey = (env.HIP_AI_STRIPE_SECRET_KEY || env.STRIPE_SECRET_KEY || "").trim();
  const publishableKey = (env.HIP_AI_STRIPE_PUBLISHABLE_KEY || env.STRIPE_PUBLISHABLE_KEY || "").trim();
  const webhookSecret = (env.HIP_AI_STRIPE_WEBHOOK_SECRET || env.STRIPE_WEBHOOK_SECRET || "").trim();
  if (!secretKey || !publishableKey) return null;
  if (secretKey.includes("_live_") || publishableKey.startsWith("pk_live_")) return null;
  const secretOk = /^(sk|rk|rkcs)_test_[A-Za-z0-9]+$/.test(secretKey);
  if (!secretOk || !publishableKey.startsWith("pk_test_")) return null;
  return { secretKey, publishableKey, webhookSecret };
}

export function hipAiStripeLiveRefused(env: NodeJS.ProcessEnv = process.env) {
  const secretKey = (env.HIP_AI_STRIPE_SECRET_KEY || env.STRIPE_SECRET_KEY || "").trim();
  const publishableKey = (env.HIP_AI_STRIPE_PUBLISHABLE_KEY || env.STRIPE_PUBLISHABLE_KEY || "").trim();
  return secretKey.includes("_live_") || publishableKey.startsWith("pk_live_");
}

let client: Stripe | null = null;
let clientKey = "";

export function hipAiStripe(): Stripe | null {
  const settings = hipAiStripeSettings();
  if (!settings) return null;
  if (!client || clientKey !== settings.secretKey) {
    client = new Stripe(settings.secretKey, { apiVersion: API_VERSION, maxNetworkRetries: 2, timeout: 30_000 });
    clientKey = settings.secretKey;
  }
  return client;
}

export function resetHipAiStripeClient() {
  client = null;
  clientKey = "";
}
