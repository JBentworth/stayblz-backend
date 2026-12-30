/**
 * Due repro_reminders: notify barn staff through notify() (bell + Web Push).
 * Missing tables skip quietly. REPRO_REMINDERS=off turns the job off.
 */
import { supabase } from "./supabase";
import { notify, notifySettled } from "./notify";
import { schemaMissing, warnOnce } from "./schemaGap";
import { fanOutRecipientChannels, type DeliveryRecipient } from "./reproAlertDelivery";
import { foalingAlertPeople } from "./reproFoalingAlerts";
import { recipFoalingAlertsOn } from "./features";
import { withoutDeletedPregnancyReminders } from "./reproPregnancy";

type ReminderRow = {
  id: string;
  stable_id: string;
  member_horse_id: string;
  pregnancy_id: string | null;
  reminder_type: string;
  title: string;
  due_at: string;
  notes: string;
};

export async function runReproReminders(now = Date.now()): Promise<number> {
  const { data, error } = await supabase
    .from("repro_reminders")
    .select("id,stable_id,member_horse_id,pregnancy_id,reminder_type,title,due_at,notes")
    .eq("status", "pending")
    .lte("due_at", new Date(now).toISOString())
    .order("due_at", { ascending: true })
    .limit(200);
  if (error) {
    if (schemaMissing(error)) {
      warnOnce("repro-reminders", "[repro] reminder tables are not on this database yet.");
      return 0;
    }
    return 0;
  }
  const rows = await withoutDeletedPregnancyReminders((data ?? []) as ReminderRow[]);
  if (!rows.length) return 0;
  const stableIds = [...new Set(rows.map((row) => row.stable_id))];
  const { data: members } = await supabase
    .from("stable_memberships")
    .select("stable_id,user_id")
    .in("stable_id", stableIds);
  const byStable = new Map<string, string[]>();
  const addPerson = (stableId: string, userId: string) => {
    const list = byStable.get(stableId) ?? [];
    if (!list.includes(userId)) list.push(userId);
    byStable.set(stableId, list);
  };
  for (const row of members ?? []) addPerson(row.stable_id as string, row.user_id as string);
  const { data: recipients, error: recipientError } = await supabase
    .from("repro_alert_recipients")
    .select("id,stable_id,user_id,push_reminders,email_backup,sms_backup,backup_email,backup_phone,enabled")
    .in("stable_id", stableIds)
    .eq("enabled", true);
  const recipientRows = (recipients ?? []) as (DeliveryRecipient & { enabled?: boolean })[];
  if (recipientError && schemaMissing(recipientError)) {
    warnOnce("repro-alert-recipients", "[repro] alert recipient tables are not on this database yet.");
  } else {
    for (const row of recipientRows) {
      if (row.push_reminders !== false) addPerson(row.stable_id, row.user_id);
    }
  }
  const recipientsByStable = new Map<string, DeliveryRecipient[]>();
  for (const row of recipientRows) {
    const list = recipientsByStable.get(row.stable_id) ?? [];
    list.push(row);
    recipientsByStable.set(row.stable_id, list);
  }
  let sent = 0;
  for (const row of rows) {
    const claimed = await supabase
      .from("repro_reminders")
      .update({ status: "sent", sent_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString() })
      .eq("id", row.id)
      .eq("status", "pending")
      .select("id")
      .maybeSingle();
    if (claimed.error || !claimed.data) continue;
    const title = row.title;
    const body = row.notes || "A reproduction reminder is due.";
    const link = `/reproduction?horse=${row.member_horse_id}`;
    const ref = `repro-reminder:${row.id}`;
    let to = byStable.get(row.stable_id) ?? [];
    if (recipFoalingAlertsOn() && row.pregnancy_id && (row.reminder_type === "foal_watch" || /foal/i.test(row.title))) {
      const pregnancy = await supabase
        .from("repro_pregnancies")
        .select("id,stable_id,carrying_horse_id,donor_horse_id")
        .eq("id", row.pregnancy_id)
        .maybeSingle();
      if (pregnancy.data) {
        const extra = await foalingAlertPeople(pregnancy.data as { id: string; stable_id: string; carrying_horse_id: string; donor_horse_id: string | null });
        to = [...new Set([...to, ...extra])];
      }
    }
    notify({
      kind: "reproduction",
      to,
      actor: null,
      title,
      body,
      link,
      ref,
    });
    await notifySettled();
    const designated = recipientsByStable.get(row.stable_id) ?? [];
    await Promise.allSettled(
      designated.map((recipient) =>
        fanOutRecipientChannels(
          recipient,
          { alertKind: "reminder", refId: ref, title, body, link },
          { push: recipient.push_reminders !== false },
        ),
      ),
    );
    sent++;
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;
export function startReproReminders(): boolean {
  if (timer || process.env.REPRO_REMINDERS === "off") return false;
  const tick = () => void runReproReminders().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 5 * 60_000);
    timer.unref();
  }, 75_000);
  timer.unref();
  return true;
}
