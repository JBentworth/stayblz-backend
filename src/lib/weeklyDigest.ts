/**
 * "Your racing week". One pass on Monday from 8:00 AM America/Denver, and later in the same
 * ISO week if the process was down at 8. pm2 runs stayblz-api with instances: 1.
 * Bell and Web Push only, through notify(). Off until the member turns the category on.
 * The week ref is saved before the alert, so a restart does not send the same week twice.
 * A missing migration is logged once and the pass stops.
 */
import { APP_ZONE, utahToday } from "./appTime";
import { weekFacts } from "./dashboardGrowth";
import { notify } from "./notify";
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";

const WEEK = /^weekly-digest:\d{4}-W\d{2}$/;

/** ISO week of the Utah calendar day, `weekly-digest:YYYY-Www`. */
export function isoWeekRef(now = Date.now()): string {
  const [year, month, day] = utahToday(now).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const isoYear = date.getUTCFullYear();
  const start = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((date.getTime() - start.getTime()) / 86400000 + 1) / 7);
  return `weekly-digest:${isoYear}-W${String(week).padStart(2, "0")}`;
}

function denverHour(now: number) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, hour: "numeric", hourCycle: "h23" }).format(now));
}

function denverWeekday(now: number) {
  return new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, weekday: "short" }).format(now);
}

function clip(lines: string[]) {
  let body = "";
  let used = 0;
  for (const line of lines) {
    const next = body ? `${body} ${line}` : line;
    if (next.length > 280) break;
    body = next;
    used++;
  }
  const rest = lines.length - used;
  if (rest > 0 && body.length + 16 <= 300) body = `${body} And ${rest} more.`;
  return body;
}

/** One pass. Returns how many digests were sent. */
export async function runWeeklyDigest(now = Date.now()): Promise<number> {
  if (denverWeekday(now) === "Mon" && denverHour(now) < 8) return 0;
  const week = isoWeekRef(now);
  if (!WEEK.test(week)) return 0;
  const due = await supabase.rpc("weekly_digest_due", { p_week: week, p_limit: 40 });
  if (due.error) {
    if (schemaMissing(due.error)) warnOnce("weekly-digest", "[weekly-digest] skipped (migration not applied)");
    else warnOnce("weekly-digest-error", "[weekly-digest] skipped");
    return 0;
  }
  const raw = Array.isArray(due.data)
    ? due.data
    : typeof due.data === "string"
      ? due.data.replace(/^\{|\}$/g, "").split(",").map((part) => part.trim()).filter(Boolean)
      : [];
  const ids = raw.filter((id): id is string => isUuid(id));
  let sent = 0;
  for (const id of ids) {
    let lines: string[] = [];
    try {
      lines = await weekFacts(id, now);
    } catch {
      lines = [];
    }
    const body = clip(lines);
    if (!body) continue;
    const claim = await supabase.from("weekly_digest_sends").insert({ user_id: id, week_ref: week }).select("user_id").maybeSingle();
    if (claim.error || !claim.data) continue;
    notify({
      kind: "weekly_racing_digest",
      to: [id],
      actor: null,
      title: "Your racing week",
      body,
      link: "/dashboard",
      ref: week,
    });
    sent++;
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;

/** Every 15 minutes. `WEEKLY_DIGEST=off` turns it off. */
export function startWeeklyDigest(): boolean {
  if (timer || process.env.WEEKLY_DIGEST === "off") return false;
  const tick = () => void runWeeklyDigest().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 15 * 60_000);
    timer.unref();
  }, 90_000);
  timer.unref();
  return true;
}
