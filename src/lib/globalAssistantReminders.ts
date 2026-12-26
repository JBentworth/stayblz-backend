/**
 * Natural-language reminder times for the global assistant.
 * Dates are America/Denver. A missing clock uses 9:00 AM Utah.
 */
import { APP_ZONE } from "./appTime";

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const RACE_ASK =
  /\b(?:remind me when|when does|when is|when will|tell me when|let me know when|is)\b.+\b(?:runs?|running|races?|racing|entered)\b/i;
const HORSE_STOP = /^(?:the|a|an|this|that|my|our|next|today|tomorrow|she|he|it|they)$/i;

function denverParts(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: APP_ZONE,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    weekday: pick("weekday").toLowerCase(),
    year: Number(pick("year")),
    month: Number(pick("month")),
    day: Number(pick("day")),
    hour: Number(pick("hour")) % 24,
    minute: Number(pick("minute")),
  };
}

export function denverDateUtc(year: number, month: number, day: number, hour: number, minute: number) {
  const guess = new Date(Date.UTC(year, month - 1, day, hour + 7, minute, 0));
  const shown = denverParts(guess);
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  const got = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute);
  return new Date(guess.getTime() + (wanted - got));
}

function addDays(year: number, month: number, day: number, days: number) {
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  return { year: utc.getUTCFullYear(), month: utc.getUTCMonth() + 1, day: utc.getUTCDate() };
}

export function isReminderRequest(message: string) {
  return /\b(remind me|(?:set|create|add)\s+(?:a\s+)?reminder)\b/i.test(message);
}

const CLOCK_PHRASE =
  /\b(?:at\s+)?(?:noon|midnight)\b|\b(?:at\s+)?\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b|\bat\s+(?:[01]?\d|2[0-3])(?::[0-5]\d)?\b|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/i;

function parseClock(text: string): { hour: number; minute: number } | null {
  if (/\bmidnight\b/.test(text)) return { hour: 0, minute: 0 };
  if (/\bnoon\b/.test(text)) return { hour: 12, minute: 0 };
  const ampm = text.match(/\b(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\.?\b/);
  if (ampm) {
    let hour = Number(ampm[1]);
    const minute = ampm[2] ? Number(ampm[2]) : 0;
    if (hour < 1 || hour > 12) return null;
    const pm = ampm[3] === "p";
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
    return { hour, minute };
  }
  const stamped = text.match(/\bat\s+([01]?\d|2[0-3]):([0-5]\d)\b/) ?? text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (stamped) return { hour: Number(stamped[1]), minute: Number(stamped[2]) };
  const atHour = text.match(/\bat\s+(\d{1,2})\b/);
  if (atHour) {
    const hour = Number(atHour[1]);
    if (hour >= 0 && hour <= 23) return { hour, minute: 0 };
  }
  return null;
}

export function reminderTimeSpecified(message: string) {
  const text = message.toLowerCase();
  if (/\b(20\d{2}-\d{2}-\d{2})\b/.test(text)) return true;
  if (/\b(tomorrow|today|next week)\b/.test(text)) return true;
  if (/\bin\s+\d{1,2}\s+days?\b/.test(text)) return true;
  if (/\bin\s+(?:\d{1,2}|an)\s+hours?\b/.test(text)) return true;
  if (CLOCK_PHRASE.test(text) || parseClock(text)) return true;
  return WEEKDAYS.some((day) => new RegExp(`\\b${day}\\b`).test(text));
}

export function isRaceRunAsk(message: string) {
  return RACE_ASK.test(message) && !!extractHorseNameFromRaceAsk(message);
}

export function extractHorseNameFromRaceAsk(message: string) {
  const text = message.replace(/[?!.,]+$/g, "").trim();
  const patterns = [
    /\bremind me when\s+(.+?)\s+(?:runs|run|races|race|is entered|is running|is racing)\b/i,
    /\b(?:let me know|tell me) when\s+(.+?)\s+(?:runs|run|races|race|is entered|is running|is racing)\b/i,
    /\bwhen does\s+(.+?)\s+(?:run|race)(?:\s+next)?\b/i,
    /\bwhen is\s+(.+?)\s+(?:running|racing|entered)\b/i,
    /\bwhen will\s+(.+?)\s+(?:run|race)\b/i,
    /\bis\s+(.+?)\s+entered\b/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const name = match?.[1]?.replace(/\s+/g, " ").trim() ?? "";
    if (name.length >= 2 && name.length <= 80 && !HORSE_STOP.test(name) && !/^(?:the next race|a race|the race)$/i.test(name)) {
      return name;
    }
  }
  return null;
}

export function isEventTiedReminder(message: string) {
  if (isRaceRunAsk(message)) return true;
  return /\b(when|nominat|stakes|entered|runs?|race)\b/i.test(message);
}

export function reminderDueOnRaceDay(raceDate: string, postTime: string | null) {
  if (postTime) {
    const at = Date.parse(postTime);
    if (!Number.isNaN(at)) return new Date(at);
  }
  const [year, month, day] = raceDate.split("-").map(Number);
  return denverDateUtc(year, month, day, 9, 0);
}

export function formatReminderWhen(due: Date) {
  return due.toLocaleString("en-US", {
    timeZone: APP_ZONE,
    weekday: "long",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function reminderTitle(message: string) {
  const stripped = message
    .replace(/^\s*(?:remind me|(?:set|create|add)\s+(?:a\s+)?reminder)\s+/i, "")
    .replace(new RegExp(CLOCK_PHRASE.source, "gi"), "")
    .replace(/\b(?:on\s+)?(?:next\s+)?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi, "")
    .replace(/\b(?:tomorrow|today|next week|in\s+\d+\s+days?|in\s+(?:\d+\s+)?hours?|in\s+an\s+hour)\b/gi, "")
    .replace(/\bto\s+/i, "")
    .replace(/\s+/g, " ")
    .replace(/^[,.\-–—:]+|[,.\-–—:]+$/g, "")
    .trim();
  const title = stripped || message.trim();
  return title.slice(0, 200);
}

export function parseReminderDueAt(message: string, now = new Date()): Date {
  const text = message.toLowerCase();
  const here = denverParts(now);
  const clock = parseClock(text);
  const hour = clock?.hour ?? 9;
  const minute = clock?.minute ?? 0;
  const inHours = text.match(/\bin\s+(\d{1,2})\s+hours?\b/);
  if (inHours) return new Date(now.getTime() + Math.min(72, Number(inHours[1])) * 60 * 60_000);
  if (/\bin\s+an\s+hour\b/.test(text)) return new Date(now.getTime() + 60 * 60_000);
  const iso = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (iso) {
    const [year, month, day] = iso[1].split("-").map(Number);
    return denverDateUtc(year, month, day, hour, minute);
  }
  if (/\btomorrow\b/.test(text)) {
    const next = addDays(here.year, here.month, here.day, 1);
    return denverDateUtc(next.year, next.month, next.day, hour, minute);
  }
  if (/\bnext week\b/.test(text)) {
    const next = addDays(here.year, here.month, here.day, 7);
    return denverDateUtc(next.year, next.month, next.day, hour, minute);
  }
  const inDays = text.match(/\bin\s+(\d{1,2})\s+days?\b/);
  if (inDays) {
    const next = addDays(here.year, here.month, here.day, Math.min(60, Number(inDays[1])));
    return denverDateUtc(next.year, next.month, next.day, hour, minute);
  }
  for (let i = 0; i < WEEKDAYS.length; i += 1) {
    if (!new RegExp(`\\b${WEEKDAYS[i]}\\b`).test(text)) continue;
    const todayIndex = WEEKDAYS.indexOf(here.weekday as (typeof WEEKDAYS)[number]);
    let delta = (i - todayIndex + 7) % 7;
    if (delta === 0) delta = 7;
    const next = addDays(here.year, here.month, here.day, delta);
    return denverDateUtc(next.year, next.month, next.day, hour, minute);
  }
  if (/\btoday\b/.test(text)) {
    if (clock) return denverDateUtc(here.year, here.month, here.day, hour, minute);
    return denverDateUtc(here.year, here.month, here.day, Math.min(21, here.hour + 2), 0);
  }
  if (clock) {
    const todayAt = denverDateUtc(here.year, here.month, here.day, hour, minute);
    if (todayAt.getTime() > now.getTime()) return todayAt;
    const next = addDays(here.year, here.month, here.day, 1);
    return denverDateUtc(next.year, next.month, next.day, hour, minute);
  }
  const fallback = addDays(here.year, here.month, here.day, 1);
  return denverDateUtc(fallback.year, fallback.month, fallback.day, 9, 0);
}

export function reminderEntity(message: string): { entityType: "invoice" | "owner" | "horse" | "nomination" | "race" | "general"; actionRoute: string | null } {
  const text = message.toLowerCase();
  if (/\bnominat|stakes\b/.test(text)) return { entityType: "nomination", actionRoute: "/nominations" };
  if (/\binvoice|bill\b/.test(text)) return { entityType: "invoice", actionRoute: "/workspace/billing/invoices" };
  if (/\bowner|client\b/.test(text)) return { entityType: "owner", actionRoute: "/workspace/billing/clients" };
  if (/\bhorse\b/.test(text)) return { entityType: "horse", actionRoute: "/horses" };
  if (/\brace|runs?\b/.test(text)) return { entityType: "race", actionRoute: "/stayblz-data" };
  return { entityType: "general", actionRoute: null };
}
