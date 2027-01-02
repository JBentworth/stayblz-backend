import { utahToday } from "./appTime";

export type DueStatus = "passed" | "today" | "open" | "none";

export function daysUntilDue(dueOn: string | null | undefined, today = utahToday()): number | null {
  if (!dueOn || !/^\d{4}-\d{2}-\d{2}$/.test(dueOn)) return null;
  const start = Date.parse(`${today}T12:00:00Z`);
  const end = Date.parse(`${dueOn}T12:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 86_400_000);
}

export function dueStatusAgainstToday(dueOn: string | null | undefined, today = utahToday()): DueStatus {
  if (!dueOn || !/^\d{4}-\d{2}-\d{2}$/.test(dueOn)) return "none";
  if (dueOn < today) return "passed";
  if (dueOn === today) return "today";
  return "open";
}

export function dueLabelAgainstToday(kind: string, dueOn: string | null | undefined, today = utahToday()): string {
  const status = dueStatusAgainstToday(dueOn, today);
  const name = kind.trim() || "Payment";
  if (status === "none") return "";
  if (status === "passed") return `${name} date has passed`;
  if (status === "today") return `${name} due today`;
  const days = daysUntilDue(dueOn, today);
  if (days === 1) return `${name} due tomorrow`;
  if (days != null && days > 1) return `${name} due in ${days} days`;
  return "";
}

export function dueFields(kind: string, dueOn: string | null | undefined, today = utahToday()) {
  const status = dueStatusAgainstToday(dueOn, today);
  return {
    daysUntil: daysUntilDue(dueOn ?? null, today),
    dueStatus: status,
    dateStatus: status === "none" ? "" : status,
    passed: status === "passed",
    isToday: status === "today",
    dueLabel: dueLabelAgainstToday(kind, dueOn, today),
  };
}
