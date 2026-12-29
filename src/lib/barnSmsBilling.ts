/**
 * Stayblz Texting charges go through Stayblz invoices and the saved payment method.
 * Monthly billing is per barn, because one account can run more than one barn.
 */
import { randomBytes } from "node:crypto";
import { supabase } from "./supabase";
import { defaultPaymentMethodId, payInvoice, savedMethod } from "./billing/engine";
import { smsMonthlyPriceCents, smsSetupPriceCents } from "./paidFeatures";
import { SmsError } from "./smsDelivery";

function missingSchema(error: { message?: string; code?: string } | null) {
  const message = String(error?.message ?? "");
  return error?.code === "42P01" || error?.code === "PGRST205" || /barn_sms_registrations|does not exist|schema cache/i.test(message);
}

async function openStayblzInvoice(accountId: string, stableId: string, amountCents: number, description: string, purpose: string) {
  const number = `SBZ-SMS-${randomBytes(4).toString("hex")}`;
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

async function chargeInvoice(accountId: string, invoiceId: string, key: string) {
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
  if (paid.payment?.status !== "succeeded") {
    throw new SmsError(402, "payment_failed", paid.payment?.failureMessage || "The Stayblz texting charge did not go through.");
  }
  return invoiceId;
}

export async function chargeTextingSetup(accountId: string, stableId: string, existingInvoiceId: string | null) {
  if (existingInvoiceId) {
    const { data } = await supabase.from("billing_invoices").select("id,status").eq("id", existingInvoiceId).maybeSingle();
    if (data?.status === "paid") return existingInvoiceId;
    if (data?.status === "open") return chargeInvoice(accountId, existingInvoiceId, `sms-setup-${stableId}`);
  }
  const invoiceId = await openStayblzInvoice(accountId, stableId, smsSetupPriceCents(), "Stayblz Texting setup", "sms_setup");
  return chargeInvoice(accountId, invoiceId, `sms-setup-${stableId}`);
}

export async function chargeTextingMonth(accountId: string, stableId: string, period: string) {
  const invoiceId = await openStayblzInvoice(accountId, stableId, smsMonthlyPriceCents(), "Stayblz Texting monthly", `sms_month_${period}`);
  try {
    await chargeInvoice(accountId, invoiceId, `sms-month-${stableId}-${period}`);
    return { invoiceId, paid: true as const };
  } catch (error) {
    if (error instanceof SmsError && error.code === "payment_failed") return { invoiceId, paid: false as const };
    throw error;
  }
}

export { missingSchema as registrationSchemaMissing };
