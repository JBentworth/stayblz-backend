/**
 * Wyoming foaling day-rate boarding and one-off service charges.
 * Board stays live in repro_boarding_stays. Charges go into Barn Office billing_charges.
 */
import { z } from "zod";
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { horseName } from "./repro";

export const FOALING_SERVICE_PRESETS = [
  { id: "foaling_fee", label: "Foaling Fee", category: "breeding", unitCents: 50000, description: "Foaling Fee", custom: false },
  { id: "vet_check", label: "Vet Check / Ultrasound", category: "vet", unitCents: 7500, description: "Vet Check / Ultrasound", custom: false },
  { id: "meds_deslorelin", label: "Meds / Deslorelin", category: "vet", unitCents: 4500, description: "Meds / Deslorelin", custom: false },
  { id: "igg_bloodwork", label: "IgG / Foal Bloodwork", category: "vet", unitCents: 12500, description: "IgG / Foal Bloodwork", custom: false },
  { id: "farrier_trim", label: "Farrier / Trim", category: "farrier", unitCents: 6000, description: "Farrier / Trim", custom: false },
  { id: "plasma_treatment", label: "Plasma / Treatment", category: "vet", unitCents: 25000, description: "Plasma / Treatment", custom: false },
  { id: "custom_service", label: "Custom Service", category: "other", unitCents: null, description: "", custom: true },
] as const;

export const FOALING_SERVICE_CATEGORIES = ["breeding", "vet", "farrier", "board", "supplies", "transport", "other"] as const;
export type FoalingServiceCategory = (typeof FOALING_SERVICE_CATEGORIES)[number];

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const UUID = z.string().uuid();

export const stayCreate = z.object({
  memberHorseId: UUID,
  dayRateCents: z.number().int().min(0).max(100_000_000),
  billingClientId: UUID.nullable().optional(),
  arrivedOn: DAY.optional(),
  locationName: z.string().trim().min(1).max(120).optional(),
  notes: z.string().max(4000).nullable().optional(),
  reproMareId: UUID.nullable().optional(),
  settledThrough: DAY.optional(),
});

export const stayPatch = z.object({
  dayRateCents: z.number().int().min(0).max(100_000_000).optional(),
  billingClientId: UUID.nullable().optional(),
  locationName: z.string().trim().min(1).max(120).optional(),
  arrivedOn: DAY.optional(),
  notes: z.string().max(4000).nullable().optional(),
});

const NAME = z.string().trim().min(1).max(120);

export const recipCheckIn = z.object({
  horseName: NAME.optional(),
  tagNumber: z.string().trim().min(1).max(40).optional(),
  memberHorseId: UUID.optional(),
  stayId: UUID.optional(),
  billingClientId: UUID.nullable().optional(),
  dayRateCents: z.number().int().min(0).max(100_000_000).optional(),
  arrivedOn: DAY.optional(),
  locationName: z.string().trim().min(1).max(120).optional(),
  notes: z.string().max(4000).nullable().optional(),
  sireName: NAME,
  donorMareName: NAME,
  donorHorseId: UUID.nullable().optional(),
  stallionId: UUID.nullable().optional(),
  conceptionDate: DAY.optional(),
  transferDate: DAY.optional(),
  expectedFoalingDate: DAY.optional(),
  providerName: z.string().trim().min(1).max(120).optional(),
  settledThrough: DAY.optional(),
  idempotencyKey: z.string().trim().min(1).max(80).optional(),
  reuseHorse: z.boolean().optional(),
});

export const recipPatch = z.object({
  billingClientId: UUID.nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  sireName: NAME,
  donorMareName: NAME,
  donorHorseId: UUID.nullable().optional(),
  stallionId: UUID.nullable().optional(),
  conceptionDate: DAY.optional(),
  transferDate: DAY.optional(),
  expectedFoalingDate: DAY.optional(),
  providerName: z.string().trim().min(1).max(120).optional(),
});

export const billThroughBody = z.object({
  throughDate: DAY.optional(),
});

export const settleBody = z.object({
  throughDate: DAY.nullable(),
  expectedBilledThrough: DAY.nullable(),
});

export const departBody = z.object({
  departedOn: DAY.optional(),
  billRemaining: z.boolean().optional(),
});

export const serviceCreate = z.object({
  memberHorseId: UUID,
  presetId: z.string().max(40).optional(),
  category: z.enum(FOALING_SERVICE_CATEGORIES).optional(),
  description: z.string().trim().min(1).max(200).optional(),
  label: z.string().trim().min(1).max(200).optional(),
  amountCents: z.number().int().min(0).max(100_000_000).optional(),
  unitCents: z.number().int().min(0).max(100_000_000).optional(),
  quantity: z.number().positive().max(10000).optional(),
  serviceOn: DAY.optional(),
  billingClientId: UUID.nullable().optional(),
  clientId: UUID.nullable().optional(),
  boardingStayId: UUID.nullable().optional(),
});

export function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

export function addDays(day: string, delta: number) {
  const ms = Date.parse(day + "T00:00:00Z") + delta * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function inclusiveDays(start: string, end: string) {
  if (end < start) return 0;
  return Math.round((Date.parse(end + "T00:00:00Z") - Date.parse(start + "T00:00:00Z")) / 86400000) + 1;
}

export function unbilledWindow(stay: { arrived_on?: unknown; billed_through?: unknown; departed_on?: unknown }, today = todayUtc()) {
  const arrived = dayText(stay.arrived_on);
  if (!arrived) return { start: null as string | null, end: null as string | null, days: 0 };
  const start = stay.billed_through ? addDays(dayText(stay.billed_through)!, 1) : arrived;
  const departed = dayText(stay.departed_on);
  const end = departed ?? today;
  return { start, end, days: inclusiveDays(start, end) };
}

export function dayText(value: unknown) {
  if (value == null || value === "") return null;
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

export function validDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00Z");
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Clients sometimes prepay; allow a settled-through date about a year ahead. */
export function maxSettleDate(today = todayUtc()) {
  return addDays(today, 366);
}

export function settleDateProblem(arrivedOn: string, throughDate: string, today = todayUtc()) {
  if (!validDay(throughDate)) return "Give a paid-through date as YYYY-MM-DD.";
  if (throughDate < arrivedOn) return "Paid through cannot be before arrival.";
  if (throughDate > maxSettleDate(today)) return "Paid through cannot be more than a year ahead.";
  return null;
}

/** Fresh and frozen embryos are typically 7 days old on transfer day. */
export function conceptionFromTransfer(transferDate: string) {
  return addDays(transferDate, -7);
}

export function newlySettledDays(arrivedOn: string, previousBilledThrough: string | null, throughDate: string | null) {
  if (!throughDate) return 0;
  const start = previousBilledThrough ? addDays(previousBilledThrough, 1) : arrivedOn;
  return inclusiveDays(start, throughDate);
}

/** Prefix written by bill-through. Later text, such as an embryo cross, may follow. */
export const BOARD_CHARGE_PREFIX = "Foaling board — ";

/**
 * Generated board charges keep this prefix, category board, the stay link, and a
 * day-count marker such as "15 days)". A logged service does not match.
 */
export function isGeneratedBoardCharge(row: {
  boarding_stay_id?: unknown;
  category?: unknown;
  description?: unknown;
}) {
  const description = String(row.description ?? "");
  return Boolean(row.boarding_stay_id)
    && String(row.category ?? "") === "board"
    && description.startsWith(BOARD_CHARGE_PREFIX)
    && /\b\d+ days?\)/.test(description);
}

export function clampSettleFloor(billedThrough: string | null, rawFloor: string | null) {
  if (!billedThrough || !rawFloor) return null;
  return rawFloor < billedThrough ? rawFloor : billedThrough;
}

export function collarNumber(inventory: unknown) {
  const row = inventory && typeof inventory === "object" ? (inventory as Record<string, unknown>) : {};
  for (const key of ["collarNumber", "collar", "halterNumber", "saddlecloth"]) {
    const value = row[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return String(value);
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 40);
  }
  return null;
}

export function horsePhotoUrl(horseId: string, inventory: unknown) {
  const photo = inventory && typeof inventory === "object" ? (inventory as { photo?: { version?: string } | string }).photo : null;
  const version = typeof photo === "string" ? photo : photo && typeof photo === "object" ? String(photo.version ?? "") : "";
  return version ? `/api/inventory-photos/${horseId}/${version}` : null;
}

export function stayOut(row: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const window = unbilledWindow(row);
  const dayRate = Number(row.day_rate_cents ?? 0);
  return {
    id: row.id,
    stableId: row.stable_id,
    memberHorseId: row.member_horse_id,
    reproMareId: row.repro_mare_id ?? null,
    locationName: row.location_name,
    billingClientId: row.billing_client_id ?? null,
    arrivedOn: dayText(row.arrived_on),
    departedOn: dayText(row.departed_on),
    dayRateCents: dayRate,
    billedThrough: dayText(row.billed_through),
    notes: row.notes ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    active: row.departed_on == null,
    unbilledDays: window.days,
    unbilledBoardCents: window.days * dayRate,
    unbilledFrom: window.days ? window.start : null,
    unbilledThrough: window.days ? window.end : null,
    ...extra,
    settleFloor: extra.settleFloor ?? null,
  };
}

export function chargeOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    horseId: row.horse_id ?? null,
    horseName: row.horse_name ?? "",
    clientId: row.client_id ?? null,
    category: row.category,
    description: row.description,
    quantity: Number(row.quantity),
    unitCents: Number(row.unit_cents),
    amountCents: Number(row.amount_cents),
    serviceOn: dayText(row.service_on) ?? row.service_on,
    status: row.status,
    boardingStayId: row.boarding_stay_id ?? null,
    createdAt: row.created_at ?? null,
  };
}

export function boardingSchemaGap(error: { code?: string; message?: string } | null | undefined) {
  if (!error) return false;
  if (schemaMissing(error)) {
    const message = String(error.message ?? "");
    return /repro_boarding_stays|boarding_stay_id|repro_bill_boarding_stay/i.test(message) || ["42P01", "42703", "PGRST202", "PGRST204", "PGRST205", "42883"].includes(String(error.code ?? ""));
  }
  return false;
}

export function recipSchemaGap(error: { code?: string; message?: string } | null | undefined) {
  if (!error) return false;
  if (!schemaMissing(error) && !boardingSchemaGap(error)) return false;
  const message = String(error.message ?? "");
  return /donor_mare_name|transfer_date|repro_check_in_foaling_recip/i.test(message) || boardingSchemaGap(error) || schemaMissing(error);
}

export function carryingLabel(sireName: string | null | undefined, donorMareName: string | null | undefined) {
  const sire = typeof sireName === "string" ? sireName.trim() : "";
  const donor = typeof donorMareName === "string" ? donorMareName.trim() : "";
  if (sire && donor) return `Carrying: ${sire} x ${donor}`;
  if (sire) return `Carrying: ${sire}`;
  if (donor) return `Carrying: ${donor}`;
  return null;
}

export function recipRpcError(error: { message?: string } | null | undefined) {
  const message = String(error?.message ?? "");
  if (/recip_cross_required/i.test(message)) return { status: 400, error: "Give the sire and donor mare this recip is carrying.", code: "invalid_input" };
  if (/recip_client_invalid/i.test(message)) return { status: 400, error: "Choose one of this stable's clients.", code: "invalid_input" };
  if (/recip_donor_invalid/i.test(message)) return { status: 400, error: "Choose a donor mare in this stable, or enter her name.", code: "invalid_input" };
  if (/recip_sire_invalid/i.test(message)) return { status: 400, error: "Choose a stallion, or enter the sire's name.", code: "invalid_input" };
  if (/recip_horse_invalid/i.test(message)) return { status: 404, error: "That horse was not found.", code: "not_found" };
  if (/recip_horse_required/i.test(message)) return { status: 400, error: "Give the recip mare's barn name or tag.", code: "invalid_input" };
  if (/recip_rate_required/i.test(message)) return { status: 400, error: "Give the mare, day rate, and arrival details.", code: "invalid_input" };
  if (/stay_not_found/i.test(message)) return { status: 404, error: "That boarding stay was not found.", code: "not_found" };
  if (/recip_invalid/i.test(message)) return { status: 400, error: "Check the recip mare details.", code: "invalid_input" };
  if (/recip_dates_required/i.test(message)) return { status: 400, error: "Give a conception date, transfer date, or expected foaling date.", code: "invalid_input" };
  if (/recip_donor_is_recip/i.test(message)) return { status: 400, error: "The donor mare cannot be the recip herself.", code: "invalid_input" };
  if (/recip_stay_closed/i.test(message)) return { status: 400, error: "This stay is already checked out.", code: "stay_closed" };
  if (/recip_settled_before_arrival/i.test(message)) return { status: 400, error: "Paid through cannot be before arrival.", code: "invalid_input" };
  if (/recip_name_conflict/i.test(message)) return { status: 409, error: "A recip with that name or tag is already checked in for another client or cross.", code: "recip_conflict" };
  if (/recip_reuse_required/i.test(message)) return { status: 409, error: "That recip was checked out earlier. Choose her from the barn list to use her again.", code: "recip_reuse_required" };
  if (/recip_idempotency_closed/i.test(message)) return { status: 409, error: "That check-in was already used and the stay is closed.", code: "recip_conflict" };
  return null;
}

export async function recipSchemaReady() {
  const probe = await supabase.rpc("repro_check_in_foaling_recip", {
    p_stable_id: null,
    p_created_by: null,
    p_member_horse_id: null,
    p_stay_id: null,
    p_horse_name: null,
    p_tag_number: null,
    p_billing_client_id: null,
    p_day_rate_cents: null,
    p_arrived_on: null,
    p_location_name: null,
    p_notes: null,
    p_sire_name: null,
    p_donor_mare_name: null,
    p_donor_horse_id: null,
    p_stallion_id: null,
    p_conception_date: null,
    p_transfer_date: null,
    p_expected_foaling_date: null,
    p_provider_name: null,
    p_settled_through: null,
    p_idempotency_key: null,
    p_reuse_horse: null,
    p_donor_horse_sent: null,
    p_stallion_id_sent: null,
  });
  if (!probe.error) return true;
  const message = String(probe.error.message ?? "");
  const code = String(probe.error.code ?? "");
  if (["42883", "PGRST202"].includes(code) || /repro_check_in_foaling_recip|Could not find the function/i.test(message)) return false;
  if (/does not exist|schema cache/i.test(message) && /function|repro_check_in_foaling_recip/i.test(message)) return false;
  return true;
}

export async function checkInFoalingRecip(input: {
  stableId: string;
  userId: string;
  memberHorseId?: string | null;
  stayId?: string | null;
  horseName?: string | null;
  tagNumber?: string | null;
  billingClientId?: string | null;
  dayRateCents?: number | null;
  arrivedOn?: string | null;
  locationName?: string | null;
  notes?: string | null;
  sireName: string;
  donorMareName: string;
  donorHorseId?: string | null;
  stallionId?: string | null;
  conceptionDate?: string | null;
  transferDate?: string | null;
  expectedFoalingDate?: string | null;
  providerName?: string | null;
  settledThrough?: string | null;
  idempotencyKey?: string | null;
  reuseHorse?: boolean | null;
  donorHorseSent?: boolean;
  stallionIdSent?: boolean;
}) {
  return supabase.rpc("repro_check_in_foaling_recip", {
    p_stable_id: input.stableId,
    p_created_by: input.userId,
    p_member_horse_id: input.memberHorseId ?? null,
    p_stay_id: input.stayId ?? null,
    p_horse_name: input.horseName ?? null,
    p_tag_number: input.tagNumber ?? null,
    p_billing_client_id: input.billingClientId ?? null,
    p_day_rate_cents: input.dayRateCents ?? null,
    p_arrived_on: input.arrivedOn ?? null,
    p_location_name: input.locationName ?? null,
    p_notes: input.notes ?? null,
    p_sire_name: input.sireName,
    p_donor_mare_name: input.donorMareName,
    p_donor_horse_id: input.donorHorseId ?? null,
    p_stallion_id: input.stallionId ?? null,
    p_conception_date: input.conceptionDate ?? null,
    p_transfer_date: input.transferDate ?? null,
    p_expected_foaling_date: input.expectedFoalingDate ?? null,
    p_provider_name: input.providerName ?? null,
    p_settled_through: input.settledThrough ?? null,
    p_idempotency_key: input.idempotencyKey ?? null,
    p_reuse_horse: input.reuseHorse === true,
    p_donor_horse_sent: input.donorHorseSent === true,
    p_stallion_id_sent: input.stallionIdSent === true,
  });
}

export async function undoFoalingRecip(stableId: string, stayId: string) {
  return supabase.rpc("repro_undo_foaling_recip", {
    p_stable_id: stableId,
    p_stay_id: stayId,
  });
}

export async function loadStay(stableId: string, stayId: string) {
  return supabase.from("repro_boarding_stays").select("*").eq("id", stayId).eq("stable_id", stableId).maybeSingle();
}

export async function openStayForHorse(stableId: string, horseId: string) {
  return supabase
    .from("repro_boarding_stays")
    .select("*")
    .eq("stable_id", stableId)
    .eq("member_horse_id", horseId)
    .is("departed_on", null)
    .order("arrived_on", { ascending: false })
    .limit(1)
    .maybeSingle();
}

export async function resolveFoalingClient(
  stableId: string,
  horseId: string,
  requested: string | null,
  stayClientId: string | null,
) {
  if (requested) {
    const { data } = await supabase.from("billing_clients").select("id,name").eq("id", requested).eq("stable_id", stableId).eq("archived", false).maybeSingle();
    return data ?? null;
  }
  if (stayClientId) {
    const { data } = await supabase.from("billing_clients").select("id,name").eq("id", stayClientId).eq("stable_id", stableId).maybeSingle();
    if (data) return data;
  }
  const { data: owners } = await supabase.from("billing_horse_owners").select("client_id").eq("stable_id", stableId).eq("horse_id", horseId).limit(1);
  const clientId = owners?.[0]?.client_id as string | undefined;
  if (!clientId) return null;
  const { data } = await supabase.from("billing_clients").select("id,name").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  return data ?? null;
}

export async function billStayThrough(stableId: string, stayId: string, throughDate: string | null, userId: string | null) {
  return supabase.rpc("repro_bill_boarding_stay", {
    p_stay_id: stayId,
    p_stable_id: stableId,
    p_through: throughDate,
    p_created_by: userId,
  });
}

export async function loadSettleFloors(stableId: string, stayIds: string[]) {
  const floors = new Map<string, string>();
  const unique = [...new Set(stayIds.filter(Boolean))];
  if (!unique.length) return { floors, error: null as { code?: string; message?: string } | null };
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    for (let from = 0; ; from += 1000) {
      const page = await supabase
        .from("billing_charges")
        .select("id,boarding_stay_id,category,description,service_on")
        .eq("stable_id", stableId)
        .in("boarding_stay_id", chunk)
        .order("id")
        .range(from, from + 999);
      if (page.error) return { floors, error: page.error };
      const rows = (page.data ?? []) as Record<string, unknown>[];
      for (const row of rows) {
        if (!isGeneratedBoardCharge(row)) continue;
        const stayId = String(row.boarding_stay_id);
        const day = dayText(row.service_on);
        if (!day) continue;
        const previous = floors.get(stayId);
        if (!previous || day > previous) floors.set(stayId, day);
      }
      if (rows.length < 1000) break;
    }
  }
  return { floors, error: null as { code?: string; message?: string } | null };
}

export async function settleFloorForStay(stableId: string, stayId: string, billedThrough: string | null) {
  const loaded = await loadSettleFloors(stableId, [stayId]);
  return { floor: clampSettleFloor(billedThrough, loaded.floors.get(stayId) ?? null), error: loaded.error };
}

/** Conditional update so settle cannot race past a concurrent bill-through. */
export async function settleStayThrough(
  stableId: string,
  stayId: string,
  throughDate: string | null,
  expectedBilledThrough: string | null,
) {
  let query = supabase
    .from("repro_boarding_stays")
    .update({ billed_through: throughDate, updated_at: new Date().toISOString() })
    .eq("id", stayId)
    .eq("stable_id", stableId)
    .is("departed_on", null);
  query = expectedBilledThrough ? query.eq("billed_through", expectedBilledThrough) : query.is("billed_through", null);
  return query.select("*").maybeSingle();
}

/** Checkout update stays tied to the billed_through value that was read. */
export async function departStayIfBilledThrough(
  stableId: string,
  stayId: string,
  expectedBilledThrough: string | null,
  patch: Record<string, unknown>,
) {
  let query = supabase
    .from("repro_boarding_stays")
    .update(patch)
    .eq("id", stayId)
    .eq("stable_id", stableId);
  query = expectedBilledThrough ? query.eq("billed_through", expectedBilledThrough) : query.is("billed_through", null);
  return query.select("*").maybeSingle();
}

export function rpcStayMissing(error: { message?: string } | null | undefined) {
  return /stay_not_found/i.test(String(error?.message ?? ""));
}

export function horseLabel(inventory: unknown) {
  return horseName(inventory).slice(0, 120);
}
