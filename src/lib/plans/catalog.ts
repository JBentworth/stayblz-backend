/**
 * Stayblz platform plans and monthly allowances.
 * Change a number here; routes, gates, meters, and the plan picker all read this file.
 *
 * Annual prices are 10 months (about 2 months free).
 * Texting is included in the plan allowance. The old $5/month number fee is not charged
 * while BILLING_PLANS_ENABLED is on, so a barn is not billed twice for texts.
 */

export type PlanKey = "free" | "pro" | "barn" | "association";
export type BillingInterval = "month" | "year";
export type UsageKind = "texts" | "ai" | "video";

export interface PlanAllowances {
  texts: number;
  ai: number;
  videoMinutes: number;
  groupSize: number;
}

export interface PlanDefinition {
  key: PlanKey;
  name: string;
  summary: string;
  monthlyCents: number;
  yearlyCents: number;
  lookupMonthly: string;
  lookupYearly: string | null;
  allowances: PlanAllowances;
  features: string[];
}

export const PLAN_CATALOG: PlanDefinition[] = [
  {
    key: "free",
    name: "Free",
    summary: "Stayblz for one person, with a small Stayblz AI allowance.",
    monthlyCents: 0,
    yearlyCents: 0,
    lookupMonthly: "stayblz_free_monthly",
    lookupYearly: null,
    allowances: { texts: 0, ai: 10, videoMinutes: 0, groupSize: 8 },
    features: ["Stayblz AI drafts within the monthly allowance", "No barn texting"],
  },
  {
    key: "pro",
    name: "Pro",
    summary: "For one owner or trainer who wants Stayblz AI and a few texts.",
    monthlyCents: 1900,
    yearlyCents: 19000,
    lookupMonthly: "stayblz_pro_monthly",
    lookupYearly: "stayblz_pro_yearly",
    allowances: { texts: 50, ai: 100, videoMinutes: 30, groupSize: 25 },
    features: ["100 Stayblz AI drafts a month", "50 texts a month", "30 workout video minutes"],
  },
  {
    key: "barn",
    name: "Barn",
    summary: "For a working barn: Barn Assistant, more texts, and a bigger group.",
    monthlyCents: 4900,
    yearlyCents: 49000,
    lookupMonthly: "stayblz_barn_monthly",
    lookupYearly: "stayblz_barn_yearly",
    allowances: { texts: 300, ai: 500, videoMinutes: 120, groupSize: 80 },
    features: ["Barn Assistant", "500 Stayblz AI drafts a month", "300 texts a month", "Texting included, no separate $5 fee"],
  },
  {
    key: "association",
    name: "Association",
    summary: "For a horsemen's group that needs a large member chat.",
    monthlyCents: 14900,
    yearlyCents: 149000,
    lookupMonthly: "stayblz_association_monthly",
    lookupYearly: "stayblz_association_yearly",
    allowances: { texts: 1000, ai: 1000, videoMinutes: 300, groupSize: 500 },
    features: ["1,000 texts a month", "1,000 Stayblz AI drafts a month", "Groups up to 500 members"],
  },
];

export const OVERAGE = {
  textCents: 5,
  aiCents: 25,
  lookupText: "stayblz_text_overage",
  lookupAi: "stayblz_ai_overage",
  meterTexts: "stayblz_texts",
  meterAi: "stayblz_ai_drafts",
  meterVideo: "stayblz_video_minutes",
} as const;

export const PLAN_FAMILY = "stayblz_platform";

export function planByKey(key: string | null | undefined): PlanDefinition {
  return PLAN_CATALOG.find((plan) => plan.key === key) ?? PLAN_CATALOG[0];
}

export function lookupKeyFor(plan: PlanKey, interval: BillingInterval): string {
  const found = planByKey(plan);
  if (interval === "year") {
    if (!found.lookupYearly) throw new Error("This plan has no yearly price.");
    return found.lookupYearly;
  }
  return found.lookupMonthly;
}

export function priceCents(plan: PlanKey, interval: BillingInterval): number {
  const found = planByKey(plan);
  return interval === "year" ? found.yearlyCents : found.monthlyCents;
}

function envInt(name: string, fallback: number, max: number) {
  const raw = Number(process.env[name] ?? fallback);
  return Number.isInteger(raw) && raw >= 0 && raw <= max ? raw : fallback;
}

/** Hard monthly cap. Defaults to twice the plan allowance, or the allowance when that is 0. */
export function monthlyCap(plan: PlanKey, kind: UsageKind): number {
  const allowances = planByKey(plan).allowances;
  const included = kind === "texts" ? allowances.texts : kind === "ai" ? allowances.ai : allowances.videoMinutes;
  const envName = kind === "texts" ? "USAGE_CAP_TEXTS" : kind === "ai" ? "USAGE_CAP_AI" : "USAGE_CAP_VIDEO_MINUTES";
  const fallback = included === 0 ? 0 : included * 2;
  return envInt(envName, fallback, 1_000_000);
}

export function overageCents(kind: UsageKind): number {
  if (kind === "texts") return envInt("USAGE_OVERAGE_TEXT_CENTS", OVERAGE.textCents, 10_000);
  if (kind === "ai") return envInt("USAGE_OVERAGE_AI_CENTS", OVERAGE.aiCents, 10_000);
  return 0;
}

export function publicCatalog() {
  return {
    family: PLAN_FAMILY,
    overage: { textCents: overageCents("texts"), aiCents: overageCents("ai") },
    plans: PLAN_CATALOG.map((plan) => ({
      key: plan.key,
      name: plan.name,
      summary: plan.summary,
      monthlyCents: plan.monthlyCents,
      yearlyCents: plan.yearlyCents,
      monthlyLabel: moneyLabel(plan.monthlyCents),
      yearlyLabel: plan.yearlyCents ? moneyLabel(plan.yearlyCents) : null,
      yearlyNote: plan.yearlyCents ? "About 2 months free" : null,
      allowances: plan.allowances,
      features: plan.features,
      lookupMonthly: plan.lookupMonthly,
      lookupYearly: plan.lookupYearly,
    })),
  };
}

export function moneyLabel(cents: number) {
  if (cents === 0) return "$0";
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}
