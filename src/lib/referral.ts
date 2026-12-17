import { isUuid } from "../middleware/stable";
import { supabase } from "./supabase";

const UTM = /^[A-Za-z0-9._~-]{1,80}$/;
const CAMPAIGN = /^[A-Za-z0-9._~-]{1,120}$/;

/**
 * Optional signup fields from a shared post link. Invalid values are dropped so a bad
 * campaign tag never blocks registration. The database checks the ref again when the
 * account row is created (ensure_account): a private post or an unknown id is not stored.
 * A horse share uses the member's id as ref (`utm_campaign=horse_share`); an invite uses the same member ref.
 */
export async function signupReferral(body: Record<string, unknown>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const take = (key: string, pattern: RegExp, column: string) => {
    const value = body[key];
    if (typeof value === "string" && pattern.test(value)) out[column] = value;
  };
  take("utm_source", UTM, "utm_source");
  take("utm_medium", UTM, "utm_medium");
  take("utm_campaign", CAMPAIGN, "utm_campaign");

  const ref = body.ref;
  if (typeof ref !== "string" || !isUuid(ref)) return out;
  try {
    const [post, account] = await Promise.all([
      supabase.rpc("community_post_is_public", { p_id: ref }),
      supabase.from("accounts").select("id,status").eq("id", ref).eq("status", "active").maybeSingle(),
    ]);
    if (!post.error && post.data === true) {
      out.referral_ref = ref;
      out.referral_kind = "post";
    } else if (!account.error && account.data?.id) {
      out.referral_ref = ref;
      out.referral_kind = "user";
    }
  } catch (error) {
    console.error("[signup] referral lookup skipped:", error instanceof Error ? error.message : "unavailable");
  }
  return out;
}
