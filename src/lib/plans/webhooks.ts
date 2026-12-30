import Stripe from "stripe";
import { WebhookRejected } from "../billing/errors";
import { claimStripeEvent, upsertPlan } from "./store";
import { attachOverageItems } from "./stripeSync";
import { billingPlansOn } from "./flags";
import { PLAN_CATALOG, type PlanKey } from "./catalog";

function planFromLookup(lookup: string | null | undefined): PlanKey | null {
  if (!lookup) return null;
  for (const plan of PLAN_CATALOG) {
    if (plan.lookupMonthly === lookup || plan.lookupYearly === lookup) return plan.key;
  }
  return null;
}

function statusOf(status: string): "incomplete" | "trialing" | "active" | "past_due" | "canceled" | "unpaid" {
  if (status === "trialing" || status === "active" || status === "past_due" || status === "canceled" || status === "unpaid" || status === "incomplete") return status;
  if (status === "incomplete_expired") return "canceled";
  return "incomplete";
}

export function verifyPlanWebhook(rawBody: Buffer, signature: string | undefined) {
  const secret = (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  if (!secret || typeof signature !== "string") throw new WebhookRejected("signature");
  try {
    return Stripe.webhooks.constructEvent(rawBody, signature, secret);
  } catch {
    throw new WebhookRejected("signature");
  }
}

export async function handlePlanStripeEvent(event: Stripe.Event): Promise<{ handled: boolean; note: string }> {
  if (!billingPlansOn()) return { handled: false, note: "plans off" };
  const interesting = new Set([
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
    "invoice.paid",
    "invoice.payment_failed",
  ]);
  if (!interesting.has(event.type)) return { handled: false, note: "ignored" };
  const fresh = await claimStripeEvent(event.id, event.type);
  if (!fresh) return { handled: true, note: "duplicate" };

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object as Stripe.Checkout.Session;
    const accountId = session.metadata?.accountId || session.client_reference_id;
    const plan = (session.metadata?.plan as PlanKey | undefined) ?? planFromLookup(session.metadata?.lookup);
    if (!accountId || !plan) return { handled: true, note: "checkout missing account" };
    await upsertPlan({
      account_id: accountId,
      plan_key: plan,
      interval: session.metadata?.interval === "year" ? "year" : "month",
      status: session.payment_status === "unpaid" ? "incomplete" : "active",
      stripe_customer_id: typeof session.customer === "string" ? session.customer : session.customer?.id ?? null,
      stripe_subscription_id: typeof session.subscription === "string" ? session.subscription : session.subscription?.id ?? null,
      confirmed_at: new Date().toISOString(),
    });
    const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    if (subId) await attachOverageItems(subId).catch(() => undefined);
    return { handled: true, note: "checkout" };
  }

  if (event.type.startsWith("customer.subscription.")) {
    const sub = event.data.object as Stripe.Subscription & { current_period_end?: number };
    const accountId = sub.metadata?.accountId;
    if (!accountId) return { handled: true, note: "subscription missing account" };
    const lookup = sub.items.data[0]?.price?.lookup_key ?? null;
    const plan = (sub.metadata?.plan as PlanKey | undefined) ?? planFromLookup(lookup) ?? "pro";
    const periodEnd = typeof sub.current_period_end === "number" ? sub.current_period_end : null;
    await upsertPlan({
      account_id: accountId,
      plan_key: event.type === "customer.subscription.deleted" ? "free" : plan,
      interval: sub.items.data[0]?.price?.recurring?.interval === "year" ? "year" : "month",
      status: event.type === "customer.subscription.deleted" ? "canceled" : statusOf(sub.status),
      stripe_customer_id: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
      stripe_subscription_id: sub.id,
      stripe_price_id: sub.items.data[0]?.price?.id ?? null,
      current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
      cancel_at_period_end: sub.cancel_at_period_end === true,
    });
    return { handled: true, note: "subscription" };
  }

  if (event.type === "invoice.payment_failed" || event.type === "invoice.paid") {
    const invoice = event.data.object as Stripe.Invoice & {
      subscription?: string | { id: string } | null;
      subscription_details?: { metadata?: { accountId?: string; plan?: string } };
    };
    const accountId = invoice.subscription_details?.metadata?.accountId ?? invoice.metadata?.accountId;
    if (!accountId) return { handled: true, note: "invoice missing account" };
    const rowPlan = (invoice.subscription_details?.metadata?.plan as PlanKey | undefined) ?? "pro";
    await upsertPlan({
      account_id: accountId,
      plan_key: rowPlan,
      status: event.type === "invoice.paid" ? "active" : "past_due",
      stripe_customer_id: typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id ?? null,
      stripe_subscription_id: typeof invoice.subscription === "string" ? invoice.subscription : invoice.subscription?.id ?? null,
    });
    return { handled: true, note: event.type };
  }

  return { handled: true, note: "noop" };
}
