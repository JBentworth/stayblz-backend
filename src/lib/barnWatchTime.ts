/**
 * Barn Watch clocks. Barn schedule and tuning buckets use the barn IANA zone.
 * Viewer display zones are a frontend concern; this module never assumes a zone.
 */

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export type ZoneParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
};

export type TimeBucket = {
  weekday: number;
  start: string;
  end: string;
  key: string;
};

export function isIanaTimeZone(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const zone = value.trim();
  if (!zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function zoneParts(at: Date | string | number, timeZone: string): ZoneParts {
  const date = at instanceof Date ? at : new Date(at);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const read = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    year: Number(read("year")),
    month: Number(read("month")),
    day: Number(read("day")),
    hour: Number(read("hour")) % 24,
    minute: Number(read("minute")),
    weekday: WEEKDAYS[read("weekday")] ?? 0,
  };
}

function hhmm(hour: number, minute: number) {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function minutesOf(value: string) {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

/** 30-minute bucket in the barn zone. DST gaps and repeats follow the local clock. */
export function bucketFor(at: Date | string | number, timeZone: string): TimeBucket {
  const parts = zoneParts(at, timeZone);
  const startMinute = parts.minute < 30 ? 0 : 30;
  const startTotal = parts.hour * 60 + startMinute;
  const endTotal = startTotal + 30;
  const endHour = Math.floor(endTotal / 60) % 24;
  const endMinute = endTotal % 60;
  const start = hhmm(parts.hour, startMinute);
  const end = hhmm(endHour, endMinute);
  return { weekday: parts.weekday, start, end, key: `${parts.weekday}:${start}` };
}

export function inLocalWindow(
  at: Date | string | number,
  timeZone: string,
  window: { weekday: number; start: string; end: string },
) {
  const parts = zoneParts(at, timeZone);
  if (parts.weekday !== window.weekday) return false;
  const now = parts.hour * 60 + parts.minute;
  const start = minutesOf(window.start);
  const end = minutesOf(window.end);
  if (end === start) return false;
  if (end > start) return now >= start && now < end;
  return now >= start || now < end;
}

export function bucketOverlapsWindow(bucket: TimeBucket, window: { weekday: number; start: string; end: string }) {
  if (bucket.weekday !== window.weekday) return false;
  const bucketStart = minutesOf(bucket.start);
  const bucketEnd = bucketStart + 30;
  const start = minutesOf(window.start);
  const end = minutesOf(window.end);
  if (end > start) return bucketStart < end && bucketEnd > start;
  return bucketStart >= start || bucketEnd <= end || bucketStart < end;
}
