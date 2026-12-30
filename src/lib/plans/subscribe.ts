import { BillingError } from "../billing/errors";
import { ensureCustomer } from "../billing/engine";
import { billingPlansOn } from "./flags";
import { lookupKeyFor, planByKey, priceCents, publicCatalog, type BillingInterval, type PlanKey } from "./catalog";
import { livePlanKey, markPrompt, readPlan, upsertPlan } from "./store";
import { changeSubscriptionPlan, overagePriceIds, planStripe, priceIdFor } from "./stripeSync";
import { usageSnapshot } from "./usage";
import { ensureLegacyPrompt } from "./legacy";

function siteOrigin() {
  return (process.env.AUTH_SITE_URL || process.env.FRONTEND_URL || "https://stayblz-app.com").split(",")[0].replace(/\/$/, "");
}

export async function planStatus(accountId: string) {
  const row = await readPlan(accountId);
  const prompt = billingPlansOn() ? await ensureLegacyPrompt(accountId) : null;
  const usage = await usageSnapshot(accountId);
  return {
    enabled: billingPlansOn(),
    catalog: publicCatalog(),
    plan: livePlanKey(row),
    interval: row?.interval ?? "month",
    status: row?.status ?? "active",
    cancelAtPeriodEnd: row?.cancel_at_period_end ?? false,
    currentPeriodEnd: row?.current_period_end ?? null,
    needsPlanConfirm: !!(prompt && !prompt.confirmed_at && !prompt.dismissed_at),
    suggestedPlan: prompt?.suggested_plan ?? null,
    usage,
  };
}

export async function startCheckout(opts: {
  accountId: string;
  email?: string | null;
  name?: string | null;
  plan: PlanKey;
  interval: BillingInterval;
  confirmLegacy?: boolean;
}) {
  if (!billingPlansOn()) throw new BillingError(404, "plans_off", "Stayblz plans are not open yet.");
  const plan = planByKey(opts.plan);
  if (plan.key === "free") {
    await upsertPlan({ account_id: opts.accountId, plan_key: "free", interval: "month", status: "active", confirmed_at: new Date().toISOString() });
    await markPrompt(opts.accountId, "confirmed_at");
    return { free: true, url: null as string | null };
  }
  if (!opts.confirmLegacy) {
    const prompt = await ensureLegacyPrompt(opts.accountId);
    if (prompt && !prompt.confirmed_at && !prompt.dismissed_at) {
      throw new BillingError(409, "confirm_plan", "Confirm the plan you want before Stayblz starts a paid subscription.");
    }
  }
  const stripe = planStripe();
  if (!stripe) throw new BillingError(503, "billing_unavailable", "Card billing isn't ready yet.");
  const existing = await readPlan(opts.accountId);
  if (existing?.stripe_subscription_id && existing.status !== "canceled" && existing.status !== "incomplete") {
    try {
      await changeSubscriptionPlan(existing.stripe_subscription_id, plan.key, opts.interval);
    } catch {
      throw new BillingError(503, "billing_unavailable", "The plan couldn't be changed. Try Manage plan.");
    }
    await upsertPlan({
      account_id: opts.accountId,
      plan_key: plan.key,
      interval: opts.interval,
      status: "active",
      confirmed_at: new Date().toISOString(),
    });
    return { free: false, url: null as string | null, changed: true, amountCents: priceCents(plan.key, opts.interval) };
  }
  const customerRef = await ensureCustomer({ id: opts.accountId, email: opts.email, displayName: opts.name });
  const priceId = await priceIdFor(plan.key, opts.interval);
  if (!priceId) throw new BillingError(503, "price_missing", "This plan isn't in Stripe yet. Ask Stayblz to create the test prices.");
  const overage = await overagePriceIds();
  const lineItems = [{ price: priceId, quantity: 1 }, ...(overage.text ? [{ price: overage.text }] : []), ...(overage.ai ? [{ price: overage.ai }] : [])];
  const origin = siteOrigin();
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerRef,
    line_items: lineItems,
    success_url: `${origin}/billing/plans?checkout=success`,
    cancel_url: `${origin}/billing/plans?checkout=cancel`,
    client_reference_id: opts.accountId,
    metadata: { accountId: opts.accountId, plan: plan.key, interval: opts.interval, lookup: lookupKeyFor(plan.key, opts.interval) },
    subscription_data: { metadata: { accountId: opts.accountId, plan: plan.key } },
    integration_identifier: `stayblzplans${Math.random().toString(36).slice(2, 10)}`,
  });
  await upsertPlan({
    account_id: opts.accountId,
    plan_key: plan.key,
    interval: opts.interval,
    status: "incomplete",
    stripe_customer_id: customerRef,
    confirmed_at: new Date().toISOString(),
  });
  await markPrompt(opts.accountId, "confirmed_at");
  return { free: false, url: session.url, sessionId: session.id, amountCents: priceCents(plan.key, opts.interval) };
}

export async function openPortal(accountId: string, email?: string | null, name?: string | null) {
  if (!billingPlansOn()) throw new BillingError(404, "plans_off", "Stayblz plans are not open yet.");
  const stripe = planStripe();
  if (!stripe) throw new BillingError(503, "billing_unavailable", "Card billing isn't ready yet.");
  const customerRef = await ensureCustomer({ id: accountId, email, displayName: name });
  const portal = await stripe.billingPortal.sessions.create({
    customer: customerRef,
    return_url: `${siteOrigin()}/billing/plans`,
  });
  return { url: portal.url };
}
