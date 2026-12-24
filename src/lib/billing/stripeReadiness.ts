/**
 * Which Stripe settings are present. Names and modes only: never a key, a secret, or a prefix of one.
 */
export type StripeKeyMode = "missing" | "test" | "live" | "unrecognized";
export type StripeKeyKind = "missing" | "secret" | "restricted" | "unrecognized";

export interface StripeReadiness {
  secretKey: StripeKeyMode;
  secretKeyKind: StripeKeyKind;
  publishableKey: StripeKeyMode;
  webhookSecret: "missing" | "present";
  connectWebhookSecret: "missing" | "present";
}

function keyKind(value: string): StripeKeyKind {
  const text = value.trim();
  if (!text) return "missing";
  if (/^sk_(?:test|live)_/.test(text)) return "secret";
  if (/^rk_(?:test|live)_/.test(text)) return "restricted";
  return "unrecognized";
}

function keyMode(value: string, kind: "secret" | "publishable"): StripeKeyMode {
  const text = value.trim();
  if (!text) return "missing";
  const match = kind === "secret" ? /^(?:sk|rk)_(test|live)_/.exec(text) : /^pk_(test|live)_/.exec(text);
  if (!match) return "unrecognized";
  return match[1] === "live" ? "live" : "test";
}

export function stripeReadiness(env: NodeJS.ProcessEnv = process.env): StripeReadiness {
  return {
    secretKey: keyMode(env.STRIPE_SECRET_KEY ?? "", "secret"),
    secretKeyKind: keyKind(env.STRIPE_SECRET_KEY ?? ""),
    publishableKey: keyMode(env.STRIPE_PUBLISHABLE_KEY ?? "", "publishable"),
    webhookSecret: (env.STRIPE_WEBHOOK_SECRET ?? "").trim() ? "present" : "missing",
    connectWebhookSecret: (env.STRIPE_CONNECT_WEBHOOK_SECRET ?? "").trim() ? "present" : "missing",
  };
}
