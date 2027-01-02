/**
 * Day-rate billing from horse status. A horse is billed for each day it is in the barn,
 * laid up, or returned. Shipped out, claimed, and sold days are not billed.
 * Writes wait for a confirm card.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";
import { denverToday, money } from "./collectionsMath";

export const HORSE_STATUSES = ["in_barn", "laid_up", "shipped_out", "claimed", "sold", "returned"] as const;
export type HorseBillingStatus = (typeof HORSE_STATUSES)[number];

const BILLABLE = new Set<HorseBillingStatus>(["in_barn", "laid_up", "returned"]);

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-day-rates", "[day-rates] tables are not available yet.");
  return true;
}

export function statusFromWords(text: string): HorseBillingStatus | null {
  const folded = text.toLowerCase();
  if (/\blaid up|layup|lay-up\b/.test(folded)) return "laid_up";
  if (/\bshipped|ship out|shipped out\b/.test(folded)) return "shipped_out";
  if (/\bclaimed\b/.test(folded)) return "claimed";
  if (/\bsold\b/.test(folded)) return "sold";
  if (/\breturned|back in the barn\b/.test(folded)) return "returned";
  if (/\bin the barn|in barn\b/.test(folded)) return "in_barn";
  return null;
}

function addDays(iso: string, days: number) {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function eachDay(from: string, through: string) {
  const days: string[] = [];
  for (let day = from; day <= through; day = addDays(day, 1)) days.push(day);
  return days;
}

export async function loadDayRates(stableId: string) {
  const { data, error } = await supabase.from("barn_day_rates").select("*").eq("stable_id", stableId).maybeSingle();
  if (error && missing(error)) return null;
  if (error) throw error;
  return data;
}

export async function saveDayRates(stableId: string, userId: string, dayRateCents: number, layupRateCents: number | null) {
  if (!Number.isInteger(dayRateCents) || dayRateCents < 1) throw new BillingError(400, "invalid_input", "Say the day rate in dollars.");
  const row = {
    stable_id: stableId,
    day_rate_cents: dayRateCents,
    layup_rate_cents: layupRateCents,
    updated_by: userId,
    updated_at: new Date().toISOString(),
  };
  const existing = await loadDayRates(stableId);
  const saved = existing
    ? await supabase.from("barn_day_rates").update(row).eq("stable_id", stableId)
    : await supabase.from("barn_day_rates").insert(row);
  if (saved.error) {
    if (missing(saved.error)) throw new BillingError(503, "day_rates_unavailable", "Day-rate billing isn't ready yet.");
    throw saved.error;
  }
  return { dayRateCents, layupRateCents };
}

export async function recordHorseStatus(stableId: string, userId: string, horseId: string, status: HorseBillingStatus, startedOn: string) {
  if (!HORSE_STATUSES.includes(status)) throw new BillingError(400, "invalid_input", "Use in barn, laid up, shipped out, claimed, sold, or returned.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startedOn)) throw new BillingError(400, "invalid_input", "Use a date like 2026-12-01.");
  const { data: horse } = await supabase.from("member_horses").select("id").eq("id", horseId).eq("stable_id", stableId).maybeSingle();
  if (!horse) throw new BillingError(404, "not_found", "That horse is not in this barn.");
  const { error } = await supabase.from("barn_horse_status_events").insert({
    stable_id: stableId,
    horse_id: horseId,
    status,
    started_on: startedOn,
    created_by: userId,
  });
  if (error) {
    if (missing(error)) throw new BillingError(503, "day_rates_unavailable", "Day-rate billing isn't ready yet.");
    throw error;
  }
  return { horseId, status, startedOn };
}

function statusOn(events: { status: string; started_on: string }[], day: string): HorseBillingStatus {
  let current: HorseBillingStatus = "in_barn";
  for (const event of events) {
    if (event.started_on <= day && HORSE_STATUSES.includes(event.status as HorseBillingStatus)) current = event.status as HorseBillingStatus;
  }
  return current;
}

export function explainLoadedDayRates(rates: { day_rate_cents?: unknown; layup_rate_cents?: unknown } | null) {
  if (!rates) {
    return "No day rate is saved yet. Say the day rate, for example $95 a day. Laid-up days can use a lower rate. Days a horse is shipped out, claimed, or sold are not billed.";
  }
  const layup = rates.layup_rate_cents == null ? "the same day rate" : money(Number(rates.layup_rate_cents));
  return `The day rate is ${money(Number(rates.day_rate_cents))}. Laid-up days bill ${layup}. A horse is billed only for days it is in the barn, laid up, or returned. Shipped out, claimed, and sold days are left off.`;
}

export async function explainDayRates(stableId: string) {
  return explainLoadedDayRates(await loadDayRates(stableId));
}

export async function previewDayRates(stableId: string, from: string, through: string) {
  const rates = await loadDayRates(stableId);
  if (!rates) throw new BillingError(409, "day_rate_missing", "Save a day rate first.");
  const { data: horses } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).limit(500);
  const { data: events } = await supabase.from("barn_horse_status_events").select("horse_id,status,started_on").eq("stable_id", stableId).order("started_on");
  const lines: { horseId: string; horseName: string; days: number; unitCents: number; amountCents: number; note: string }[] = [];
  for (const horse of horses ?? []) {
    const horseEvents = (events ?? []).filter((event) => event.horse_id === horse.id).map((event) => ({ status: String(event.status), started_on: String(event.started_on).slice(0, 10) }));
    let days = 0;
    let layupDays = 0;
    for (const day of eachDay(from, through)) {
      const status = statusOn(horseEvents, day);
      if (!BILLABLE.has(status)) continue;
      days += 1;
      if (status === "laid_up") layupDays += 1;
    }
    if (!days) continue;
    const inBarnDays = days - layupDays;
    const layupRate = rates.layup_rate_cents == null ? Number(rates.day_rate_cents) : Number(rates.layup_rate_cents);
    const amountCents = inBarnDays * Number(rates.day_rate_cents) + layupDays * layupRate;
    const unitCents = Math.round(amountCents / days);
    lines.push({
      horseId: String(horse.id),
      horseName: String((horse.inventory as { horseName?: string } | null)?.horseName ?? "Horse"),
      days,
      unitCents,
      amountCents,
      note: layupDays ? `${inBarnDays} in barn, ${layupDays} laid up` : `${days} days in the barn`,
    });
  }
  return { from, through, lines, totalCents: lines.reduce((sum, line) => sum + line.amountCents, 0) };
}

export async function accrueDayRates(stableId: string, userId: string, from: string, through: string) {
  const preview = await previewDayRates(stableId, from, through);
  const created: string[] = [];
  for (const line of preview.lines) {
    const inserted = await supabase.from("billing_charges").insert({
      stable_id: stableId,
      horse_id: line.horseId,
      horse_name: line.horseName.slice(0, 120),
      category: "training",
      description: `Day rate ${from} to ${through}: ${line.note}`.slice(0, 200),
      quantity: line.days,
      unit_cents: line.unitCents,
      amount_cents: line.amountCents,
      service_on: through,
      status: "unbilled",
      created_by: userId,
    }).select("id").single();
    if (inserted.data?.id) created.push(String(inserted.data.id));
  }
  return { created: created.length, totalCents: preview.totalCents, through: through || denverToday() };
}

export function monthBounds(today = denverToday()) {
  const from = `${today.slice(0, 8)}01`;
  return { from, through: today };
}
