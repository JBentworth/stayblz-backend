import { supabase } from "./supabase";
import { sendNotice } from "./notify";
import { membershipStanding } from "./registryFilings";
import { featureOn } from "./features";

let timer: ReturnType<typeof setInterval> | null = null;

/** Bell alerts only. Stayblz does not email or text the owner, and it does not pay the registry. */
export async function remindMemberships(today = new Date()) {
  if (!featureOn("registryMemberships")) return 0;
  const { data, error } = await supabase
    .from("registry_memberships")
    .select("id,account_id,registry,expires_on,term,reminded_30_on,reminded_7_on")
    .neq("term", "life");
  if (error || !data) return 0;
  const day = today.toISOString().slice(0, 10);
  let sent = 0;
  for (const row of data) {
    const standing = membershipStanding(row.expires_on, row.term, today);
    const expiresOn = String(row.expires_on ?? "").slice(0, 10);
    if (standing !== "expiring" || !/^\d{4}-\d{2}-\d{2}$/.test(expiresOn)) continue;
    const end = Date.parse(`${expiresOn}T00:00:00Z`);
    const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    const days = Math.round((end - start) / 86400000);
    const which = days <= 7 ? 7 : 30;
    const column = which === 7 ? "reminded_7_on" : "reminded_30_on";
    if (row[column] === day) continue;
    if (which === 30 && days < 8) continue;
    await sendNotice({
      kind: "care",
      to: [row.account_id],
      title: which === 7 ? "Registry membership expires in 7 days" : "Registry membership expires in 30 days",
      body: `Your ${row.registry} membership expires on ${expiresOn}. Renew it with the registry. Stayblz does not take payment for it.`,
      link: "/account/registry-memberships",
      ref: `membership-${which}:${row.id}:${expiresOn}`,
      push: false,
    });
    await supabase.from("registry_memberships").update({ [column]: day }).eq("id", row.id);
    sent += 1;
  }
  return sent;
}

export function startMembershipReminders() {
  if (timer || process.env.NODE_ENV === "test" || !featureOn("registryMemberships")) return false;
  timer = setInterval(() => {
    remindMemberships().catch(() => undefined);
  }, 60 * 60_000);
  timer.unref?.();
  return true;
}
