/**
 * Pure engagement-alert rules: quiet hours, daily push cap, bundling, and dedupe.
 * No database. Tests cover these functions directly.
 */
import { APP_ZONE } from "./appTime";

export const DEFAULT_ZONE = APP_ZONE;
export const DEFAULT_QUIET_START = 21;
export const DEFAULT_QUIET_END = 7;
export const DEFAULT_PUSH_CAP = 5;

export interface QuietHours {
  start: number;
  end: number;
  timeZone: string;
}

export function zoneOk(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function safeZone(timeZone: string | null | undefined) {
  const zone = (timeZone ?? "").trim();
  return zone && zoneOk(zone) ? zone : DEFAULT_ZONE;
}

export function hourInZone(now: number, timeZone: string) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: safeZone(timeZone), hour: "numeric", hourCycle: "h23" }).format(now));
}

export function dayInZone(now: number, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: safeZone(timeZone), year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function weekdayInZone(now: number, timeZone: string) {
  return new Intl.DateTimeFormat("en-US", { timeZone: safeZone(timeZone), weekday: "short" }).format(now);
}

/** Quiet hours wrap midnight when start > end (default 21:00–07:00). */
export function inQuietHours(now: number, quiet: QuietHours) {
  const hour = hourInZone(now, quiet.timeZone);
  const start = Number.isInteger(quiet.start) ? quiet.start : DEFAULT_QUIET_START;
  const end = Number.isInteger(quiet.end) ? quiet.end : DEFAULT_QUIET_END;
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export function underPushCap(sentToday: number, cap = DEFAULT_PUSH_CAP) {
  const limit = Number.isInteger(cap) && cap >= 0 ? cap : DEFAULT_PUSH_CAP;
  return sentToday < limit;
}

export function dedupeKey(parts: Array<string | number | null | undefined>) {
  return parts
    .map((part) => String(part ?? "").trim())
    .filter(Boolean)
    .join(":")
    .slice(0, 160);
}

export interface BundleItem {
  title: string;
  body: string;
  link: string;
  actorName?: string | null;
  subject?: string | null;
}

/** "3 people followed Daybreak" when several similar items share a subject. */
export function bundleCopy(alertType: string, items: BundleItem[]): { title: string; body: string; link: string } {
  const first = items[0] ?? { title: "Stayblz", body: "You have a new alert.", link: "/dashboard" };
  if (items.length <= 1) return { title: first.title, body: first.body, link: first.link };
  const subject = items.map((item) => item.subject).find((name) => !!name) ?? null;
  const actors = [...new Set(items.map((item) => item.actorName).filter((name): name is string => !!name))];
  if (alertType === "follow_got" && subject) {
    const n = items.length;
    return {
      title: `${n} people followed ${subject}`,
      body: actors.length ? `${actors.slice(0, 3).join(", ")}${actors.length > 3 ? " and others" : ""} followed ${subject}.` : `${n} people followed ${subject}.`,
      link: first.link,
    };
  }
  if (alertType === "community") {
    return {
      title: `${items.length} new reactions on your posts`,
      body: first.body,
      link: first.link,
    };
  }
  if (alertType === "horse_added" && subject) {
    return {
      title: `${items.length} horses added`,
      body: `${first.body}${items.length > 1 ? ` And ${items.length - 1} more.` : ""}`,
      link: first.link,
    };
  }
  if (alertType === "new_members") {
    return {
      title: "New on Stayblz",
      body: `${items.length} new members match you.`,
      link: "/members",
    };
  }
  return {
    title: first.title,
    body: `${first.body} And ${items.length - 1} more.`,
    link: first.link,
  };
}

export function shouldBundle(alertType: string) {
  return alertType === "follow_got" || alertType === "community" || alertType === "horse_added" || alertType === "new_members" || alertType === "chat";
}

export function pushEnableLink(alertRef: string) {
  const ref = encodeURIComponent(alertRef.slice(0, 80));
  return `/settings/notifications?enable=push&ref=${ref}`;
}

export function pushEnableLine() {
  return "Get these instantly, turn on Stayblz alerts";
}

export function withClickRef(link: string, deliveryId: string) {
  const path = link.startsWith("/") ? link : "/dashboard";
  const join = path.includes("?") ? "&" : "?";
  const next = `${path}${join}ref=${encodeURIComponent(`alert:${deliveryId}`)}`;
  return next.length <= 300 ? next : path;
}
