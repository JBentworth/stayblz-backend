/**
 * Stayblz shows every date and time in US Mountain Time (Utah, America/Denver), for everyone (user decision
 * 2026-12-09). Words the server writes (alerts, push, billing notes) use the same zone as the website
 * (frontend src/appTime.ts).
 */
export const APP_ZONE = "America/Denver";

/** "Dec 9" for an instant, as the date in Utah. */
export const shortDay = (iso: string | number | Date) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: APP_ZONE });

/** Today's date in Utah, "2026-12-09". */
export const utahToday = (now: number | Date = Date.now()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: APP_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

/** Calendar year in Utah. Racing age rolls over on 1 January of this year. */
export const utahYear = (now: number | Date = Date.now()) => Number(utahToday(now).slice(0, 4));

/**
 * North American racing age: the Utah calendar year minus the foaling year.
 * A 2014 foal is 13 on 1 January 2027, including before UTC has reached that date.
 */
export function racingAge(foaledYear: unknown, now: number | Date = Date.now()): number | null {
  const year = typeof foaledYear === "number" ? foaledYear : Number(foaledYear);
  if (!Number.isInteger(year) || year < 1980 || year > 2100) return null;
  const age = utahYear(now) - year;
  return age >= 0 && age <= 50 ? age : null;
}
