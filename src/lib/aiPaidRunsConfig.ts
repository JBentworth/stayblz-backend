/**
 * Paid Stayblz AI runs. Off unless FEATURE_AI_PAID_RUNS is exactly "on".
 * Pack prices are placeholders until a cost audit sets the real amounts.
 */

export const AI_PAID_RUNS_FLAG = "FEATURE_AI_PAID_RUNS";

/** Included runs per plan each billing month. Env STAYBLZ_AI_INCLUDED_CREDITS still overrides stayblz_ai. */
export const AI_PLAN_INCLUDED_RUNS = {
  stayblz_ai: 100,
  complimentary: 100,
} as const;

export type AiPlanId = keyof typeof AI_PLAN_INCLUDED_RUNS;

/**
 * Run weights. Live-search research costs more. Built-in how-tos cost nothing.
 * Change weights here only.
 */
export const AI_RUN_WEIGHTS = {
  race_briefing: 3,
  stakes: 3,
  web_grounded_chat: 3,
  simple: 1,
  howto: 1,
  builtin_howto: 0,
  barn_copilot: 1,
  sale_hip_analyze: 1,
  stallion_match: 1,
  invoice_draft: 1,
  listing_writer: 1,
  claiming_value: 1,
  global_assistant: 1,
} as const;

export type AiRunWeightKey = keyof typeof AI_RUN_WEIGHTS;

export type AiCreditPack = {
  id: string;
  runs: number;
  /** TBD: placeholder until the cost audit. Not a live Stayblz price. */
  priceCents: number;
  priceTbd: true;
  currency: "usd";
  stripePriceId: string;
  appleProductId: string;
};

function envText(name: string) {
  return (process.env[name] ?? "").trim();
}

function envWhole(name: string, fallback: number, max: number) {
  const text = envText(name);
  if (!/^\d+$/.test(text)) return fallback;
  const value = Number(text);
  return value <= max ? value : fallback;
}

/** Off unless the value is exactly "on". */
export function aiPaidRunsOn() {
  return envText(AI_PAID_RUNS_FLAG) === "on";
}

export function aiPlanIncludedRuns(plan: AiPlanId = "stayblz_ai") {
  if (plan === "stayblz_ai") {
    const override = envText("STAYBLZ_AI_INCLUDED_CREDITS");
    if (/^\d+$/.test(override)) {
      const value = Number(override);
      if (value <= 100_000) return value;
    }
  }
  return AI_PLAN_INCLUDED_RUNS[plan];
}

export function aiRunWeight(key: string) {
  if (key in AI_RUN_WEIGHTS) return AI_RUN_WEIGHTS[key as AiRunWeightKey];
  return AI_RUN_WEIGHTS.simple;
}

export function aiCreditPacks(): AiCreditPack[] {
  return [
    {
      id: "runs_100",
      runs: 100,
      priceCents: envWhole("AI_CREDIT_PACK_100_PRICE_CENTS", 0, 1_000_000),
      priceTbd: true,
      currency: "usd",
      stripePriceId: envText("AI_CREDIT_PACK_100_STRIPE_PRICE_ID") || "price_TBD_ai_runs_100",
      appleProductId: envText("AI_CREDIT_PACK_100_APPLE_PRODUCT_ID") || "com.stayblz.app.ai.runs100",
    },
    {
      id: "runs_300",
      runs: 300,
      priceCents: envWhole("AI_CREDIT_PACK_300_PRICE_CENTS", 0, 1_000_000),
      priceTbd: true,
      currency: "usd",
      stripePriceId: envText("AI_CREDIT_PACK_300_STRIPE_PRICE_ID") || "price_TBD_ai_runs_300",
      appleProductId: envText("AI_CREDIT_PACK_300_APPLE_PRODUCT_ID") || "com.stayblz.app.ai.runs300",
    },
    {
      id: "runs_1000",
      runs: 1000,
      priceCents: envWhole("AI_CREDIT_PACK_1000_PRICE_CENTS", 0, 1_000_000),
      priceTbd: true,
      currency: "usd",
      stripePriceId: envText("AI_CREDIT_PACK_1000_STRIPE_PRICE_ID") || "price_TBD_ai_runs_1000",
      appleProductId: envText("AI_CREDIT_PACK_1000_APPLE_PRODUCT_ID") || "com.stayblz.app.ai.runs1000",
    },
  ];
}

export function aiCreditPackById(packId: string) {
  return aiCreditPacks().find((pack) => pack.id === packId) ?? null;
}

export function aiCreditPackByAppleProductId(productId: string) {
  return aiCreditPacks().find((pack) => pack.appleProductId === productId) ?? null;
}

export function aiCreditPacksPublic() {
  return aiCreditPacks().map(({ id, runs, priceCents, currency, stripePriceId, appleProductId }) => ({
    id,
    runs,
    priceCents,
    currency,
    stripePriceId,
    appleProductId,
  }));
}

/** Debounce between auto-refill attempts for one member. */
export function aiAutoRefillDebounceMs() {
  return envWhole("AI_CREDIT_AUTO_REFILL_DEBOUNCE_MS", 60_000, 3_600_000);
}

/** Default monthly auto-refill spend cap per member, in cents. TBD with pack prices. */
export function aiAutoRefillMonthlyCapCents() {
  return envWhole("AI_CREDIT_AUTO_REFILL_MONTHLY_CAP_CENTS", 0, 100_000_000);
}

/** Estimated Stayblz cost of one weighted run, used only by the global spend guard. */
export function aiRunCostCents() {
  return envWhole("AI_CREDIT_RUN_COST_CENTS", 25, 100_000);
}

export function aiGlobalDailySpendCapCents() {
  return envWhole("AI_GLOBAL_DAILY_SPEND_CENTS", 50_000, 100_000_000);
}

export function aiGlobalMonthlySpendCapCents() {
  return envWhole("AI_GLOBAL_MONTHLY_SPEND_CENTS", 500_000, 1_000_000_000);
}

export function appleCreditsBundleId() {
  return envText("APPLE_AI_CREDITS_BUNDLE_ID") || envText("APPLE_BUNDLE_ID") || "com.stayblz.app";
}

export function appleCreditsIssuerId() {
  return envText("APPLE_AI_CREDITS_ISSUER_ID") || envText("APPLE_IAP_ISSUER_ID");
}

export function appleCreditsKeyId() {
  return envText("APPLE_AI_CREDITS_KEY_ID") || envText("APPLE_IAP_KEY_ID");
}

export function appleCreditsPrivateKey() {
  return (process.env.APPLE_AI_CREDITS_PRIVATE_KEY || process.env.APPLE_IAP_PRIVATE_KEY || "").replace(/\\n/g, "\n").trim();
}
