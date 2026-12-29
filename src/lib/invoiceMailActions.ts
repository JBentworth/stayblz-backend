/**
 * Barn Office invoice email actions: email an open invoice, send a reminder, or resend a receipt.
 * Each send needs confirm: true, stays inside one barn, and never reports success unless mail actually left.
 * Autopilot is not used here. Imported open invoices keep their number and status.
 */
import { randomBytes } from "node:crypto";
import { supabase } from "./supabase";
import { BillingError, rpc } from "./billing/errors";
import type { InvoiceJson } from "./billing/engine";
import {
  deliverInvoiceEmail,
  deliverInvoiceReminder,
  deliverReceiptEmail,
  type DeliveryResult,
} from "./invoiceEmail";

export type InvoiceMailAction = "email" | "remind" | "receipt";

export type EmailActions = {
  sendDraft: boolean;
  emailInvoice: boolean;
  sendReminder: boolean;
  resendReceipt: boolean;
  emailOnFile: boolean;
  recipient: string | null;
};

type InvoiceMail = InvoiceJson & {
  payToken?: string;
  clientId?: string | null;
  from?: { name?: string; email?: string };
  lines?: { description?: string; amount?: number; horseName?: string | null }[];
  memo?: string;
};

const DOUBLE_SEND_MS = 120_000;
const EVENT: Record<InvoiceMailAction, string> = {
  email: "invoice.emailed",
  remind: "invoice.reminded",
  receipt: "invoice.receipt_resent",
};

const inflight = new Set<string>();

export function requireConfirm(body: unknown) {
  if (!body || typeof body !== "object" || (body as { confirm?: unknown }).confirm !== true) {
    throw new BillingError(400, "confirm_required", "Confirm this email before it is sent.");
  }
}

function validEmail(value: unknown) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) && raw.length <= 254 ? raw : "";
}

function validToken(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : "";
}

export async function resolveClientEmail(stableId: string, invoice: { billTo?: { email?: string }; clientId?: string | null }) {
  const onInvoice = validEmail(invoice.billTo?.email);
  if (onInvoice) return onInvoice;
  const clientId = typeof invoice.clientId === "string" ? invoice.clientId : "";
  if (!clientId) return "";
  const { data } = await supabase.from("billing_clients").select("email").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  return validEmail(data?.email);
}

export async function emailActionsFor(stableId: string, invoice: InvoiceMail): Promise<EmailActions> {
  const recipient = (await resolveClientEmail(stableId, invoice)) || null;
  const emailOnFile = !!recipient;
  const due = Number(invoice.due) || 0;
  const open = invoice.status === "open" && due > 0;
  return {
    sendDraft: invoice.status === "draft",
    emailInvoice: open && emailOnFile,
    sendReminder: open && emailOnFile,
    resendReceipt: invoice.status === "paid" && emailOnFile,
    emailOnFile,
    recipient,
  };
}

async function loadInvoice(stableId: string, invoiceId: string): Promise<InvoiceMail> {
  const invoice = await rpc<InvoiceMail | null>(supabase, "billing_stable_invoice", { p_stable: stableId, p_invoice: invoiceId });
  if (!invoice) throw new BillingError(404, "invoice_not_found", "That invoice wasn't found.");
  return invoice;
}

async function storedPayToken(stableId: string, invoiceId: string) {
  const { data, error } = await supabase.from("billing_invoices").select("pay_token,status").eq("id", invoiceId).eq("stable_id", stableId).maybeSingle();
  if (error) throw error;
  return { token: validToken(data?.pay_token), status: typeof data?.status === "string" ? data.status : "" };
}

async function ensurePayToken(stableId: string, invoice: InvoiceMail) {
  const existing = validToken(invoice.payToken);
  if (existing) return existing;
  const current = await storedPayToken(stableId, invoice.id);
  if (current.token) {
    invoice.payToken = current.token;
    return current.token;
  }
  const token = randomBytes(32).toString("hex");
  const { data, error } = await supabase
    .from("billing_invoices")
    .update({ pay_token: token, updated_at: new Date().toISOString() })
    .eq("id", invoice.id)
    .eq("stable_id", stableId)
    .eq("status", "open")
    .is("pay_token", null)
    .select("pay_token")
    .maybeSingle();
  if (error) throw error;
  const saved = validToken(data?.pay_token);
  if (saved) {
    invoice.payToken = saved;
    return saved;
  }
  const raced = await storedPayToken(stableId, invoice.id);
  if (raced.token) {
    invoice.payToken = raced.token;
    return raced.token;
  }
  throw new BillingError(409, "invoice_not_payable", "Only unpaid invoices have a pay link.");
}

async function recentSuccess(stableId: string, invoiceId: string, event: string) {
  const since = new Date(Date.now() - DOUBLE_SEND_MS).toISOString();
  const { data, error } = await supabase
    .from("billing_events")
    .select("id,created_at,detail")
    .eq("stable_id", stableId)
    .eq("invoice_id", invoiceId)
    .eq("event", event)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  const row = ((data ?? []) as { detail?: { delivered?: boolean } }[])[0];
  return row?.detail?.delivered === true;
}

async function recordEvent(input: {
  stableId: string;
  actorId: string;
  invoiceId: string;
  event: string;
  detail: Record<string, unknown>;
}) {
  const { error } = await supabase.from("billing_events").insert({
    actor_id: input.actorId,
    stable_id: input.stableId,
    invoice_id: input.invoiceId,
    event: input.event,
    detail: input.detail,
  });
  if (error) console.error("[invoice-mail] history was not recorded after the email left");
}

function failDelivery(result: DeliveryResult, missingEmail: boolean): never {
  if (missingEmail) throw new BillingError(409, "client_email_missing", result.deliveryNote, { delivered: false, deliveryNote: result.deliveryNote });
  if (/isn't set up/i.test(result.deliveryNote)) {
    throw new BillingError(503, "email_unavailable", result.deliveryNote, { delivered: false, deliveryNote: result.deliveryNote });
  }
  throw new BillingError(502, "email_failed", result.deliveryNote, { delivered: false, deliveryNote: result.deliveryNote });
}

async function withSendLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  if (inflight.has(key)) throw new BillingError(409, "send_in_progress", "This email is already being sent. Wait for it to finish.");
  inflight.add(key);
  try {
    return await work();
  } finally {
    inflight.delete(key);
  }
}

async function prepareOpenInvoice(stableId: string, invoice: InvoiceMail) {
  if (invoice.status !== "open" || (Number(invoice.due) || 0) <= 0) {
    throw new BillingError(409, "invoice_not_open", "Only an open invoice with a balance can be emailed.");
  }
  const email = await resolveClientEmail(stableId, invoice);
  if (!email) throw new BillingError(409, "client_email_missing", "This client has no email address on file. Share the pay link instead.", { delivered: false });
  invoice.billTo = { ...(invoice.billTo ?? {}), email };
  await ensurePayToken(stableId, invoice);
  return invoice;
}

export async function sendInvoiceMailAction(input: {
  stableId: string;
  actorId: string;
  invoiceId: string;
  action: InvoiceMailAction;
  confirm: unknown;
}): Promise<{ invoice: InvoiceMail; delivered: true; deliveryNote: string; emailActions: EmailActions }> {
  requireConfirm({ confirm: input.confirm });
  const key = `${input.stableId}:${input.invoiceId}:${input.action}`;
  return withSendLock(key, async () => {
    const invoice = await loadInvoice(input.stableId, input.invoiceId);
    const event = EVENT[input.action];
    if (await recentSuccess(input.stableId, invoice.id, event)) {
      throw new BillingError(409, "already_sent", "This email was just sent. Wait a couple of minutes before sending it again.", { delivered: false });
    }

    let delivery: DeliveryResult;
    if (input.action === "receipt") {
      if (invoice.status !== "paid") throw new BillingError(409, "invoice_not_paid", "Only a paid invoice can resend a receipt.");
      const email = await resolveClientEmail(input.stableId, invoice);
      if (!email) throw new BillingError(409, "client_email_missing", "This client has no email address on file. The receipt was not sent.", { delivered: false });
      invoice.billTo = { ...(invoice.billTo ?? {}), email };
      delivery = await deliverReceiptEmail(invoice, Number(invoice.paid) || Number(invoice.total) || 0);
    } else {
      await prepareOpenInvoice(input.stableId, invoice);
      delivery = input.action === "remind" ? await deliverInvoiceReminder(invoice) : await deliverInvoiceEmail(invoice);
    }

    if (!delivery.delivered) failDelivery(delivery, false);

    await recordEvent({
      stableId: input.stableId,
      actorId: input.actorId,
      invoiceId: invoice.id,
      event,
      detail: { delivered: true, action: input.action, number: invoice.number },
    });

    const fresh = await loadInvoice(input.stableId, invoice.id);
    return {
      invoice: fresh,
      delivered: true,
      deliveryNote: delivery.deliveryNote,
      emailActions: await emailActionsFor(input.stableId, fresh),
    };
  });
}
