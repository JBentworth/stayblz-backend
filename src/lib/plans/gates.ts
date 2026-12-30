import { BillingError } from "../billing/errors";
import { paywallsOn } from "./flags";
import { livePlanKey, readPlan } from "./store";
import { planByKey, type PlanKey } from "./catalog";

const RANK: Record<PlanKey, number> = { free: 0, pro: 1, barn: 2, association: 3 };

export async function requirePlan(accountId: string, minimum: PlanKey, feature: string) {
  if (!paywallsOn()) return;
  const key = livePlanKey(await readPlan(accountId));
  if (RANK[key] >= RANK[minimum]) return;
  throw new BillingError(402, "PLAN_REQUIRED", `${feature} needs the ${planByKey(minimum).name} plan.`, {
    plan: key,
    needed: minimum,
    upgradePath: "/billing/plans",
  });
}

export async function requireGroupSize(accountId: string, nextSize: number) {
  if (!paywallsOn()) return;
  const key = livePlanKey(await readPlan(accountId));
  const allowed = planByKey(key).allowances.groupSize;
  if (nextSize <= allowed) return;
  throw new BillingError(402, "PLAN_REQUIRED", `This plan allows groups of up to ${allowed} people. Upgrade to add more.`, {
    plan: key,
    allowed,
    upgradePath: "/billing/plans",
  });
}
