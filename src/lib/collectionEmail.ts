/**
 * Autopilot emails a client only after the barn stores a fresh opt-in.
 * Delivery reuses the invoice-email reminder path: recipient, pay token, template, reply-to, and footer.
 */
import { supabase } from "./supabase";
import { isPayToken, issuePayToken } from "./billing/payToken";
import type { InvoiceJson } from "./billing/engine";
import { reminderEmailContent } from "./invoiceEmail";
import { sendTransactionalEmail } from "./transactionalEmail";

export type CollectionDelivery = { delivered: boolean; deliveryNote: string };

function validEmail(value: unknown) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) && raw.length <= 254 ? raw : "";
}

async function storedPayToken(stableId: string, invoiceId: string) {
  const { data } = await supabase.from("billing_invoices").select("pay_token").eq("id", invoiceId).eq("stable_id", stableId).maybeSingle();
  return isPayToken(data?.pay_token) ? String(data.pay_token) : "";
}

async function ensurePayToken(stableId: string, invoiceId: string, current: unknown) {
  if (isPayToken(current)) return String(current);
  const existing = await storedPayToken(stableId, invoiceId);
  if (existing) return existing;
  const token = await issuePayToken();
  const { data } = await supabase
    .from("billing_invoices")
    .update({ pay_token: token, updated_at: new Date().toISOString() })
    .eq("id", invoiceId)
    .eq("stable_id", stableId)
    .eq("status", "open")
    .is("pay_token", null)
    .select("pay_token")
    .maybeSingle();
  if (isPayToken(data?.pay_token)) return String(data.pay_token);
  return storedPayToken(stableId, invoiceId);
}

export async function deliverAutopilotEmail(input: {
  stableId: string;
  clientId: string;
  invoiceId: string;
}): Promise<CollectionDelivery> {
  const { data: invoice } = await supabase
    .from("billing_invoices")
    .select("id,number,status,due_on,total_cents,amount_paid_cents,bill_to,pay_token,client_id")
    .eq("id", input.invoiceId)
    .eq("stable_id", input.stableId)
    .eq("issuer", "stable")
    .maybeSingle();
  if (!invoice || invoice.status !== "open") {
    return { delivered: false, deliveryNote: "That invoice is not open." };
  }
  const bill = invoice.bill_to && typeof invoice.bill_to === "object" ? (invoice.bill_to as { name?: string; email?: string }) : {};
  const { data: client } = await supabase.from("billing_clients").select("name,email").eq("id", input.clientId).eq("stable_id", input.stableId).maybeSingle();
  const to = validEmail(client?.email) || validEmail(bill.email);
  if (!to) return { delivered: false, deliveryNote: "This client has no email address on file." };
  const token = await ensurePayToken(input.stableId, input.invoiceId, invoice.pay_token);
  if (!token) return { delivered: false, deliveryNote: "This invoice has no pay link yet." };
  const { data: stable } = await supabase.from("member_stables").select("name").eq("id", input.stableId).maybeSingle();
  const { data: merchant } = await supabase.from("billing_merchants").select("email,legal_name").eq("stable_id", input.stableId).maybeSingle();
  const due = Math.max(0, (Number(invoice.total_cents) || 0) - (Number(invoice.amount_paid_cents) || 0));
  const barnEmail = validEmail(merchant?.email);
  const mail: InvoiceJson & { payToken?: string; from?: { name?: string; email?: string } } = {
    id: String(invoice.id),
    number: typeof invoice.number === "string" ? invoice.number : null,
    issuer: "stable",
    kind: "stable",
    status: "open",
    stableId: input.stableId,
    stableName: String(stable?.name || "Your barn"),
    accountId: null,
    subscriptionId: null,
    catalogId: null,
    billTo: { name: String(bill.name || client?.name || "there"), email: to },
    total: Number(invoice.total_cents) || 0,
    paid: Number(invoice.amount_paid_cents) || 0,
    due,
    dueOn: typeof invoice.due_on === "string" ? invoice.due_on : null,
    payToken: token,
    from: { name: String(merchant?.legal_name || stable?.name || "Your barn"), email: barnEmail },
  };
  const content = reminderEmailContent(mail, token);
  const result = await sendTransactionalEmail({
    to,
    subject: content.subject,
    text: content.text,
    html: content.html,
    ...(barnEmail ? { replyTo: barnEmail } : {}),
  });
  if (result.sent) return { delivered: true, deliveryNote: "Reminder emailed to the client." };
  if (result.reason === "off" || result.reason === "test") {
    return { delivered: false, deliveryNote: "Email isn't set up. The reminder was not sent." };
  }
  return { delivered: false, deliveryNote: "The reminder email could not be sent." };
}
