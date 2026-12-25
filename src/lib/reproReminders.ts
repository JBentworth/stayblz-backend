/**
 * Due repro_reminders: notify barn staff through notify() (bell + Web Push).
 * Missing tables skip quietly. REPRO_REMINDERS=off turns the job off.
 */
import { supabase } from "./supabase";
import { notify } from "./notify";
import { schemaMissing, warnOnce } from "./schemaGap";

type ReminderRow = {
  id: string;
  stable_id: string;
  member_horse_id: string;
  title: string;
  due_at: string;
  notes: string;
};

export async function runReproReminders(now = Date.now()): Promise<number> {
  const { data, error } = await supabase
    .from("repro_reminders")
    .select("id,stable_id,member_horse_id,title,due_at,notes")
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
  const rows = (data ?? []) as ReminderRow[];
  if (!rows.length) return 0;
  const stableIds = [...new Set(rows.map((row) => row.stable_id))];
  const { data: members } = await supabase
    .from("stable_memberships")
    .select("stable_id,user_id")
    .in("stable_id", stableIds);
  const byStable = new Map<string, string[]>();
  for (const row of members ?? []) {
    const list = byStable.get(row.stable_id as string) ?? [];
    list.push(row.user_id as string);
    byStable.set(row.stable_id as string, list);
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
    notify({
      kind: "reproduction",
      to: byStable.get(row.stable_id) ?? [],
      actor: null,
      title: row.title,
      body: row.notes || "A reproduction reminder is due.",
      link: `/reproduction?horse=${row.member_horse_id}`,
      ref: `repro-reminder:${row.id}`,
    });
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
