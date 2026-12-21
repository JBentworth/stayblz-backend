/**
 * Stayblz shows every date and time in US Mountain Time (Utah, America/Denver), for everyone (user decision
 * 2026-12-09). Words the server writes (alerts, push, billing notes) use the same zone as the website
 * (frontend src/appTime.ts).
 */
export const APP_ZONE = "America/Denver";

/** "Dec 9" for an instant, as the date in Utah. */
export const shortDay = (iso: string | number | Date) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: APP_ZONE });

/** "Dec 23" for the day money can be paid out. Processors give it as midnight UTC, which is still the evening before in
 *  Utah: the processor's own calendar day is shown, the same one it shows the stable. */
export const payoutDay = (iso: string | number | Date) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** Today's date in Utah, "2026-12-09". */
export const utahToday = (now: number | Date = Date.now()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: APP_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
