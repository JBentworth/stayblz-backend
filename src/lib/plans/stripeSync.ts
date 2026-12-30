import Stripe from "stripe";
import { OVERAGE, PLAN_CATALOG, lookupKeyFor, type BillingInterval, type PlanKey, type UsageKind } from "./catalog";
import { billingPlansOn } from "./flags";

const API_VERSION = "2026-11-18.endive";

export type PlanStripe = Pick<Stripe, "products" | "prices" | "checkout" | "billingPortal" | "customers" | "subscriptions" | "billing"> & {
  applePayDomains?: Stripe["applePayDomains"];
  billing?: Stripe["billing"];
};

let injected: PlanStripe | null = null;
export function usePlanStripe(client: PlanStripe | null) {
  injected = client;
}

export function planStripe(): PlanStripe | null {
  if (injected) return injected;
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  if (!key || process.env.NODE_ENV === "test") return null;
  if (key.startsWith("sk_live_") || key.startsWith("rk_live_")) {
    // Live charging stays off until Jason runs the live script and turns the flags on.
    if (!billingPlansOn()) return null;
  }
  return new Stripe(key, { apiVersion: API_VERSION, maxNetworkRetries: 2, timeout: 30_000 });
}

function refuseLiveUnlessConfirmed(live: boolean, confirmLive: boolean) {
  if (live && !confirmLive) {
    throw new Error("Refusing to create live Stripe products. Re-run with --live --confirm-live after Jason asks.");
  }
}

export async function ensurePlanCatalog(opts: { confirmLive?: boolean } = {}) {
  const stripe = planStripe();
  if (!stripe) throw new Error("Stripe is not configured for plan catalog setup.");
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  const live = key.includes("_live_");
  refuseLiveUnlessConfirmed(live, opts.confirmLive === true);

  const meters = await ensureMeters(stripe);
  const created: { lookup: string; priceId: string; productId: string }[] = [];

  for (const plan of PLAN_CATALOG) {
    const product = await ensureProduct(stripe, {
      name: `Stayblz ${plan.name}`,
      lookup: `stayblz_plan_${plan.key}`,
      metadata: { plan: plan.key },
    });
    created.push(await ensurePrice(stripe, product.id, plan.lookupMonthly, plan.monthlyCents, "month"));
    if (plan.lookupYearly) created.push(await ensurePrice(stripe, product.id, plan.lookupYearly, plan.yearlyCents, "year"));
  }

  const overageProduct = await ensureProduct(stripe, { name: "Stayblz usage overage", lookup: "stayblz_usage_overage", metadata: { kind: "overage" } });
  created.push(await ensureMeteredPrice(stripe, overageProduct.id, OVERAGE.lookupText, OVERAGE.textCents, meters.texts));
  created.push(await ensureMeteredPrice(stripe, overageProduct.id, OVERAGE.lookupAi, OVERAGE.aiCents, meters.ai));
  return { live, created, meters };
}

async function ensureMeters(stripe: PlanStripe) {
  const billing = stripe.billing;
  if (!billing?.meters) return { texts: "", ai: "", video: "" };
  const texts = await ensureMeter(billing, OVERAGE.meterTexts, "Stayblz texts");
  const ai = await ensureMeter(billing, OVERAGE.meterAi, "Stayblz AI drafts");
  const video = await ensureMeter(billing, OVERAGE.meterVideo, "Stayblz video minutes");
  return { texts, ai, video };
}

async function ensureMeter(billing: Stripe["billing"], eventName: string, displayName: string) {
  const listed = await billing.meters.list({ limit: 100 });
  const found = listed.data.find((meter) => meter.event_name === eventName && meter.status === "active");
  if (found) return found.id;
  const created = await billing.meters.create({
    display_name: displayName,
    event_name: eventName,
    default_aggregation: { formula: "sum" },
    customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" },
    value_settings: { event_payload_key: "value" },
  });
  return created.id;
}

async function ensureProduct(stripe: PlanStripe, input: { name: string; lookup: string; metadata: Record<string, string> }) {
  const listed = await stripe.products.list({ limit: 100, active: true });
  const found = listed.data.find((product) => product.metadata?.lookup_key === input.lookup);
  if (found) return found;
  return stripe.products.create({
    name: input.name,
    metadata: { ...input.metadata, lookup_key: input.lookup },
  });
}

async function ensurePrice(stripe: PlanStripe, productId: string, lookup: string, cents: number, interval: "month" | "year") {
  const existing = await stripe.prices.list({ lookup_keys: [lookup], limit: 1 });
  if (existing.data[0]) return { lookup, priceId: existing.data[0].id, productId };
  const price = await stripe.prices.create({
    product: productId,
    currency: "usd",
    unit_amount: cents,
    recurring: { interval },
    lookup_key: lookup,
    nickname: lookup,
  });
  return { lookup, priceId: price.id, productId };
}

async function ensureMeteredPrice(stripe: PlanStripe, productId: string, lookup: string, cents: number, meterId: string) {
  const existing = await stripe.prices.list({ lookup_keys: [lookup], limit: 1 });
  if (existing.data[0]) return { lookup, priceId: existing.data[0].id, productId };
  const price = await stripe.prices.create({
    product: productId,
    currency: "usd",
    unit_amount: cents,
    recurring: meterId ? { interval: "month", usage_type: "metered", meter: meterId } : { interval: "month", usage_type: "metered" },
    lookup_key: lookup,
    nickname: lookup,
  });
  return { lookup, priceId: price.id, productId };
}

export async function priceIdFor(plan: PlanKey, interval: BillingInterval) {
  const stripe = planStripe();
  if (!stripe) return null;
  const lookup = lookupKeyFor(plan, interval);
  const found = await stripe.prices.list({ lookup_keys: [lookup], limit: 1 });
  return found.data[0]?.id ?? null;
}

export async function overagePriceIds() {
  const stripe = planStripe();
  if (!stripe) return { text: null as string | null, ai: null as string | null };
  const [text, ai] = await Promise.all([
    stripe.prices.list({ lookup_keys: [OVERAGE.lookupText], limit: 1 }),
    stripe.prices.list({ lookup_keys: [OVERAGE.lookupAi], limit: 1 }),
  ]);
  return { text: text.data[0]?.id ?? null, ai: ai.data[0]?.id ?? null };
}

export async function attachOverageItems(subscriptionId: string) {
  const stripe = planStripe();
  if (!stripe) return;
  const prices = await overagePriceIds();
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const have = new Set(sub.items.data.map((item) => item.price.id));
  const missing = [prices.text, prices.ai].filter((id): id is string => !!id && !have.has(id));
  if (!missing.length) return;
  await stripe.subscriptions.update(subscriptionId, {
    items: [
      ...sub.items.data.map((item) => ({ id: item.id })),
      ...missing.map((price) => ({ price })),
    ],
    proration_behavior: "none",
  });
}

export async function changeSubscriptionPlan(subscriptionId: string, plan: PlanKey, interval: BillingInterval) {
  const stripe = planStripe();
  if (!stripe) throw new Error("Stripe is not configured.");
  const priceId = await priceIdFor(plan, interval);
  if (!priceId) throw new Error("This plan isn't in Stripe yet.");
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const base = sub.items.data.find((item) => item.price.recurring?.usage_type !== "metered") ?? sub.items.data[0];
  if (!base) throw new Error("This subscription has no plan price.");
  await stripe.subscriptions.update(subscriptionId, {
    items: [{ id: base.id, price: priceId }],
    proration_behavior: "create_prorations",
    metadata: { ...sub.metadata, plan },
  });
  await attachOverageItems(subscriptionId);
}

export async function reportMeterEvent(opts: { customerId: string; kind: UsageKind; quantity: number; idempotencyKey: string }) {
  const stripe = planStripe();
  if (!stripe?.billing?.meterEvents) return;
  const eventName = opts.kind === "texts" ? OVERAGE.meterTexts : opts.kind === "ai" ? OVERAGE.meterAi : OVERAGE.meterVideo;
  await stripe.billing.meterEvents.create(
    {
      event_name: eventName,
      payload: { stripe_customer_id: opts.customerId, value: String(opts.quantity) },
    },
    { idempotencyKey: `stayblz-meter-${opts.idempotencyKey}`.slice(0, 255) },
  );
}

export async function registerApplePayDomain(domain = "stayblz-app.com") {
  const stripe = planStripe();
  if (!stripe?.applePayDomains) throw new Error("Stripe is not configured.");
  const listed = await stripe.applePayDomains.list({ limit: 100 });
  const found = listed.data.find((row) => row.domain_name === domain);
  if (found) return found;
  return stripe.applePayDomains.create({ domain_name: domain });
}
