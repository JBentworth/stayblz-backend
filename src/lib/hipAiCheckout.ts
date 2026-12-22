import { hipAiStripe, hipAiStripeLiveRefused, hipAiStripeSettings } from "./hipAiStripe";
import {
  fulfillHipAiCheckout,
  hipAiCard,
  hipAiCheckout,
  hipAiPrices,
  noteHipAiEvent,
  rememberHipAiCard,
  rememberHipAiCheckout,
  forgetHipAiCard,
} from "./hipAiPaywall";

function refuseLive() {
  if (hipAiStripeLiveRefused()) return { ok: false as const, status: 503, error: "Hip analysis checkout stays in Stripe test mode." };
  if (!hipAiStripe()) return { ok: false as const, status: 503, error: "Stripe test keys are not set for hip analysis checkout." };
  return null;
}

async function customerFor(userId: string) {
  const stripe = hipAiStripe();
  if (!stripe) throw new Error("stripe");
  const saved = hipAiCard(userId);
  if (saved?.customerId) return saved.customerId;
  const customer = await stripe.customers.create({ metadata: { stayblzUserId: userId, purpose: "hip_ai" } });
  rememberHipAiCard(userId, {
    customerId: customer.id,
    paymentMethodId: saved?.paymentMethodId ?? "",
    brand: saved?.brand ?? "",
    last4: saved?.last4 ?? "",
    wallet: saved?.wallet ?? "",
    savedWhere: saved?.savedWhere ?? "",
  });
  return customer.id;
}

export async function startHipAiCheckout(userId: string, kind: "pack" | "month_pass") {
  const blocked = refuseLive();
  if (blocked) return blocked;
  const stripe = hipAiStripe()!;
  const settings = hipAiStripeSettings()!;
  const prices = await hipAiPrices();
  const amount = kind === "pack" ? prices.packPriceCents : prices.monthPassCents;
  const customer = await customerFor(userId);
  const intent = await stripe.paymentIntents.create({
    amount,
    currency: "usd",
    customer,
    automatic_payment_methods: { enabled: true },
    setup_future_usage: "off_session",
    metadata: { stayblzUserId: userId, kind, purpose: "hip_ai" },
  });
  rememberHipAiCheckout(intent.id, { userId, kind, amountCents: amount, status: "open" });
  await noteHipAiEvent(userId, "purchase_started", kind, kind, amount);
  return {
    ok: true as const,
    clientSecret: intent.client_secret,
    publishableKey: settings.publishableKey,
    paymentIntentId: intent.id,
    amountCents: amount,
    kind,
    testMode: true,
  };
}

export async function startHipAiSetup(userId: string) {
  const blocked = refuseLive();
  if (blocked) return blocked;
  const stripe = hipAiStripe()!;
  const settings = hipAiStripeSettings()!;
  const customer = await customerFor(userId);
  const setup = await stripe.setupIntents.create({
    customer,
    automatic_payment_methods: { enabled: true },
    usage: "off_session",
    metadata: { stayblzUserId: userId, purpose: "hip_ai" },
  });
  rememberHipAiCheckout(setup.id, { userId, kind: "setup", amountCents: 0, status: "open" });
  return { ok: true as const, clientSecret: setup.client_secret, publishableKey: settings.publishableKey, setupIntentId: setup.id, testMode: true };
}

async function rememberMethod(userId: string, paymentMethodId: string, savedWhere: string) {
  const stripe = hipAiStripe();
  if (!stripe) return;
  const method = await stripe.paymentMethods.retrieve(paymentMethodId);
  const wallet = method.card?.wallet?.type === "apple_pay" || method.card?.wallet?.type === "google_pay" ? method.card.wallet.type : "card";
  const customerId = typeof method.customer === "string" ? method.customer : hipAiCard(userId)?.customerId ?? "";
  rememberHipAiCard(userId, {
    customerId,
    paymentMethodId: method.id,
    brand: method.card?.brand ?? "card",
    last4: method.card?.last4 ?? "",
    wallet,
    savedWhere,
  });
  await noteHipAiEvent(userId, "card_saved", savedWhere, "card", 0);
}

export async function confirmHipAiCheckout(userId: string, stripeRef: string, savedWhere = "wall") {
  const blocked = refuseLive();
  if (blocked) return blocked;
  const stripe = hipAiStripe()!;
  const row = hipAiCheckout(stripeRef);
  if (!row || row.userId !== userId) return { ok: false as const, status: 404, error: "That checkout is not on file." };
  if (stripeRef.startsWith("seti_")) {
    const setup = await stripe.setupIntents.retrieve(stripeRef);
    if (setup.status !== "succeeded" || typeof setup.payment_method !== "string") {
      return { ok: false as const, status: 409, error: "The card is not saved yet." };
    }
    await rememberMethod(userId, setup.payment_method, savedWhere);
    row.status = "fulfilled";
    return { ok: true as const, saved: true };
  }
  const intent = await stripe.paymentIntents.retrieve(stripeRef);
  if (intent.status === "requires_action" || intent.status === "requires_confirmation") {
    return { ok: false as const, status: 402, error: "Confirm this payment.", code: "requires_action", clientSecret: intent.client_secret };
  }
  if (intent.status !== "succeeded") return { ok: false as const, status: 402, error: "The payment did not go through." };
  if (typeof intent.payment_method === "string") await rememberMethod(userId, intent.payment_method, savedWhere);
  const fulfilled = await fulfillHipAiCheckout(stripeRef);
  return { ok: true as const, fulfilled };
}

export async function approveHipAiSavedCard(userId: string, kind: "pack" | "month_pass") {
  const blocked = refuseLive();
  if (blocked) return blocked;
  const card = hipAiCard(userId);
  if (!card?.paymentMethodId || !card.customerId) return { ok: false as const, status: 409, error: "Save a card first." };
  const stripe = hipAiStripe()!;
  const prices = await hipAiPrices();
  const amount = kind === "pack" ? prices.packPriceCents : prices.monthPassCents;
  const intent = await stripe.paymentIntents.create({
    amount,
    currency: "usd",
    customer: card.customerId,
    payment_method: card.paymentMethodId,
    off_session: true,
    confirm: true,
    metadata: { stayblzUserId: userId, kind, purpose: "hip_ai" },
  });
  rememberHipAiCheckout(intent.id, { userId, kind, amountCents: amount, status: "open" });
  await noteHipAiEvent(userId, "purchase_started", kind, kind, amount);
  if (intent.status === "requires_action") {
    return { ok: false as const, status: 402, code: "requires_action", clientSecret: intent.client_secret, paymentIntentId: intent.id, error: "Confirm this payment." };
  }
  if (intent.status !== "succeeded") return { ok: false as const, status: 402, error: "The saved card could not be charged." };
  await fulfillHipAiCheckout(intent.id);
  return { ok: true as const, paymentIntentId: intent.id, amountCents: amount };
}

export async function removeHipAiCard(userId: string) {
  const card = hipAiCard(userId);
  const stripe = hipAiStripe();
  if (card?.paymentMethodId && stripe) await stripe.paymentMethods.detach(card.paymentMethodId).catch(() => undefined);
  forgetHipAiCard(userId);
  return { ok: true as const };
}

export async function handleHipAiStripeEvent(raw: Buffer, signature: string) {
  const settings = hipAiStripeSettings();
  const stripe = hipAiStripe();
  if (!settings || !stripe || hipAiStripeLiveRefused()) return { ok: false as const, status: 400 };
  if (!settings.webhookSecret) return { ok: false as const, status: 400 };
  let event;
  try {
    event = stripe.webhooks.constructEvent(raw, signature, settings.webhookSecret);
  } catch {
    return { ok: false as const, status: 400 };
  }
  if (event.livemode) return { ok: true as const, ignored: "live" };
  if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object;
    if (intent.metadata?.purpose !== "hip_ai") return { ok: true as const, ignored: "other" };
    const userId = intent.metadata.stayblzUserId;
    if (userId && typeof intent.payment_method === "string") await rememberMethod(userId, intent.payment_method, "wall");
    await fulfillHipAiCheckout(intent.id);
  }
  if (event.type === "setup_intent.succeeded") {
    const setup = event.data.object;
    const userId = setup.metadata?.stayblzUserId;
    if (userId && typeof setup.payment_method === "string") await rememberMethod(userId, setup.payment_method, "settings");
  }
  return { ok: true as const };
}
