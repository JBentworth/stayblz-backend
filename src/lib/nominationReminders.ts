/**
 * Nomination reminders. Bell and Web Push only, through notify(). Nothing before 8 AM America/Denver.
 * Each step is claimed in nomination_reminders_sent before it is sent, and notify() saves once per ref.
 */
import { APP_ZONE, utahToday } from "./appTime";
import { nominationsOn } from "./features";
import { DONE_PAY, POINTED } from "./nominations";
import { notify } from "./notify";
import { supabase } from "./supabase";

const DAY = 86_400_000;
const shift = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const utahHour = (now: number) => Number(new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, hour: "numeric", hourCycle: "h23" }).format(now));

const OFFSETS: [string, number][] = [
  ["d14", 14],
  ["d5", 5],
  ["d1", 1],
  ["d0", 0],
];

function stepFor(due: string | null, latest: string | null, today: string, days: number[]) {
  if (due) {
    for (const [step, offset] of OFFSETS) {
      if (days.includes(offset) && shift(due, -offset) === today) return step;
    }
  }
  if (latest && latest !== due && latest === today) return "sendby";
  return null;
}

function daysOf(value: unknown) {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === "string") return value.replace(/[{}]/g, "").split(",").filter(Boolean).map(Number);
  return [14, 5, 1];
}

/** One pass. Returns how many reminders were claimed. */
export async function runNominationReminders(now = Date.now()): Promise<number> {
  if (!nominationsOn()) return 0;
  if (utahHour(now) < 8) return 0;
  const today = utahToday(now);
  const nominations = await supabase.from("horse_nominations").select("id,horse_id,race_id,subject,foal_year,status").in("status", [...POINTED]).limit(500);
  if (nominations.error || !nominations.data?.length) return 0;
  const raceIds = [...new Set(nominations.data.map((row) => row.race_id as string))];
  const horseIds = [...new Set(nominations.data.map((row) => row.horse_id as string))];
  const nomIds = nominations.data.map((row) => row.id as string);
  const [races, deadlines, horses, payments, members, prefs, trainers] = await Promise.all([
    supabase.from("nomination_races").select("id,name,status").in("id", raceIds).eq("status", "published").limit(500),
    supabase.from("nomination_deadlines").select("id,race_id,label,due_on,latest_postmark_on,status,verification").in("race_id", raceIds).eq("status", "published").eq("verification", "verified").limit(2000),
    supabase.from("owner_horses").select("id,owner_id,name").in("id", horseIds).limit(500),
    supabase.from("horse_nomination_payments").select("nomination_id,deadline_id,status").in("nomination_id", nomIds).limit(2000),
    supabase.from("owner_horse_members").select("horse_id,account_id").in("horse_id", horseIds).eq("status", "accepted").limit(500),
    supabase.from("nomination_reminder_prefs").select("account_id,enabled,days_before,remind_trainers").limit(500),
    supabase.from("care_providers").select("horse_id,account_id,provider_type,access,status").in("horse_id", horseIds).eq("status", "active").eq("provider_type", "trainer").limit(500),
  ]);
  if (races.error || deadlines.error || horses.error) return 0;
  const raceById = new Map((races.data ?? []).map((row) => [row.id as string, row]));
  const horseById = new Map((horses.data ?? []).map((row) => [row.id as string, row]));
  const prefById = new Map((prefs.data ?? []).map((row) => [row.account_id as string, row]));
  const prefFor = (accountId: string) => {
    const row = prefById.get(accountId);
    if (!row) return { enabled: true, days: [14, 5, 1], remindTrainers: false };
    return { enabled: row.enabled !== false, days: daysOf(row.days_before), remindTrainers: row.remind_trainers === true };
  };
  let sent = 0;
  for (const nomination of nominations.data) {
    const race = raceById.get(nomination.race_id as string);
    const horse = horseById.get(nomination.horse_id as string);
    if (!race || !horse) continue;
    const lead = prefFor(horse.owner_id as string);
    const coowners = (members.data ?? []).filter((row) => row.horse_id === horse.id).map((row) => row.account_id as string);
    const editors = (trainers.data ?? [])
      .filter((row) => row.horse_id === horse.id && (row.access === "edit_records" || row.access === "edit_records_and_bill"))
      .map((row) => row.account_id as string);
    const recipients = new Set<string>();
    if (lead.enabled) recipients.add(horse.owner_id as string);
    for (const id of coowners) if (prefFor(id).enabled) recipients.add(id);
    for (const id of editors) if (prefFor(id).enabled || lead.remindTrainers) recipients.add(id);
    const label = nomination.subject === "expected_foal" ? `${horse.name} ${nomination.foal_year} foal` : String(horse.name);
    for (const deadline of (deadlines.data ?? []).filter((row) => row.race_id === race.id)) {
      const payment = (payments.data ?? []).find((row) => row.nomination_id === nomination.id && row.deadline_id === deadline.id);
      if (payment && DONE_PAY.has(String(payment.status))) continue;
      const due = deadline.due_on ? String(deadline.due_on).slice(0, 10) : null;
      const latest = deadline.latest_postmark_on ? String(deadline.latest_postmark_on).slice(0, 10) : null;
      for (const accountId of recipients) {
        const step = stepFor(due, latest, today, prefFor(accountId).days);
        if (!step) continue;
        const claimed = await supabase
          .from("nomination_reminders_sent")
          .insert({
            account_id: accountId,
            horse_id: horse.id,
            deadline_id: deadline.id,
            step,
            subject: nomination.subject,
          })
          .select("account_id")
          .maybeSingle();
        if (claimed.error || !claimed.data) continue;
        const when = step === "d0" ? "today" : step === "d1" ? "tomorrow" : step === "sendby" ? "the last postmark day" : `in ${step.slice(1)} days`;
        notify({
          kind: "nomination",
          to: [accountId],
          actor: null,
          title: step === "d0" ? "A nomination payment is due today" : "A nomination payment is coming up",
          body: `${label}: ${deadline.label || "payment"} is due ${when}.`,
          link: `/nominations/races/${race.id}`,
          ref: `nomdue:${deadline.id}:${horse.id}:${nomination.subject}:${step}`,
        });
        sent += 1;
      }
    }
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;

export function startNominationReminders(): boolean {
  if (timer || process.env.NOMINATION_REMINDERS === "off" || !nominationsOn()) return false;
  const tick = () => void runNominationReminders().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 15 * 60_000);
    timer.unref();
  }, 90_000);
  timer.unref();
  return true;
}
