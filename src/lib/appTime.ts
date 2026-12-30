/**
 * Stayblz shows every date and time in US Mountain Time (Utah, America/Denver), for everyone (user decision
 * 2026-12-09). Words the server writes (alerts, push, billing notes) use the same zone as the website
 * (frontend src/appTime.ts).
 */
export const APP_ZONE = "America/Denver";

let pinnedNow: number | null = null;

/** Test-only clock. Production always uses the real time. */
export function setAppClockForTests(now: Date | number | null) {
  pinnedNow = now == null ? null : typeof now === "number" ? now : now.getTime();
}

/** Current instant, or the pinned test clock. */
export function appNow() {
  return pinnedNow ?? Date.now();
}

/** "Dec 9" for an instant, as the date in Utah. */
export const shortDay = (iso: string | number | Date) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: APP_ZONE });

/** Today's date in Utah, "2026-12-09". */
export const utahToday = (now: number | Date = appNow()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: APP_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
