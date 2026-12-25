/**
 * Natural-language reminder times for the global assistant.
 * Dates are America/Denver. A missing clock uses 9:00 AM Utah.
 */
import { APP_ZONE } from "./appTime";

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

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

function denverDateUtc(year: number, month: number, day: number, hour: number, minute: number) {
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
  return /\bremind me\b/i.test(message);
}

export function reminderTitle(message: string) {
  const stripped = message
    .replace(/^\s*remind me\s+/i, "")
    .replace(/\b(?:on\s+)?(?:next\s+)?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi, "")
    .replace(/\b(?:tomorrow|today|next week|in\s+\d+\s+days?)\b/gi, "")
    .replace(/\bto\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const title = stripped || message.trim();
  return title.slice(0, 200);
}

export function parseReminderDueAt(message: string, now = new Date()): Date {
  const text = message.toLowerCase();
  const here = denverParts(now);
  const iso = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (iso) {
    const [year, month, day] = iso[1].split("-").map(Number);
    return denverDateUtc(year, month, day, 9, 0);
  }
  if (/\btomorrow\b/.test(text)) {
    const next = addDays(here.year, here.month, here.day, 1);
    return denverDateUtc(next.year, next.month, next.day, 9, 0);
  }
  if (/\bnext week\b/.test(text)) {
    const next = addDays(here.year, here.month, here.day, 7);
    return denverDateUtc(next.year, next.month, next.day, 9, 0);
  }
  const inDays = text.match(/\bin\s+(\d{1,2})\s+days?\b/);
  if (inDays) {
    const next = addDays(here.year, here.month, here.day, Math.min(60, Number(inDays[1])));
    return denverDateUtc(next.year, next.month, next.day, 9, 0);
  }
  for (let i = 0; i < WEEKDAYS.length; i += 1) {
    if (!new RegExp(`\\b${WEEKDAYS[i]}\\b`).test(text)) continue;
    const todayIndex = WEEKDAYS.indexOf(here.weekday as (typeof WEEKDAYS)[number]);
    let delta = (i - todayIndex + 7) % 7;
    if (delta === 0) delta = 7;
    const next = addDays(here.year, here.month, here.day, delta);
    return denverDateUtc(next.year, next.month, next.day, 9, 0);
  }
  if (/\btoday\b/.test(text)) {
    return denverDateUtc(here.year, here.month, here.day, Math.min(21, here.hour + 2), 0);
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
  if (/\brace\b/.test(text)) return { entityType: "race", actionRoute: "/stayblz-data" };
  return { entityType: "general", actionRoute: null };
}
