/** Off unless the env value is exactly "on". Production stays on today's consent-only billing until Jason turns these on. */
export function billingPlansOn() {
  return (process.env.BILLING_PLANS_ENABLED ?? "").trim() === "on";
}

export function usageBillingOn() {
  return (process.env.USAGE_BILLING_ENABLED ?? "").trim() === "on";
}

export function paywallsOn() {
  return (process.env.PAYWALLS_ENABLED ?? "").trim() === "on";
}

export function platformBillingLiveAllowed() {
  return (process.env.STRIPE_SECRET_KEY ?? "").startsWith("sk_live_") || (process.env.STRIPE_SECRET_KEY ?? "").startsWith("rk_live_");
}
