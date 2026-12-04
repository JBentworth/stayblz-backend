/**
 * Paddock reminders: a little before each scheduled (or repeating) meeting starts, the people it names get
 * an alert in the bell and on their devices ("Calls and meetings" setting). Runs every minute in the API
 * process (startPaddockReminders in index.ts). Each start is claimed in SQL before anything is sent
 * (paddock_reminder_claim only moves forward) and notify() saves once per ref, so a restart or a second
 * server never sends the same reminder twice. A start the server missed by more than a minute is skipped.
 */
import { supabase } from "./supabase";
import { notify } from "./notify";
import { startsBetween, type Repeat } from "./paddockRepeat";

interface Due {
  id: string;
  code: string;
  title: string;
  scheduledFor: string;
  durationMinutes: number;
  repeat: Repeat | null;
  repeatUntil: string | null;
  timeZone: string | null;
  remindMinutes: number;
  remindedFor: string | null;
}

const LATE_MS = 60_000;

/** "in 10 minutes", "in 1 hour", "tomorrow at this time". */
export function reminderWords(minutes: number) {
  const m = Math.max(1, Math.round(minutes));
  if (m >= 1380) return "tomorrow at this time";
  if (m >= 55) {
    const h = Math.max(1, Math.round(m / 60));
    return `in ${h} hour${h === 1 ? "" : "s"}`;
  }
  return `in ${m} minute${m === 1 ? "" : "s"}`;
}

/** One pass. Returns how many meeting starts were announced. */
export async function runPaddockReminders(now = Date.now()): Promise<number> {
  const { data, error } = await supabase.rpc("paddock_reminders_due", { p_now: new Date(now).toISOString() });
  if (error || !Array.isArray(data)) return 0;
  let sent = 0;
  for (const m of data as Due[]) {
    const lead = m.remindMinutes * 60_000;
    // The next start inside its reminder window, not yet reminded.
    const [start] = startsBetween(m, now - LATE_MS, now + lead, 1);
    if (start === undefined || start - lead > now) continue;
    if (m.remindedFor && Date.parse(m.remindedFor) >= start) continue;
    const at = new Date(start).toISOString();
    const { data: claim, error: claimError } = await supabase.rpc("paddock_reminder_claim", { p_meeting: m.id, p_start: at });
    if (claimError || !claim || !Array.isArray(claim.people)) continue;
    const soon = start - now <= 90_000;
    notify({
      kind: "call",
      to: claim.people as string[],
      actor: null,
      title: soon ? "Meeting starting" : "Meeting reminder",
      body: soon ? `${m.title} is starting now. Tap to go in.` : `${m.title} starts ${reminderWords((start - now) / 60_000)}.`,
      link: `/paddock/${m.code}`,
      ref: `reminder:${m.id}:${start}`,
    });
    sent++;
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;

/** Every minute while the server runs. `PADDOCK_REMINDERS=off` turns it off. */
export function startPaddockReminders(): boolean {
  if (timer || process.env.PADDOCK_REMINDERS === "off") return false;
  const tick = () => void runPaddockReminders().catch(() => undefined);
  const first = 60_000 - (Date.now() % 60_000) + 4_000;
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 60_000);
    timer.unref();
  }, first);
  timer.unref();
  return true;
}
