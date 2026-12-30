import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { readPlan, readPrompt, upsertPrompt } from "./store";
import type { PlanKey } from "./catalog";

/** Finds people who approved the old $19 AI or $49 Barn prices and asks them to pick a plan. Never charges. */
export async function ensureLegacyPrompt(accountId: string) {
  const existing = await readPrompt(accountId);
  if (existing?.confirmed_at || existing?.dismissed_at) return existing;
  const plan = await readPlan(accountId);
  if (plan?.confirmed_at && plan.plan_key !== "free") return existing;

  let suggested: PlanKey | null = null;
  let source = "";
  const ai = await supabase.from("stayblz_ai_consents").select("user_id").eq("user_id", accountId).limit(1);
  if (!ai.error && (ai.data ?? []).length) {
    suggested = "pro";
    source = "stayblz_ai_consent";
  }
  const barn = await supabase.from("paid_feature_consents").select("id,feature_key").eq("user_id", accountId).eq("feature_key", "barn_assistant").is("revoked_at", null).limit(1);
  if (!barn.error && (barn.data ?? []).length) {
    suggested = "barn";
    source = "barn_assistant_consent";
  } else if (barn.error && schemaMissing(barn.error)) {
    /* consent table may be missing in older databases */
  }
  if (!suggested) return existing;
  await upsertPrompt(accountId, suggested, source);
  return readPrompt(accountId);
}
