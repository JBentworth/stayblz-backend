import Stripe from "stripe";
import { BillingError } from "./billing/errors";
import { frontendOrigins } from "./site";
import {
  aiCreditPackById,
  aiCreditPacksPublic,
  aiPaidRunsOn,
} from "./aiPaidRunsConfig";
import {
  grantPurchasedRuns,
  loadCreditSettings,
  saveCreditSettings,
  savedCardRefs,
} from "./aiCreditLedger";

const API_VERSION = "2026-11-18.endive";

type StripeLike = {
  customers: { create: (input: Record<string, unknown>) => Promise<{ id: string }> };
  paymentIntents: {
    create: (input: Record<string, unknown>, opts?: { idempotencyKey?: string }) => Promise<StripeIntent>;
    retrieve: (id: string) => Promise<StripeIntent>;
  };
  checkout: {
    sessions: {
      create: (input: Record<string, unknown>, opts?: { idempotencyKey?: string }) => Promise<{ id: string; url: string | null }>;
    };
  };
  webhooks: { constructEvent: (raw: Buffer, signature: string, secret: string) => Stripe.Event };
};

type StripeIntent = {
  id: string;
  status: string;
  client_secret: string | null;
  payment_method?: string | { id?: string } | null;
  metadata?: Record<string, string>;
  amount?: number;
};

let injected: StripeLike | null = null;
let client: Stripe | null = null;
let clientKey = "";

export function setAiCreditsStripeForTests(fake: StripeLike | null) {
  injected = fake;
}

function secretKey() {
  return (process.env.STRIPE_SECRET_KEY ?? "").trim();
}

function webhookSecret() {
  return (process.env.STRIPE_AI_CREDITS_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET || "").trim();
}

export function aiCreditsStripe(): StripeLike | null {
  if (injected) return injected;
  const key = secretKey();
  if (!key) return null;
  if (process.env.NODE_ENV === "test") return null;
  if (!client || clientKey !== key) {
    client = new Stripe(key, { apiVersion: API_VERSION, maxNetworkRetries: 2, timeout: 30_000 });
    clientKey = key;
  }
  return client as unknown as StripeLike;
}

function siteOrigin() {
  return frontendOrigins()[0] ?? "https://stayblz-app.com";
}

async function customerFor(memberId: string, stripe: StripeLike) {
  const settings = await loadCreditSettings(memberId);
  if (settings.stripe_customer_id) return settings.stripe_customer_id;
  const saved = await savedCardRefs(memberId);
  if (saved?.customerId) {
    await saveCreditSettings(memberId, { stripe_customer_id: saved.customerId, stripe_payment_method_id: saved.paymentMethodId });
    return saved.customerId;
  }
  const customer = await stripe.customers.create({ metadata: { stayblzUserId: memberId, purpose: "ai_credits" } });
  await saveCreditSettings(memberId, { stripe_customer_id: customer.id });
  return customer.id;
}

function paymentMethodIdOf(intent: StripeIntent) {
  if (typeof intent.payment_method === "string") return intent.payment_method;
  if (intent.payment_method && typeof intent.payment_method === "object" && intent.payment_method.id) return intent.payment_method.id;
  return "";
}

export async function grantStripeAiCredits(input: {
  memberId: string;
  packId: string;
  paymentIntentId: string;
  amountCents?: number | null;
}) {
  const pack = aiCreditPackById(input.packId);
  if (!pack) return { granted: false };
  await grantPurchasedRuns({
    memberId: input.memberId,
    runs: pack.runs,
    source: "stripe",
    externalId: `stripe:${input.paymentIntentId}`,
    packId: pack.id,
    amountCents: input.amountCents ?? pack.priceCents,
  });
  return { granted: true, runs: pack.runs };
}

export async function purchaseAiCreditPack(memberId: string, packId: string, opts: { offSession?: boolean; idempotencyKey?: string } = {}) {
  if (!aiPaidRunsOn()) throw new BillingError(404, "route_not_found", "Route not found.");
  const pack = aiCreditPackById(packId);
  if (!pack) throw new BillingError(400, "unknown_pack", "Choose a Stayblz AI run pack.");
  const stripe = aiCreditsStripe();
  if (!stripe) throw new BillingError(503, "stripe_unavailable", "Card checkout isn't ready yet.");
  const saved = await savedCardRefs(memberId);
  const customerId = await customerFor(memberId, stripe);
  if (saved?.paymentMethodId) {
    try {
      const intent = await stripe.paymentIntents.create(
        {
          amount: Math.max(50, pack.priceCents || 50),
          currency: pack.currency,
          customer: saved.customerId || customerId,
          payment_method: saved.paymentMethodId,
          off_session: true,
          confirm: true,
          metadata: { stayblzUserId: memberId, packId: pack.id, purpose: "ai_credits" },
        },
        { idempotencyKey: opts.idempotencyKey ?? `ai-credits:${memberId}:${pack.id}:${Date.now()}` },
      );
      if (intent.status === "requires_action" || intent.status === "requires_confirmation") {
        return { status: "requires_action" as const, clientSecret: intent.client_secret, paymentIntentId: intent.id };
      }
      if (intent.status !== "succeeded") {
        throw new BillingError(402, "card_declined", "The saved card could not be charged.");
      }
      const pm = paymentMethodIdOf(intent);
      if (pm) await saveCreditSettings(memberId, { stripe_customer_id: saved.customerId || customerId, stripe_payment_method_id: pm });
      await grantStripeAiCredits({ memberId, packId: pack.id, paymentIntentId: intent.id, amountCents: pack.priceCents });
      return { status: "succeeded" as const, paymentIntentId: intent.id, packs: aiCreditPacksPublic() };
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: string }).code ?? "") : "";
      const raw = error && typeof error === "object" && "raw" in error ? (error as { raw?: { payment_intent?: StripeIntent } }).raw : undefined;
      if (code === "authentication_required" || raw?.payment_intent?.status === "requires_action") {
        const intent = raw?.payment_intent;
        return { status: "requires_action" as const, clientSecret: intent?.client_secret ?? null, paymentIntentId: intent?.id ?? null };
      }
      if (error instanceof BillingError) throw error;
      throw new BillingError(402, "card_declined", "The saved card could not be charged.");
    }
  }
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      customer: customerId,
      success_url: `${siteOrigin()}/ai?credits=success`,
      cancel_url: `${siteOrigin()}/ai?credits=cancel`,
      payment_intent_data: {
        setup_future_usage: "off_session",
        metadata: { stayblzUserId: memberId, packId: pack.id, purpose: "ai_credits" },
      },
      line_items: pack.stripePriceId.startsWith("price_") && !pack.stripePriceId.includes("TBD")
        ? [{ price: pack.stripePriceId, quantity: 1 }]
        : [{
            quantity: 1,
            price_data: {
              currency: pack.currency,
              unit_amount: Math.max(50, pack.priceCents || 50),
              product_data: { name: `Stayblz AI ${pack.runs} runs` },
            },
          }],
      metadata: { stayblzUserId: memberId, packId: pack.id, purpose: "ai_credits" },
    },
    { idempotencyKey: opts.idempotencyKey ?? `ai-credits-checkout:${memberId}:${pack.id}:${Date.now()}` },
  );
  return { status: "checkout" as const, checkoutUrl: session.url, checkoutSessionId: session.id };
}

export async function handleAiCreditsStripeEvent(raw: Buffer, signature: string) {
  if (!aiPaidRunsOn()) return { ok: false as const, status: 404 };
  const stripe = aiCreditsStripe();
  const secret = webhookSecret();
  if (!stripe || !secret) return { ok: false as const, status: 400 };
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(raw, signature, secret);
  } catch {
    return { ok: false as const, status: 400 };
  }
  if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object as Stripe.PaymentIntent;
    if (intent.metadata?.purpose !== "ai_credits") return { ok: true as const, ignored: "other" };
    const memberId = String(intent.metadata.stayblzUserId ?? "");
    const packId = String(intent.metadata.packId ?? "");
    if (memberId && packId) {
      const pm = typeof intent.payment_method === "string" ? intent.payment_method : "";
      if (pm) await saveCreditSettings(memberId, { stripe_payment_method_id: pm, stripe_customer_id: typeof intent.customer === "string" ? intent.customer : undefined });
      await grantStripeAiCredits({ memberId, packId, paymentIntentId: intent.id, amountCents: intent.amount ?? null });
    }
  }
  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.metadata?.purpose !== "ai_credits") return { ok: true as const, ignored: "other" };
    const memberId = String(session.metadata.stayblzUserId ?? "");
    const packId = String(session.metadata.packId ?? "");
    const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : "";
    if (memberId && packId && paymentIntentId) {
      await grantStripeAiCredits({ memberId, packId, paymentIntentId, amountCents: session.amount_total ?? null });
    }
  }
  return { ok: true as const };
}
