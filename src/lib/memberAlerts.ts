import { supabase } from "./supabase";
import { bumpPeople } from "./chatLive";
import { deliver, pushConfig, type Target } from "./push";
import { isUuid } from "../middleware/stable";
import { queueNewMemberJoin } from "./newMemberNotifications";

/**
 * "New member joined" alerts for admins and superadmins (chat_alerts kind "member", SQL member_joined_alert in
 * 202611300001_member_joined_alerts.sql). Called when a sign-up is confirmed (routes/auth.ts /confirm). Worded and
 * de-duplicated by SQL (once per account, only accounts made in the last 14 days), pushed like horse alerts.
 * Fire and forget, in order; never throws.
 */
interface SavedAlert {
  id: string;
  userId: string;
  title: string | null;
  body: string;
  link: string | null;
}
interface NotifyResult {
  alerts?: SavedAlert[];
  targets?: (Target & { alertId: string })[];
}

async function send(accountId: string) {
  try {
    const { data, error } = await supabase.rpc("member_joined_alert", { p_account: accountId });
    if (error || !data) return 0;
    const result = data as NotifyResult;
    const alerts = result.alerts ?? [];
    // Open apps update their bell at once (the unread long-poll wakes up).
    bumpPeople(alerts.map((a) => a.userId));
    const targets = result.targets ?? [];
    if (alerts.length && targets.length && pushConfig()) {
      const byId = new Map(alerts.map((a) => [a.id, a]));
      const devices = new Map<string, Target & { alertId: string }>();
      for (const t of targets) if (byId.has(t.alertId)) devices.set(t.endpoint, t);
      await deliver([...devices.values()], (t) => {
        const a = byId.get((t as Target & { alertId: string }).alertId)!;
        return { kind: "racing", alert: "member", alertId: a.id, tag: `member-${accountId}`, url: a.link ?? "/community", title: a.title ?? "New member", body: a.body };
      });
    }
    return alerts.length;
  } catch {
    return 0;
  }
}

let pending: Promise<unknown> = Promise.resolve();

/** Tell the admins that this account just joined (safe to call more than once: SQL sends it once). */
export function memberJoined(accountId: string) {
  if (!isUuid(accountId)) return;
  pending = pending.then(() => send(accountId)).then(() => queueNewMemberJoin(accountId));
}
/** Resolves when every queued alert has been handled (tests). */
export function memberAlertsSettled() {
  return pending;
}
