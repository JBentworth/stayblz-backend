import { supabase } from "../supabase";
import { schemaMissing, warnOnce } from "../schemaGap";
import { planByKey, type PlanKey, type BillingInterval } from "./catalog";

export type PlanStatus = "incomplete" | "trialing" | "active" | "past_due" | "canceled" | "unpaid";

export interface PlanRow {
  account_id: string;
  plan_key: PlanKey;
  interval: BillingInterval;
  status: PlanStatus;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  legacy_source: string | null;
  confirmed_at: string | null;
}

function missing(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  if (schemaMissing(error)) {
    warnOnce("platform-plans-schema", "[plans] migration 202701080006 is not applied");
    return true;
  }
  return false;
}

export async function readPlan(accountId: string): Promise<PlanRow | null> {
  const { data, error } = await supabase.from("platform_plan_subscriptions").select("*").eq("account_id", accountId).maybeSingle();
  if (error) {
    if (missing(error)) return null;
    throw error;
  }
  return (data as PlanRow | null) ?? null;
}

export async function upsertPlan(row: Partial<PlanRow> & { account_id: string; plan_key: PlanKey }) {
  const payload = {
    interval: "month" as BillingInterval,
    status: "active" as PlanStatus,
    cancel_at_period_end: false,
    updated_at: new Date().toISOString(),
    ...row,
  };
  const { error } = await supabase.from("platform_plan_subscriptions").upsert(payload, { onConflict: "account_id" });
  if (error) {
    if (missing(error)) return false;
    throw error;
  }
  return true;
}

export function livePlanKey(row: PlanRow | null): PlanKey {
  if (!row) return "free";
  if (row.status === "canceled" || row.status === "unpaid" || row.status === "incomplete") return "free";
  return planByKey(row.plan_key).key;
}

export async function readPrompt(accountId: string) {
  const { data, error } = await supabase.from("platform_plan_prompts").select("*").eq("account_id", accountId).maybeSingle();
  if (error) {
    if (missing(error)) return null;
    throw error;
  }
  return data as { suggested_plan: PlanKey; source: string; dismissed_at: string | null; confirmed_at: string | null } | null;
}

export async function upsertPrompt(accountId: string, suggested: PlanKey, source: string) {
  const { error } = await supabase.from("platform_plan_prompts").upsert(
    { account_id: accountId, suggested_plan: suggested, source, created_at: new Date().toISOString() },
    { onConflict: "account_id" },
  );
  if (error && !missing(error)) throw error;
}

export async function markPrompt(accountId: string, field: "dismissed_at" | "confirmed_at") {
  const { error } = await supabase
    .from("platform_plan_prompts")
    .update({ [field]: new Date().toISOString() })
    .eq("account_id", accountId);
  if (error && !missing(error)) throw error;
}

export async function claimStripeEvent(eventId: string, eventType: string): Promise<boolean> {
  const { error } = await supabase.from("platform_stripe_events").insert({ event_id: eventId, event_type: eventType, status: "processed" });
  if (!error) return true;
  if (missing(error)) return false;
  if ((error as { code?: string }).code === "23505") return false;
  throw error;
}
