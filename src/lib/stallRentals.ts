import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { utahToday } from "./appTime";
import { isUuid } from "../middleware/stable";

type Row = Record<string, any>;

export class StallRentalError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class StallRentalsUnavailable extends StallRentalError {
  constructor() {
    super(503, "stall_rentals_unavailable", "Stall rentals aren't ready yet.");
  }
}

const METHODS = new Set(["cash", "check", "bank_transfer", "other"]);
const DIRECTIONS = new Set(["renter_to_landlord", "landlord_to_renter"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function missing(error: { code?: string; message?: string } | null | undefined) {
  if (!schemaMissing(error)) return false;
  warnOnce("stall-rentals", "[stall-rentals] tables are not on this database yet");
  return true;
}

function failQuery(error: { code?: string; message?: string } | null | undefined) {
  if (!error) return;
  if (missing(error)) throw new StallRentalsUnavailable();
  throw error;
}

function cents(value: unknown): number | null {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

function money(centsValue: number) {
  const sign = centsValue < 0 ? "-" : "";
  const abs = Math.abs(centsValue);
  return `${sign}$${(abs / 100).toFixed(2)}`;
}

function asDate(value: unknown, field: string) {
  if (typeof value !== "string" || !DATE.test(value)) {
    throw new StallRentalError(400, "invalid_date", `Enter ${field} as YYYY-MM-DD.`);
  }
  const [year, month, day] = value.split("-").map(Number);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw new StallRentalError(400, "invalid_date", `Enter a real ${field}.`);
  }
  return value;
}

function monthStart(isoDate: string) {
  return `${isoDate.slice(0, 7)}-01`;
}

function monthEnd(isoDate: string) {
  const [year, month] = isoDate.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${isoDate.slice(0, 7)}-${String(last).padStart(2, "0")}`;
}

function addMonth(periodStart: string) {
  const [year, month] = periodStart.split("-").map(Number);
  const next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  return `${next.year}-${String(next.month).padStart(2, "0")}-01`;
}

export function monthsDue(startOn: string, endOn: string | null, today = utahToday()) {
  const first = monthStart(startOn);
  const lastCap = endOn && endOn < today ? endOn : today;
  const last = monthStart(lastCap);
  if (last < first) return [] as string[];
  const months: string[] = [];
  for (let cursor = first; cursor <= last; cursor = addMonth(cursor)) months.push(cursor);
  return months;
}

function priceFromBody(body: Row) {
  if (body.priceCentsPerStall != null || body.price_cents_per_stall != null) {
    const raw = body.priceCentsPerStall ?? body.price_cents_per_stall;
    const value = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(value) || value < 0 || value > 100000000) {
      throw new StallRentalError(400, "invalid_price", "Enter the monthly price per stall in whole cents.");
    }
    return value;
  }
  if (body.pricePerStall != null || body.price_per_stall != null || body.monthlyPrice != null) {
    const raw = body.pricePerStall ?? body.price_per_stall ?? body.monthlyPrice;
    const value = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 1000000) {
      throw new StallRentalError(400, "invalid_price", "Enter the monthly price per stall.");
    }
    return Math.round(value * 100);
  }
  throw new StallRentalError(400, "invalid_price", "Enter the monthly price per stall for this rental.");
}

function stallCountFrom(body: Row, required: boolean) {
  const raw = body.stallCount ?? body.stall_count ?? body.stalls;
  if (raw == null) {
    if (required) throw new StallRentalError(400, "invalid_stalls", "Enter how many stalls this rental covers.");
    return null;
  }
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 500) {
    throw new StallRentalError(400, "invalid_stalls", "Enter a stall count from 1 to 500.");
  }
  return value;
}

function amountFromBody(body: Row) {
  if (body.amountCents != null || body.amount_cents != null) {
    const raw = body.amountCents ?? body.amount_cents;
    const value = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(value) || value <= 0 || value > 1000000000) {
      throw new StallRentalError(400, "invalid_amount", "Enter the payment amount in whole cents.");
    }
    return value;
  }
  if (body.amount != null) {
    const value = typeof body.amount === "number" ? body.amount : Number(body.amount);
    if (!Number.isFinite(value) || value <= 0 || value > 10000000) {
      throw new StallRentalError(400, "invalid_amount", "Enter the payment amount.");
    }
    return Math.round(value * 100);
  }
  throw new StallRentalError(400, "invalid_amount", "Enter the payment amount.");
}

function cleanName(value: unknown) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 120);
}

function cleanText(value: unknown, max: number) {
  if (value == null) return "";
  if (typeof value !== "string") throw new StallRentalError(400, "invalid_text", "Enter text only.");
  return value.replace(/[\u0000-\u001f]/g, "").trim().slice(0, max);
}

async function accountById(id: string) {
  const { data, error } = await supabase.from("accounts").select("id,email,first_name,last_name,status").eq("id", id).maybeSingle();
  if (error) throw error;
  return data as Row | null;
}

async function accountByEmail(email: string) {
  const { data, error } = await supabase.from("accounts").select("id,email,first_name,last_name,status").eq("email", email).eq("status", "active").maybeSingle();
  if (error) throw error;
  return data as Row | null;
}

function displayName(account: Row | null, fallback: string) {
  if (!account) return fallback;
  const name = `${account.first_name ?? ""} ${account.last_name ?? ""}`.trim();
  return name || fallback;
}

async function resolveRenter(landlordId: string, body: Row, required: boolean) {
  const userId = body.renterUserId ?? body.renter_user_id ?? body.renterId;
  const emailRaw = body.renterEmail ?? body.renter_email ?? body.email;
  const nameRaw = body.renterName ?? body.renter_name ?? body.name;
  let account: Row | null = null;
  if (userId != null && userId !== "") {
    if (!isUuid(userId)) throw new StallRentalError(400, "invalid_renter", "Choose a Stayblz member as the renter.");
    account = await accountById(userId);
    if (!account || account.status !== "active") throw new StallRentalError(404, "renter_not_found", "That Stayblz member was not found.");
  } else if (typeof emailRaw === "string" && emailRaw.trim()) {
    const email = emailRaw.trim().toLowerCase();
    if (email.length > 254 || !email.includes("@")) throw new StallRentalError(400, "invalid_renter", "Enter the renter's Stayblz email.");
    account = await accountByEmail(email);
    if (!account) throw new StallRentalError(404, "renter_not_found", "No active Stayblz member uses that email.");
  }
  if (account && account.id === landlordId) {
    throw new StallRentalError(400, "invalid_renter", "A landlord cannot rent stalls to themselves.");
  }
  const name = cleanName(nameRaw) || displayName(account, "");
  if (!account && !name) {
    if (required) throw new StallRentalError(400, "invalid_renter", "Name the renter, or choose a Stayblz member.");
    return null;
  }
  return {
    renter_user_id: account?.id ?? null,
    renter_name: name || displayName(account, "Renter"),
  };
}

function roleFor(row: Row, userId: string): "landlord" | "renter" | null {
  if (row.landlord_user_id === userId) return "landlord";
  if (row.renter_user_id && row.renter_user_id === userId) return "renter";
  return null;
}

async function loadRental(id: string) {
  if (!isUuid(id)) throw new StallRentalError(404, "rental_not_found", "That stall rental was not found.");
  const { data, error } = await supabase.from("stall_rentals").select("*").eq("id", id).maybeSingle();
  failQuery(error);
  if (!data) throw new StallRentalError(404, "rental_not_found", "That stall rental was not found.");
  return data as Row;
}

async function requireParty(id: string, userId: string) {
  const rental = await loadRental(id);
  const role = roleFor(rental, userId);
  if (!role) throw new StallRentalError(404, "rental_not_found", "That stall rental was not found.");
  return { rental, role };
}

async function ensureCharges(rental: Row) {
  const due = monthsDue(rental.start_on, rental.end_on);
  const { data, error } = await supabase.from("stall_rental_charges").select("period_start").eq("rental_id", rental.id);
  failQuery(error);
  const have = new Set((data ?? []).map((row: Row) => String(row.period_start).slice(0, 10)));
  const missingMonths = due.filter((month) => !have.has(month));
  if (missingMonths.length) {
    const stallCount = Number(rental.stall_count);
    const price = cents(rental.price_cents_per_stall) ?? 0;
    const rows = missingMonths.map((period_start) => ({
      rental_id: rental.id,
      period_start,
      period_end: monthEnd(period_start),
      stall_count: stallCount,
      price_cents_per_stall: price,
      amount_cents: stallCount * price,
    }));
    const inserted = await supabase.from("stall_rental_charges").upsert(rows, { onConflict: "rental_id,period_start", ignoreDuplicates: true });
    failQuery(inserted.error);
  }
  if (rental.end_on) {
    const last = monthStart(rental.end_on);
    const extra = await supabase.from("stall_rental_charges").delete().eq("rental_id", rental.id).gt("period_start", last);
    failQuery(extra.error);
  }
}

async function chargesFor(rentalId: string) {
  const { data, error } = await supabase.from("stall_rental_charges").select("*").eq("rental_id", rentalId).order("period_start", { ascending: true });
  failQuery(error);
  return (data ?? []) as Row[];
}

async function paymentsFor(rentalId: string) {
  const { data, error } = await supabase
    .from("stall_rental_payments")
    .select("*")
    .eq("rental_id", rentalId)
    .order("paid_on", { ascending: false })
    .order("created_at", { ascending: false });
  failQuery(error);
  return (data ?? []) as Row[];
}

async function chargesForMany(rentalIds: string[]) {
  const grouped = new Map<string, Row[]>();
  for (const id of rentalIds) grouped.set(id, []);
  if (!rentalIds.length) return grouped;
  const { data, error } = await supabase.from("stall_rental_charges").select("*").in("rental_id", rentalIds).order("period_start", { ascending: true });
  failQuery(error);
  for (const row of (data ?? []) as Row[]) {
    const list = grouped.get(row.rental_id) ?? [];
    list.push(row);
    grouped.set(row.rental_id, list);
  }
  return grouped;
}

async function paymentsForMany(rentalIds: string[]) {
  const grouped = new Map<string, Row[]>();
  for (const id of rentalIds) grouped.set(id, []);
  if (!rentalIds.length) return grouped;
  const { data, error } = await supabase
    .from("stall_rental_payments")
    .select("*")
    .in("rental_id", rentalIds)
    .order("paid_on", { ascending: false })
    .order("created_at", { ascending: false });
  failQuery(error);
  for (const row of (data ?? []) as Row[]) {
    const list = grouped.get(row.rental_id) ?? [];
    list.push(row);
    grouped.set(row.rental_id, list);
  }
  return grouped;
}

function totals(charges: Row[], payments: Row[]) {
  const chargedCents = charges.reduce((sum, row) => sum + (cents(row.amount_cents) ?? 0), 0);
  let paidCents = 0;
  let returnedCents = 0;
  for (const row of payments) {
    const amount = cents(row.amount_cents) ?? 0;
    if (row.direction === "landlord_to_renter") returnedCents += amount;
    else paidCents += amount;
  }
  const balanceCents = chargedCents - paidCents + returnedCents;
  return {
    chargedCents,
    paidCents,
    returnedCents,
    balanceCents,
    charged: money(chargedCents),
    paid: money(paidCents),
    returned: money(returnedCents),
    balance: money(balanceCents),
  };
}

function publicCharge(row: Row) {
  const amount = cents(row.amount_cents) ?? 0;
  const price = cents(row.price_cents_per_stall) ?? 0;
  return {
    id: row.id,
    periodStart: String(row.period_start).slice(0, 10),
    periodEnd: String(row.period_end).slice(0, 10),
    stallCount: Number(row.stall_count),
    priceCentsPerStall: price,
    amountCents: amount,
    amount: money(amount),
  };
}

function publicPayment(row: Row) {
  const amount = cents(row.amount_cents) ?? 0;
  return {
    id: row.id,
    amountCents: amount,
    amount: money(amount),
    direction: row.direction,
    method: row.method,
    paidOn: String(row.paid_on).slice(0, 10),
    reference: row.reference || "",
    note: row.note || "",
    recordedBy: row.recorded_by,
    createdAt: row.created_at,
  };
}

function publicRental(row: Row, userId: string, extras: { charges?: Row[]; payments?: Row[]; landlordName?: string | null } = {}) {
  const role = roleFor(row, userId);
  const price = cents(row.price_cents_per_stall) ?? 0;
  const stallCount = Number(row.stall_count);
  const monthly = stallCount * price;
  const charges = extras.charges ?? [];
  const payments = extras.payments ?? [];
  return {
    id: row.id,
    role,
    landlordUserId: row.landlord_user_id,
    landlordName: extras.landlordName ?? null,
    renterUserId: row.renter_user_id,
    renterName: row.renter_name,
    renterLinked: !!row.renter_user_id,
    stallCount,
    priceCentsPerStall: price,
    pricePerStall: money(price),
    monthlyAmountCents: monthly,
    monthlyAmount: money(monthly),
    startOn: String(row.start_on).slice(0, 10),
    endOn: row.end_on ? String(row.end_on).slice(0, 10) : null,
    notes: row.notes || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    totals: extras.charges || extras.payments ? totals(charges, payments) : undefined,
  };
}

async function namesFor(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map<string, string>();
  const { data, error } = await supabase.from("accounts").select("id,first_name,last_name").in("id", unique);
  if (error) throw error;
  return new Map((data ?? []).map((row: Row) => [row.id, displayName(row, "")]));
}

async function hydrate(rental: Row, userId: string) {
  await ensureCharges(rental);
  const [charges, payments, names] = await Promise.all([
    chargesFor(rental.id),
    paymentsFor(rental.id),
    namesFor([rental.landlord_user_id]),
  ]);
  return {
    rental: publicRental(rental, userId, { charges, payments, landlordName: names.get(rental.landlord_user_id) || null }),
    charges: charges.map(publicCharge),
    payments: payments.map(publicPayment),
    totals: totals(charges, payments),
  };
}

export async function listRentals(userId: string) {
  const [asLandlord, asRenter] = await Promise.all([
    supabase.from("stall_rentals").select("*").eq("landlord_user_id", userId).order("created_at", { ascending: false }),
    supabase.from("stall_rentals").select("*").eq("renter_user_id", userId).order("created_at", { ascending: false }),
  ]);
  failQuery(asLandlord.error);
  failQuery(asRenter.error);
  const rows = [...((asLandlord.data ?? []) as Row[]), ...((asRenter.data ?? []) as Row[])];
  const seen = new Set<string>();
  const unique = rows.filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
  const names = await namesFor(unique.map((row) => row.landlord_user_id));
  await Promise.all(unique.map((row) => ensureCharges(row)));
  const ids = unique.map((row) => row.id);
  const [chargesByRental, paymentsByRental] = await Promise.all([chargesForMany(ids), paymentsForMany(ids)]);
  const rentals = unique.map((row) =>
    publicRental(row, userId, {
      charges: chargesByRental.get(row.id) ?? [],
      payments: paymentsByRental.get(row.id) ?? [],
      landlordName: names.get(row.landlord_user_id) || null,
    }),
  );
  return {
    rentals,
    asLandlord: rentals.filter((row) => row.role === "landlord"),
    asRenter: rentals.filter((row) => row.role === "renter"),
  };
}

export async function getRental(userId: string, id: string) {
  const { rental } = await requireParty(id, userId);
  return hydrate(rental, userId);
}

export async function createRental(userId: string, body: Row) {
  const renter = await resolveRenter(userId, body ?? {}, true);
  if (!renter) throw new StallRentalError(400, "invalid_renter", "Name the renter, or choose a Stayblz member.");
  const stallCount = stallCountFrom(body ?? {}, true)!;
  const price = priceFromBody(body ?? {});
  const startOn = asDate(body.startOn ?? body.start_on, "the start date");
  const endRaw = body.endOn ?? body.end_on;
  const endOn = endRaw == null || endRaw === "" ? null : asDate(endRaw, "the end date");
  if (endOn && endOn < startOn) throw new StallRentalError(400, "invalid_date", "The end date cannot be before the start date.");
  const notes = cleanText(body.notes, 1000);
  const inserted = await supabase
    .from("stall_rentals")
    .insert({
      landlord_user_id: userId,
      renter_user_id: renter.renter_user_id,
      renter_name: renter.renter_name,
      stall_count: stallCount,
      price_cents_per_stall: price,
      start_on: startOn,
      end_on: endOn,
      notes,
    })
    .select("*")
    .maybeSingle();
  failQuery(inserted.error);
  if (!inserted.data) throw new StallRentalError(503, "stall_rentals_unavailable", "The stall rental couldn't be saved. Try again.");
  return hydrate(inserted.data as Row, userId);
}

export async function updateRental(userId: string, id: string, body: Row) {
  const { rental, role } = await requireParty(id, userId);
  if (role !== "landlord") throw new StallRentalError(403, "landlord_only", "Only the landlord can change this rental.");
  const patch: Row = { updated_at: new Date().toISOString() };
  const stallCount = stallCountFrom(body ?? {}, false);
  if (stallCount != null) patch.stall_count = stallCount;
  if (
    body.priceCentsPerStall != null ||
    body.price_cents_per_stall != null ||
    body.pricePerStall != null ||
    body.price_per_stall != null ||
    body.monthlyPrice != null
  ) {
    patch.price_cents_per_stall = priceFromBody(body);
  }
  if (body.endOn !== undefined || body.end_on !== undefined) {
    const endRaw = body.endOn ?? body.end_on;
    patch.end_on = endRaw == null || endRaw === "" ? null : asDate(endRaw, "the end date");
    if (patch.end_on && patch.end_on < String(rental.start_on).slice(0, 10)) {
      throw new StallRentalError(400, "invalid_date", "The end date cannot be before the start date.");
    }
  }
  if (body.notes !== undefined) patch.notes = cleanText(body.notes, 1000);
  if (body.renterName !== undefined || body.renter_name !== undefined) {
    const name = cleanName(body.renterName ?? body.renter_name);
    if (!name) throw new StallRentalError(400, "invalid_renter", "Enter the renter's name.");
    patch.renter_name = name;
  }
  if (body.renterUserId !== undefined || body.renter_user_id !== undefined || body.renterEmail !== undefined || body.renter_email !== undefined) {
    if (rental.renter_user_id) throw new StallRentalError(409, "renter_already_linked", "This rental is already linked to a Stayblz member.");
    const renter = await resolveRenter(userId, body, true);
    if (!renter?.renter_user_id) throw new StallRentalError(400, "invalid_renter", "Choose a Stayblz member to link.");
    patch.renter_user_id = renter.renter_user_id;
    if (!patch.renter_name) patch.renter_name = renter.renter_name;
  }
  const updated = await supabase.from("stall_rentals").update(patch).eq("id", rental.id).eq("landlord_user_id", userId).select("*").maybeSingle();
  failQuery(updated.error);
  if (!updated.data) throw new StallRentalError(404, "rental_not_found", "That stall rental was not found.");
  return hydrate(updated.data as Row, userId);
}

export async function recordPayment(userId: string, id: string, body: Row) {
  const { rental } = await requireParty(id, userId);
  const amount = amountFromBody(body ?? {});
  const paidOn = body.paidOn || body.paid_on ? asDate(body.paidOn ?? body.paid_on, "the payment date") : utahToday();
  const method = String(body.method ?? "other");
  if (!METHODS.has(method)) throw new StallRentalError(400, "invalid_method", "Record cash, check, bank transfer, or other.");
  const direction = String(body.direction ?? "renter_to_landlord");
  if (!DIRECTIONS.has(direction)) {
    throw new StallRentalError(400, "invalid_direction", "Use renter_to_landlord or landlord_to_renter.");
  }
  const inserted = await supabase
    .from("stall_rental_payments")
    .insert({
      rental_id: rental.id,
      amount_cents: amount,
      direction,
      method,
      paid_on: paidOn,
      reference: cleanText(body.reference, 80),
      note: cleanText(body.note ?? body.notes, 300),
      recorded_by: userId,
    })
    .select("*")
    .maybeSingle();
  failQuery(inserted.error);
  if (!inserted.data) throw new StallRentalError(503, "stall_rentals_unavailable", "The payment couldn't be saved. Try again.");
  return hydrate(rental, userId);
}

export async function lookupMember(emailRaw: unknown) {
  if (typeof emailRaw !== "string" || !emailRaw.trim()) {
    throw new StallRentalError(400, "invalid_renter", "Enter the renter's Stayblz email.");
  }
  const email = emailRaw.trim().toLowerCase();
  const account = await accountByEmail(email);
  if (!account) throw new StallRentalError(404, "renter_not_found", "No active Stayblz member uses that email.");
  return { id: account.id, displayName: displayName(account, "Stayblz member") };
}
