/**
 * Status of each nomination installment. Amounts and dates come from the schedule.
 * A missing amount or date stays null. This file does not invent either.
 */

export const INSTALLMENT_KINDS = new Set([
  "original_nomination",
  "new_nomination",
  "sustaining",
  "entry_fee",
  "trial_entry_fee",
]);

const REQUIRED = new Set(["always", "only_if_nominated"]);
const STAYBLZ_PAYMENT = new Set(["paid", "confirmed", "mailed"]);
const STAYBLZ_MAIL = new Set(["paid", "mailing", "mailed", "in_transit", "delivered"]);
const REMINDER_OFFSETS = [14, 7, 2] as const;

export type InstallmentStatus = "due" | "paid_stayblz" | "paid_manual" | "missed" | "not_eligible";
export type ReminderStep = "d14" | "d7" | "d2";

export type InstallmentRow = {
  id: string;
  raceId: string;
  kind: string;
  seq: number;
  label: string;
  dueOn: string | null;
  amountCents: number | null;
  condition: string;
};

export type PaidFact = { deadlineId: string; source: "stayblz" | "manual"; paymentId?: string | null };

export type TimelineItem = InstallmentRow & {
  key: string;
  status: InstallmentStatus;
  paymentId: string | null;
};

export type ReminderHit = { deadlineId: string; step: ReminderStep; offset: number };

export function installmentKey(kind: string, seq: number) {
  return `${kind}:${seq}`;
}

export function reminderKey(accountId: string, horseId: string, deadlineId: string, step: string) {
  return `${accountId}:${horseId}:${deadlineId}:${step}`;
}

/** True the first time this key is seen. A repeat is a duplicate and is not sent. */
export function claimOnce(seen: Set<string>, key: string) {
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

export function daysBetween(today: string, due: string) {
  const start = Date.parse(`${today.slice(0, 10)}T00:00:00Z`);
  const end = Date.parse(`${due.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 86_400_000);
}

export function shiftDay(day: string, days: number) {
  return new Date(Date.parse(`${day.slice(0, 10)}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Stayblz payment rows, plus a mailing only when exactly one installment has that amount. */
export function stayblzDeadlineIds(input: {
  payments: { deadlineId: string; status: string }[];
  mailings: { raceId: string; nominationCents: number; status: string }[];
  installments: { id: string; raceId: string; amountCents: number | null }[];
}): Set<string> {
  const ids = new Set<string>();
  for (const payment of input.payments) {
    if (STAYBLZ_PAYMENT.has(payment.status) && payment.deadlineId) ids.add(payment.deadlineId);
  }
  for (const mailing of input.mailings) {
    if (!STAYBLZ_MAIL.has(mailing.status)) continue;
    const matches = input.installments.filter(
      (row) => row.raceId === mailing.raceId && row.amountCents != null && row.amountCents === mailing.nominationCents,
    );
    if (matches.length === 1) ids.add(matches[0].id);
  }
  return ids;
}

export function buildTimeline(rows: InstallmentRow[], paid: PaidFact[], today: string): TimelineItem[] {
  const day = today.slice(0, 10);
  const ordered = rows
    .filter((row) => INSTALLMENT_KINDS.has(row.kind))
    .map((row) => ({
      ...row,
      dueOn: row.dueOn ? row.dueOn.slice(0, 10) : null,
      amountCents: typeof row.amountCents === "number" ? row.amountCents : null,
      label: row.label,
      condition: row.condition || "always",
      key: installmentKey(row.kind, row.seq),
    }))
    .sort((a, b) => {
      const left = a.dueOn ?? "9999-99-99";
      const right = b.dueOn ?? "9999-99-99";
      if (left !== right) return left < right ? -1 : 1;
      return a.seq - b.seq || a.id.localeCompare(b.id);
    });
  const byId = new Map<string, PaidFact>();
  for (const item of paid) {
    const current = byId.get(item.deadlineId);
    if (!current || item.source === "stayblz") byId.set(item.deadlineId, item);
  }
  let blocked = false;
  return ordered.map((row) => {
    const hit = byId.get(row.id);
    let status: InstallmentStatus;
    if (hit?.source === "stayblz") status = "paid_stayblz";
    else if (hit?.source === "manual") status = "paid_manual";
    else if (blocked) status = "not_eligible";
    else if (row.dueOn && row.dueOn < day) status = "missed";
    else status = "due";
    if (status === "missed" && REQUIRED.has(row.condition)) blocked = true;
    return { ...row, status, paymentId: hit?.paymentId ?? null };
  });
}

/** The next installment the owner can still act on: a due one, or the missed one that blocked the rest. */
export function nextInstallment(items: TimelineItem[]): TimelineItem | null {
  return items.find((item) => item.status === "due") ?? items.find((item) => item.status === "missed") ?? null;
}

export function upcomingInstallments(items: TimelineItem[], today: string, windowDays = 30) {
  const day = today.slice(0, 10);
  const end = shiftDay(day, windowDays);
  const rows = items
    .filter((item) => item.status === "due" && item.dueOn && item.dueOn >= day && item.dueOn <= end)
    .sort((a, b) => String(a.dueOn).localeCompare(String(b.dueOn)) || a.id.localeCompare(b.id));
  const known = rows.filter((item) => item.amountCents != null);
  return {
    payments: rows,
    totalCents: known.reduce((sum, item) => sum + (item.amountCents ?? 0), 0),
    hiddenAmounts: rows.length - known.length,
  };
}

/** 14, 7, and 2 days before a due installment. Paid, missed, and not-eligible rows are skipped. */
export function reminderHits(items: TimelineItem[], today: string): ReminderHit[] {
  const day = today.slice(0, 10);
  const hits: ReminderHit[] = [];
  for (const item of items) {
    if (item.status !== "due" || !item.dueOn) continue;
    for (const offset of REMINDER_OFFSETS) {
      if (shiftDay(item.dueOn, -offset) === day) hits.push({ deadlineId: item.id, step: `d${offset}`, offset });
    }
  }
  return hits;
}
