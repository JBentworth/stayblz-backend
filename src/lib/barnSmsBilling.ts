/**
 * Stayblz Texting charges go through Stayblz invoices and the saved payment method.
 * Monthly billing is per barn, because one account can run more than one barn.
 * A bank charge can stay `processing` until it settles, the same way other Stayblz purchases do.
 */
import { randomBytes } from "node:crypto";
import { supabase } from "./supabase";
import { defaultPaymentMethodId, payInvoice, savedMethod } from "./billing/engine";
import { smsMonthlyPriceCents, smsSetupPriceCents } from "./paidFeatures";
import { SmsError } from "./smsDelivery";

export type TextingCharge =
  | { status: "paid"; invoiceId: string; paymentId: string | null }
  | { status: "processing"; invoiceId: string; paymentId: string | null }
  | { status: "failed"; invoiceId: string; paymentId: string | null; message: string };

function missingSchema(error: { message?: string; code?: string } | null) {
  const message = String(error?.message ?? "");
  return error?.code === "42P01" || error?.code === "PGRST205" || /barn_sms_registrations|does not exist|schema cache/i.test(message);
}

export function isoDate(value: unknown) {
  if (!value) return "";
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString().slice(0, 10);
}

export function addUtcMonth(isoDate: string) {
  const [year, month, day] = isoDate.split("-").map(Number);
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  const lastDay = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
  const safeDay = Math.min(day, lastDay);
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}-${String(safeDay).padStart(2, "0")}`;
}

async function invoiceState(invoiceId: string) {
  const { data } = await supabase.from("billing_invoices").select("id,status,target").eq("id", invoiceId).maybeSingle();
  return data as { id: string; status: string; target?: { purpose?: string; stableId?: string } | string | null } | null;
}

function invoicePurpose(invoice: { target?: { purpose?: string } | string | null } | null) {
  const target = invoice?.target;
  if (!target) return "";
  if (typeof target === "string") {
    try {
      return String((JSON.parse(target) as { purpose?: string }).purpose ?? "");
    } catch {
      return "";
    }
  }
  return String(target.purpose ?? "");
}

export async function invoiceChargeState(invoiceId: string | null) {
  if (!invoiceId) return "open" as const;
  const invoice = await invoiceState(invoiceId);
  if (invoice?.status === "paid") return "paid" as const;
  const { data } = await supabase
    .from("billing_payments")
    .select("id,status")
    .eq("invoice_id", invoiceId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const status = (data as { status?: string } | null)?.status;
  if (status === "pending" || status === "processing") return "processing" as const;
  if (status === "failed") return "failed" as const;
  return "open" as const;
}

async function openPayment(invoiceId: string) {
  const { data } = await supabase
    .from("billing_payments")
    .select("id,status")
    .eq("invoice_id", invoiceId)
    .in("status", ["pending", "processing"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data as { id: string; status: string } | null;
}

async function openStayblzInvoice(accountId: string, stableId: string, amountCents: number, description: string, purpose: string) {
  const number = `SBZ-SMS-${randomBytes(6).toString("hex")}`;
  const { data, error } = await supabase
    .from("billing_invoices")
    .insert({
      number,
      issuer: "stayblz",
      kind: "purchase",
      account_id: accountId,
      bill_to: {},
      target: { stableId, purpose },
      status: "open",
      subtotal_cents: amountCents,
      total_cents: amountCents,
      due_on: new Date().toISOString().slice(0, 10),
      issued_at: new Date().toISOString(),
      memo: description,
    })
    .select("id")
    .single();
  if (error || !data) throw new SmsError(503, "billing_unavailable", "The Stayblz texting charge could not be opened.");
  const line = await supabase.from("billing_invoice_lines").insert({
    invoice_id: data.id,
    position: 0,
    category: "purchase",
    description: description.slice(0, 200),
    quantity: 1,
    unit_cents: amountCents,
    amount_cents: amountCents,
  });
  if (line.error) throw new SmsError(503, "billing_unavailable", "The Stayblz texting charge could not be opened.");
  return data.id as string;
}

async function chargeInvoice(accountId: string, invoiceId: string, key: string): Promise<TextingCharge> {
  const invoice = await invoiceState(invoiceId);
  if (invoice?.status === "paid") return { status: "paid", invoiceId, paymentId: null };
  const waiting = await openPayment(invoiceId);
  if (waiting) return { status: "processing", invoiceId, paymentId: waiting.id };
  const methodId = await defaultPaymentMethodId(accountId);
  if (!methodId) throw new SmsError(402, "PAYMENT_METHOD_REQUIRED", "Add a card or bank account on file before turning on texting.");
  const method = await savedMethod(accountId, methodId);
  const paid = await payInvoice({
    invoiceId,
    payerId: accountId,
    actorId: accountId,
    channel: method.type === "bank" ? "bank" : "card",
    method: { kind: "saved", methodId },
    key,
  });
  const status = paid.payment?.status;
  if (status === "succeeded") return { status: "paid", invoiceId, paymentId: paid.payment?.id ?? null };
  if (status === "processing" || status === "pending") return { status: "processing", invoiceId, paymentId: paid.payment?.id ?? null };
  return {
    status: "failed",
    invoiceId,
    paymentId: paid.payment?.id ?? null,
    message: paid.payment?.failureMessage || "The Stayblz texting charge did not go through.",
  };
}

export async function ensureSetupInvoice(accountId: string, stableId: string, existingInvoiceId: string | null) {
  if (existingInvoiceId) {
    const invoice = await invoiceState(existingInvoiceId);
    if (invoice?.status === "paid" || invoice?.status === "open") return existingInvoiceId;
  }
  return openStayblzInvoice(accountId, stableId, smsSetupPriceCents(), "Stayblz Texting setup", "sms_setup");
}

export async function chargeTextingSetup(accountId: string, invoiceId: string, attempt: number) {
  return chargeInvoice(accountId, invoiceId, `sms-setup-${invoiceId}-${attempt}`);
}

export async function ensureMonthlyInvoice(accountId: string, stableId: string, period: string, existingInvoiceId: string | null) {
  if (existingInvoiceId) {
    const invoice = await invoiceState(existingInvoiceId);
    if ((invoice?.status === "paid" || invoice?.status === "open") && invoicePurpose(invoice) === `sms_month_${period}`) return existingInvoiceId;
  }
  return openStayblzInvoice(accountId, stableId, smsMonthlyPriceCents(), "Stayblz Texting monthly", `sms_month_${period}`);
}

export async function chargeTextingMonth(accountId: string, invoiceId: string, period: string, attempt: number) {
  return chargeInvoice(accountId, invoiceId, `sms-month-${invoiceId}-${period}-${attempt}`);
}

export async function invoicePaid(invoiceId: string | null) {
  if (!invoiceId) return false;
  const invoice = await invoiceState(invoiceId);
  return invoice?.status === "paid";
}

export { missingSchema as registrationSchemaMissing };
