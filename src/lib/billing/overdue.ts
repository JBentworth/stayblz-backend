/**
 * Barn Office overdue uses the same local calendar day as the website.
 * Barns have no stored timezone, so this is America/Denver (frontend `zoneDateInput`).
 * SQL `now()::date` stays unused for these reads: it follows the database UTC day.
 */
import { setAppClockForTests, utahToday } from "../appTime";

/** Test-only clock. Production always uses the real time. */
export function setBarnOverdueClockForTests(now: Date | null) {
  setAppClockForTests(now);
}

/** Today's Barn Office calendar date, "2026-12-29". */
export function barnOverdueToday() {
  return utahToday();
}

/** Invoice due dates are calendar days. A timestamp is cut to YYYY-MM-DD. */
export function dueDay(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value === "string") {
    const text = value.slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  return dueDay(String(value));
}

/** Open invoices are overdue only after the due day has ended in America/Denver. */
export function invoiceIsOverdue(dueOn: unknown, today = barnOverdueToday()) {
  const day = dueDay(dueOn);
  return !!day && day < today;
}
