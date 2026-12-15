import { CareInputError, day, line } from "./careNetwork";

/** Counts the arrival day and not the departure day. An open stay counts through today. */
export const STAY_DAY_RULE =
  "Counts the arrival day, not the departure day. A stay that is still open counts through today. Arriving and leaving on the same day counts as 0 days.";

const ROLES = ["trainer", "vet", "farrier"] as const;
const PERMISSIONS = ["view", "add_records"] as const;

function dayText(value: string | null): string | null {
  if (!value) return null;
  const match = String(value).match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : null;
}

export function stayDays(arrived: string | null, left: string | null, today: string): number {
  arrived = dayText(arrived);
  left = dayText(left);
  if (!arrived) return 0;
  const end = left ?? dayText(today);
  if (!end) return 0;
  const start = Date.parse(`${arrived}T00:00:00Z`);
  const stop = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(stop) || stop < start) return 0;
  const diff = Math.round((stop - start) / 86_400_000);
  return left ? diff : diff + 1;
}

export function stayBill(input: {
  arrivedAt: string | null;
  leftAt: string | null;
  dayRateCents: number | null;
  charges: { amountCents: number }[];
  today: string;
}) {
  const days = stayDays(input.arrivedAt, input.leftAt, input.today);
  const rate = input.dayRateCents ?? 0;
  const subtotalCents = days * rate;
  const extrasCents = input.charges.reduce((sum, row) => sum + (Number.isFinite(row.amountCents) ? row.amountCents : 0), 0);
  return { days, dayRateCents: input.dayRateCents, subtotalCents, extrasCents, totalCents: subtotalCents + extrasCents, rule: STAY_DAY_RULE };
}

function cents(value: unknown, label: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 100_000_000) throw new CareInputError(`Check the ${label}. Use whole cents.`);
  return n;
}

export function shareInput(body: Record<string, unknown>) {
  const role = body.role ?? body.providerType;
  if (typeof role !== "string" || !(ROLES as readonly string[]).includes(role))
    throw new CareInputError("Choose a trainer, vet or farrier.");
  const permission = body.permission ?? body.access ?? "add_records";
  if (typeof permission !== "string" || !(PERMISSIONS as readonly string[]).includes(permission))
    throw new CareInputError("Choose View only or Can add records.");
  const email = line(body.email, 254, "email").toLowerCase();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CareInputError("Check the email address.");
  const phone = line(body.phone, 40, "phone").replace(/[^\d+().\-\s]/g, "");
  const name = line(body.name, 120, "name");
  const memberId = body.memberId ?? body.accountId ?? null;
  if (memberId !== null && typeof memberId !== "string") throw new CareInputError("Choose the person.");
  if (!memberId && !name && !email && !phone) throw new CareInputError("Enter a name, email, or phone, or choose a member.");
  return {
    role: role as (typeof ROLES)[number],
    permission: permission as (typeof PERMISSIONS)[number],
    name,
    email,
    phone,
    memberId: typeof memberId === "string" ? memberId : null,
    arrivedAt: day(body.arrivedAt ?? body.arrived_at, "arrival date"),
    dayRateCents: cents(body.dayRateCents ?? body.day_rate_cents, "day rate"),
  };
}

export function stayPatch(body: Record<string, unknown>) {
  const hasArrived = Object.prototype.hasOwnProperty.call(body, "arrivedAt") || Object.prototype.hasOwnProperty.call(body, "arrived_at");
  const hasLeft = Object.prototype.hasOwnProperty.call(body, "leftAt") || Object.prototype.hasOwnProperty.call(body, "left_at");
  const hasRate = Object.prototype.hasOwnProperty.call(body, "dayRateCents") || Object.prototype.hasOwnProperty.call(body, "day_rate_cents");
  const endAccess = body.endAccess ?? body.accessAfterLeave;
  if (endAccess !== undefined && endAccess !== "view" && endAccess !== "end")
    throw new CareInputError("Choose whether access stays view-only or ends.");
  if (!hasArrived && !hasLeft && !hasRate && endAccess === undefined) throw new CareInputError("Nothing to change.");
  return {
    arrivedAt: hasArrived ? day(body.arrivedAt ?? body.arrived_at, "arrival date") : undefined,
    leftAt: hasLeft ? day(body.leftAt ?? body.left_at, "departure date") : undefined,
    dayRateCents: hasRate ? cents(body.dayRateCents ?? body.day_rate_cents, "day rate") : undefined,
    endAccess: endAccess as "view" | "end" | undefined,
  };
}

export function chargeInput(body: Record<string, unknown>) {
  const description = line(body.description, 200, "description");
  if (!description) throw new CareInputError("Enter what the charge is for.");
  const amount = cents(body.amountCents ?? body.amount_cents, "amount");
  if (amount === null) throw new CareInputError("Enter the amount in cents.");
  return { description, chargedOn: day(body.date ?? body.chargedOn, "date", true)!, amountCents: amount };
}
