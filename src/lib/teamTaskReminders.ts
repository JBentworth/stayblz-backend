/**
 * Team tasks due dates (2026-12-11): the people a task is given to hear about it 3 days before it's due, the day
 * before, on the day, and once when it's overdue (the reporter too). Times are Utah's (America/Denver, like the whole site):
 * nothing is sent before 8 AM there. Each step is recorded in team_tasks.reminders_sent before the alert goes out,
 * and notify() saves once per ref, so a restart never repeats one. A new due date clears the record (teamTasks.ts).
 * Runs every 15 minutes in the API process (startTaskReminders in index.ts); TASK_REMINDERS=off turns it off.
 */
import { supabase } from "./supabase";
import { notify } from "./notify";
import { APP_ZONE, utahToday } from "./appTime";

const DAY = 86_400_000;
const shift = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const utahHour = (now: number) => Number(new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, hour: "numeric", hourCycle: "h23" }).format(now));

type Row = { id: string; number: number; title: string; status: string; due_on: string; created_by: string | null; reminders_sent: string[] | null };

/** One pass. Returns how many reminders were sent. */
export async function runTaskReminders(now = Date.now()): Promise<number> {
  if (utahHour(now) < 8) return 0;
  const today = utahToday(now);
  const { data, error } = await supabase
    .from("team_tasks")
    .select("id,number,title,status,due_on,created_by,reminders_sent")
    // Open tasks only: finished ones must never crowd out the 500 (overdue tasks stay in this range for good).
    .in("status", ["todo", "doing", "to_push", "check"])
    .lte("due_on", shift(today, 3))
    .order("due_on", { ascending: false })
    .limit(500);
  if (error || !Array.isArray(data)) return 0;
  let sent = 0;
  for (const t of data as Row[]) {
    if (t.status === "done" || t.status === "later" || !t.due_on) continue;
    const due = String(t.due_on).slice(0, 10);
    const step =
      due === shift(today, 3) ? "d3" : due === shift(today, 1) ? "d1" : due === today ? "d0" : due < today ? "late" : null;
    const done = t.reminders_sent ?? [];
    if (!step || done.includes(step)) continue;
    // Claim first: only the pass that adds the step sends it.
    const { data: claimed, error: claimError } = await supabase
      .from("team_tasks")
      .update({ reminders_sent: [...done, step] })
      .eq("id", t.id)
      .eq("due_on", due)
      .select("id")
      .maybeSingle();
    if (claimError || !claimed) continue;
    const { data: people } = await supabase.from("team_task_assignees").select("account_id").eq("task_id", t.id);
    const ids = ((people ?? []) as { account_id: string }[]).map((p) => p.account_id);
    const to = step === "late" ? [...ids, t.created_by] : ids.length ? ids : [t.created_by];
    notify({
      kind: "task",
      to,
      actor: null,
      title:
        step === "d3" ? "A task is due in 3 days" : step === "d1" ? "A task is due tomorrow" : step === "d0" ? "A task is due today" : "A task is overdue",
      body: `#${t.number} ${t.title}`,
      link: `/tasks?task=${t.id}`,
      ref: `due:${t.id}:${due}:${step}`,
    });
    sent++;
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;
export function startTaskReminders(): boolean {
  if (timer || process.env.TASK_REMINDERS === "off") return false;
  const tick = () => void runTaskReminders().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 15 * 60_000);
    timer.unref();
  }, 90_000);
  timer.unref();
  return true;
}
