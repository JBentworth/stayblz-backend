/**
 * Approved monthly billing schedules. A schedule is a standing rule the owner confirmed.
 * On the chosen day the job only stages a confirm card. Charges, draft invoices, and any
 * send run only after the owner confirms that card for this run.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError, rpc } from "./billing/errors";
import { denverToday } from "./collectionsMath";
import { barnAssistantOn } from "./features";
import { deliverInvoiceEmail } from "./invoiceEmail";
import { preferShortPayToken } from "./billing/payToken";
import { billingPushSaved } from "./billing/alerts";
import type { InvoiceJson } from "./billing/engine";

type Row = Record<string, unknown>;

const RUN_TTL_MS = 24 * 60 * 60_000;

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-schedules-schema", "[barn-assistant] schedule table is not available yet.");
  return true;
}

export async function saveSchedule(input: {
  stableId: string;
  userId: string;
  dayOfMonth: number;
  category: string;
  unitCents: number;
  description?: string;
  sendInvoices?: boolean;
}) {
  const day = input.dayOfMonth;
  if (!Number.isInteger(day) || day < 1 || day > 28) throw new BillingError(400, "invalid_input", "Pick a billing day from 1 to 28.");
  if (!Number.isInteger(input.unitCents) || input.unitCents < 1) throw new BillingError(400, "invalid_input", "Say the monthly amount for each horse.");
  const category = ["training", "board", "vet", "farrier", "other"].includes(input.category) ? input.category : "board";
  const description = (input.description || `${category[0].toUpperCase()}${category.slice(1)}`).slice(0, 200);
  const { data, error } = await supabase
    .from("barn_billing_schedules")
    .insert({
      stable_id: input.stableId,
      created_by: input.userId,
      day_of_month: day,
      category,
      description,
      quantity: 1,
      unit_cents: input.unitCents,
      send_invoices: input.sendInvoices === true,
      active: true,
    })
    .select("*")
    .single();
  if (error) {
    if (missing(error)) throw new BillingError(503, "assistant_unavailable", "Monthly schedules aren't ready yet.");
    throw error;
  }
  return data;
}

export async function listSchedules(stableId: string) {
  const { data, error } = await supabase.from("barn_billing_schedules").select("*").eq("stable_id", stableId).eq("active", true).order("day_of_month");
  if (error) {
    if (missing(error)) return [];
    throw error;
  }
  return data ?? [];
}

async function horseRows(stableId: string) {
  const { data } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).limit(2000);
  return (data ?? []).map((row) => ({
    id: String(row.id),
    name: String((row.inventory as { horseName?: string } | null)?.horseName ?? "Horse"),
  }));
}

async function alreadyStaged(stableId: string, scheduleId: string, today: string) {
  const { data, error } = await supabase
    .from("barn_assistant_actions")
    .select("id,status,payload")
    .eq("stable_id", stableId)
    .eq("kind", "run_schedule")
    .in("status", ["pending", "in_progress", "confirmed", "cancelled"]);
  if (error) {
    if (missing(error)) return false;
    throw error;
  }
  return (data ?? []).some((row) => {
    const payload = row.payload && typeof row.payload === "object" ? (row.payload as Record<string, unknown>) : {};
    return text(payload.scheduleId) === scheduleId && text(payload.runOn) === today;
  });
}

async function stageScheduleRun(schedule: Row, today: string) {
  const stableId = text(schedule.stable_id);
  const scheduleId = text(schedule.id);
  const userId = text(schedule.created_by);
  if (!stableId || !scheduleId || !userId) return false;
  if (text(schedule.last_run_on).slice(0, 10) === today) return false;
  if (await alreadyStaged(stableId, scheduleId, today)) return false;
  const send = schedule.send_invoices === true;
  const { error } = await supabase.from("barn_assistant_actions").insert({
    stable_id: stableId,
    user_id: userId,
    kind: "run_schedule",
    title: "Run this month's billing schedule",
    summary: send
      ? `Confirm to create today's charges and draft invoices, then send those invoices. Nothing is charged or sent until you confirm.`
      : `Confirm to create today's charges and draft invoices. Nothing is charged or sent until you confirm.`,
    payload: { scheduleId, runOn: today, sendInvoices: send },
    expires_at: new Date(Date.now() + RUN_TTL_MS).toISOString(),
  });
  if (error) {
    if (missing(error)) return false;
    throw error;
  }
  return true;
}

export async function executeScheduleRun(stableId: string, userId: string, scheduleId: string, today: string) {
  const { data: schedule, error } = await supabase
    .from("barn_billing_schedules")
    .select("*")
    .eq("id", scheduleId)
    .eq("stable_id", stableId)
    .eq("active", true)
    .maybeSingle();
  if (error) {
    if (missing(error)) throw new BillingError(503, "assistant_unavailable", "Monthly schedules aren't ready yet.");
    throw error;
  }
  if (!schedule) throw new BillingError(404, "not_found", "That billing schedule wasn't found.");
  if (text(schedule.last_run_on).slice(0, 10) === today) return { charges: 0, invoices: 0, sent: 0 };

  const horses = await horseRows(stableId);
  let charges = 0;
  for (const horse of horses) {
    const { error: chargeError } = await supabase.from("billing_charges").insert({
      stable_id: stableId,
      horse_id: horse.id,
      horse_name: horse.name.slice(0, 120),
      category: text(schedule.category) || "board",
      description: text(schedule.description) || "Board",
      quantity: Number(schedule.quantity) || 1,
      unit_cents: Number(schedule.unit_cents) || 0,
      amount_cents: Math.round((Number(schedule.quantity) || 1) * (Number(schedule.unit_cents) || 0)),
      service_on: today,
      created_by: userId,
    });
    if (!chargeError) charges += 1;
  }
  const billed = await rpc<{ invoices?: InvoiceJson[] }>(supabase, "billing_bill_owners", {
    p_stable: stableId,
    p_actor: userId,
    p_through: today,
    p_horses: [],
  });
  const invoices = Array.isArray(billed?.invoices) ? billed.invoices : [];
  let sent = 0;
  if (schedule.send_invoices === true) {
    for (const invoice of invoices) {
      if (!invoice?.id) continue;
      const delivered = await rpc<{ invoice: InvoiceJson & { payToken?: string }; notify: unknown }>(supabase, "billing_invoice_send", {
        p_stable: stableId,
        p_invoice: invoice.id,
        p_actor: userId,
      });
      delivered.invoice.payToken = await preferShortPayToken(delivered.invoice.id, delivered.invoice.payToken);
      billingPushSaved(delivered.notify as never);
      await deliverInvoiceEmail(delivered.invoice);
      sent += 1;
    }
  }
  await supabase.from("barn_billing_schedules").update({ last_run_on: today, updated_at: new Date().toISOString() }).eq("id", scheduleId).eq("stable_id", stableId);
  return { charges, invoices: invoices.length, sent };
}

/** Kept for callers that used to run a schedule immediately. The due job no longer sends. */
export async function runSchedule(schedule: Row, today = denverToday()) {
  const staged = await stageScheduleRun(schedule, today);
  return { charges: 0, invoices: 0, staged };
}

export async function runDueSchedules(now = new Date()) {
  if (!barnAssistantOn()) return { ran: 0 };
  const today = denverToday(now);
  const day = Number(today.slice(8, 10));
  const { data, error } = await supabase.from("barn_billing_schedules").select("*").eq("active", true).eq("day_of_month", day);
  if (error) {
    if (missing(error)) return { ran: 0 };
    throw error;
  }
  let ran = 0;
  for (const row of data ?? []) {
    if (await stageScheduleRun(row as Row, today)) ran += 1;
  }
  return { ran };
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startBarnAssistantSchedules() {
  if (!barnAssistantOn() || timer) return false;
  const tick = () => {
    if (!barnAssistantOn()) return;
    void runDueSchedules().catch(() => undefined);
  };
  timer = setInterval(tick, 60 * 60_000);
  timer.unref?.();
  tick();
  return true;
}
