import { createHash } from "node:crypto";
import { supabase } from "./supabase";
import { barnInviteUrl, INVITE_TOKEN_RE, invitesByEmailOn } from "./invitesByEmail";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function previewBarnInvite(token: unknown) {
  if (!invitesByEmailOn()) return { valid: false as const };
  if (typeof token !== "string" || !INVITE_TOKEN_RE.test(token)) return { valid: false as const };
  const { data } = await supabase
    .from("stable_invitations")
    .select("stable_id,role,invited_by,expires_at,accepted_at")
    .eq("token_hash", hashToken(token))
    .maybeSingle();
  if (!data || data.accepted_at || Date.parse(data.expires_at as string) <= Date.now()) return { valid: false as const };
  const [{ data: stable }, { data: inviter }, { data: membership }] = await Promise.all([
    supabase.from("member_stables").select("id,name").eq("id", data.stable_id).maybeSingle(),
    supabase.from("accounts").select("first_name,last_name").eq("id", data.invited_by).maybeSingle(),
    supabase.from("stable_memberships").select("role").eq("stable_id", data.stable_id).eq("user_id", data.invited_by).maybeSingle(),
  ]);
  if (!stable || !membership || !["owner", "manager"].includes(membership.role) || (data.role === "manager" && membership.role !== "owner"))
    return { valid: false as const };
  const invitedBy = `${inviter?.first_name ?? ""} ${inviter?.last_name ?? ""}`.trim() || "A Stayblz member";
  return {
    valid: true as const,
    barn: { id: stable.id, name: stable.name },
    invitedBy,
    role: data.role,
    cta: "Join this barn",
    joinUrl: barnInviteUrl(token),
  };
}
