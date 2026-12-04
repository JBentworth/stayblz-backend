/**
 * Repeating Paddock meetings: when each one happens. Pure functions, no database.
 *
 * A repeating meeting is ONE Paddock (one code, one link) with a first start (`scheduledFor` in the
 * database), a rule and an optional last day. Its dates are worked out in the host's time zone, so
 * "every Tuesday at 9:00" stays 9:00 across daylight-saving changes.
 *
 * Copied word for word to the frontend (`components/paddock/repeat.ts`): change both; both repos test it.
 */
export const REPEATS = ["daily", "weekdays", "weekly", "biweekly", "monthly"] as const;
export type Repeat = (typeof REPEATS)[number];
export const isRepeat = (value: unknown): value is Repeat => typeof value === "string" && (REPEATS as readonly string[]).includes(value);

/** What a repeating meeting needs. `scheduledFor` is the first start. */
export interface Series {
  scheduledFor: string | null;
  durationMinutes: number;
  repeat: Repeat | null;
  repeatUntil: string | null;
  timeZone: string | null;
}

const DAY = 86_400_000;
/** A meeting still shows as "now" this long after it was due to end. */
export const GRACE_MS = 15 * 60_000;
const MAX_STEPS = 1200;

const formats = new Map<string, Intl.DateTimeFormat>();
function format(zone: string) {
  let f = formats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(zone, f);
  }
  return f;
}

/** A real IANA time zone name ("America/Denver", "UTC"). */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 64 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false;
  try {
    format(value);
    return true;
  } catch {
    return false;
  }
}
const zoneOf = (zone: string | null) => (zone && isTimeZone(zone) ? zone : "UTC");

/** Wall-clock parts of an instant in a zone. */
function partsAt(ms: number, zone: string) {
  const out: Record<string, number> = {};
  for (const p of format(zone).formatToParts(new Date(ms))) if (p.type !== "literal") out[p.type] = Number(p.value);
  return { y: out.year, m: out.month, d: out.day, h: out.hour % 24, min: out.minute, s: out.second };
}
/** How far the zone's clock is ahead of UTC at this instant (ms). */
function offsetAt(ms: number, zone: string) {
  const p = partsAt(ms, zone);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(ms / 1000) * 1000;
}
/** The instant a wall-clock time happens in a zone (a time skipped by a clock change moves forward). */
function wallToInstant(y: number, m: number, d: number, h: number, min: number, zone: string) {
  const wall = Date.UTC(y, m - 1, d, h, min);
  let at = wall - offsetAt(wall, zone);
  const second = wall - offsetAt(at, zone);
  if (second !== at) at = Math.max(at, second);
  return at;
}

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const weekday = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();

/** The k-th date of a series (k = 0 is the first), or null for a skipped day (weekends on "weekdays"). */
function nth(first: ReturnType<typeof partsAt>, rule: Repeat, k: number, zone: string): number | null {
  if (rule === "monthly") {
    const months = first.m - 1 + k;
    const y = first.y + Math.floor(months / 12);
    const m = (months % 12) + 1;
    return wallToInstant(y, m, Math.min(first.d, daysIn(y, m)), first.h, first.min, zone);
  }
  const step = rule === "weekly" ? 7 : rule === "biweekly" ? 14 : 1;
  const date = new Date(Date.UTC(first.y, first.m - 1, first.d + k * step));
  const [y, m, d] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
  if (rule === "weekdays") {
    const w = weekday(y, m, d);
    if (w === 0 || w === 6) return null;
  }
  return wallToInstant(y, m, d, first.h, first.min, zone);
}

/** Every start between `from` and `to` (ms, inclusive), oldest first. One-off meetings give their one start. */
export function startsBetween(series: Series, from: number, to: number, max = 400): number[] {
  const first = series.scheduledFor ? Date.parse(series.scheduledFor) : NaN;
  if (!Number.isFinite(first)) return [];
  if (!series.repeat || !isRepeat(series.repeat)) return first >= from && first <= to ? [first] : [];
  const until = series.repeatUntil ? Date.parse(series.repeatUntil) : Infinity;
  const end = Math.min(to, Number.isFinite(until) ? until : Infinity);
  const zone = zoneOf(series.timeZone);
  const parts = partsAt(first, zone);
  // Dates repeat the first one's wall-clock minute; any seconds carry over as they are.
  const seconds = ((first % 60_000) + 60_000) % 60_000;
  const rule = series.repeat;
  // Jump close to `from` instead of walking from the first date.
  const gap = Math.max(0, from - first);
  let k =
    rule === "monthly"
      ? Math.max(0, Math.floor(gap / (31 * DAY)) - 1)
      : Math.max(0, Math.floor(gap / ((rule === "weekly" ? 7 : rule === "biweekly" ? 14 : 1) * DAY)) - 1);
  const out: number[] = [];
  for (let steps = 0; steps < MAX_STEPS && out.length < max; steps++, k++) {
    const wall = nth(parts, rule, k, zone);
    if (wall === null) continue;
    const at = wall + seconds;
    if (at > end) break;
    if (at >= from && at >= first) out.push(at);
  }
  return out;
}

/** The start to show now: the one happening (until GRACE after its end) or the next one. Null when a series is over. */
export function currentStart(series: Series, now = Date.now()): number | null {
  const first = series.scheduledFor ? Date.parse(series.scheduledFor) : NaN;
  if (!Number.isFinite(first)) return null;
  if (!series.repeat) return first;
  const [next] = startsBetween(series, now - series.durationMinutes * 60_000 - GRACE_MS, Infinity, 1);
  return next ?? null;
}

/** The last start that has already happened (for a finished series). */
export function lastStart(series: Series, now = Date.now()): number | null {
  const first = series.scheduledFor ? Date.parse(series.scheduledFor) : NaN;
  if (!Number.isFinite(first) || first > now) return null;
  if (!series.repeat) return first;
  const starts = startsBetween(series, Math.max(first, now - 400 * DAY), now, MAX_STEPS);
  return starts.length ? starts[starts.length - 1] : first;
}
