/**
 * Barn Office invoice email actions: email an open invoice, send a reminder, or resend a receipt.
 * Each send needs confirm: true, stays inside one barn, and never reports success unless mail actually left.
 * Autopilot is not used here. Imported open invoices keep their number and status.
 * Extra recipients get their own copy of the same invoice and pay link. SMS extras are not accepted:
 * texting still uses only the client's saved phone under the current consent and opt-out rules.
 */
import { supabase } from "./supabase";
import { BillingError, rpc } from "./billing/errors";
import type { InvoiceJson } from "./billing/engine";
import { isPayToken, issuePayToken } from "./billing/payToken";
import {
  deliverInvoiceEmail,
  deliverInvoiceReminder,
  deliverReceiptEmail,
  type DeliveryResult,
} from "./invoiceEmail";

export type InvoiceMailAction = "email" | "remind" | "receipt";

export const MAX_INVOICE_RECIPIENTS = 5;
export const EXTRA_SMS_REASON =
  "Extra invoice texts are not available. Texting still goes only to the client's saved phone, and only when that number has not opted out.";

export type EmailActions = {
  sendDraft: boolean;
  emailInvoice: boolean;
  sendReminder: boolean;
  resendReceipt: boolean;
  emailOnFile: boolean;
  recipient: string | null;
  multiRecipientSend: true;
  maxRecipients: number;
  extraSms: false;
  extraSmsReason: string;
  extraRecipients: string[];
  prefilledEmail: string | null;
  prefilledPhone: string | null;
};

export type RecipientResult = {
  email: string;
  delivered: boolean;
  skipped?: boolean;
  deliveryNote: string;
};

type InvoiceMail = InvoiceJson & {
  payToken?: string;
  clientId?: string | null;
  from?: { name?: string; email?: string };
  lines?: { description?: string; amount?: number; horseName?: string | null }[];
  memo?: string;
  billTo?: { name?: string; email?: string; phone?: string };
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
  return isPayToken(value) ? value : "";
}

export function parseMailRecipients(body: unknown, primaryEmail: string): { emails: string[]; extras: string[]; multi: boolean } {
  const raw = body && typeof body === "object" ? (body as { recipients?: unknown; phones?: unknown; smsRecipients?: unknown }) : {};
  if (raw.phones !== undefined || raw.smsRecipients !== undefined) {
    throw new BillingError(400, "sms_extra_not_allowed", EXTRA_SMS_REASON);
  }
  if (raw.recipients === undefined) {
    return { emails: primaryEmail ? [primaryEmail] : [], extras: [], multi: false };
  }
  if (!Array.isArray(raw.recipients)) throw new BillingError(400, "invalid_recipients", "Send recipients as a list of email addresses.");
  const emails: string[] = [];
  const seen = new Set<string>();
  for (const item of raw.recipients) {
    if (item && typeof item === "object" && ("phone" in item || "sms" in item)) {
      throw new BillingError(400, "sms_extra_not_allowed", EXTRA_SMS_REASON);
    }
    const email = validEmail(typeof item === "string" ? item : item && typeof item === "object" ? (item as { email?: unknown }).email : "");
    if (!email) throw new BillingError(400, "invalid_recipients", "Each recipient needs a valid email address.");
    if (seen.has(email)) continue;
    seen.add(email);
    emails.push(email);
  }
  if (primaryEmail && !seen.has(primaryEmail)) {
    emails.unshift(primaryEmail);
    seen.add(primaryEmail);
  }
  if (emails.length > MAX_INVOICE_RECIPIENTS) {
    throw new BillingError(400, "too_many_recipients", `An invoice can be sent to at most ${MAX_INVOICE_RECIPIENTS} people at once.`);
  }
  const extras = emails.filter((email) => email !== primaryEmail);
  return { emails, extras, multi: true };
}

export async function resolveClientEmail(stableId: string, invoice: { billTo?: { email?: string }; clientId?: string | null }) {
  const onInvoice = validEmail(invoice.billTo?.email);
  if (onInvoice) return onInvoice;
  const clientId = typeof invoice.clientId === "string" ? invoice.clientId : "";
  if (!clientId) return "";
  const { data } = await supabase.from("billing_clients").select("email").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  return validEmail(data?.email);
}

async function resolveClientPhone(stableId: string, invoice: InvoiceMail) {
  const onInvoice = typeof invoice.billTo?.phone === "string" ? invoice.billTo.phone.trim() : "";
  if (onInvoice) return onInvoice;
  const clientId = typeof invoice.clientId === "string" ? invoice.clientId : "";
  if (!clientId) return "";
  const { data } = await supabase.from("billing_clients").select("phone").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  return typeof data?.phone === "string" ? data.phone.trim() : "";
}

export async function rememberedExtraRecipients(stableId: string, invoiceId: string) {
  const { data, error } = await supabase
    .from("billing_events")
    .select("detail,created_at")
    .eq("stable_id", stableId)
    .eq("invoice_id", invoiceId)
    .in("event", ["invoice.emailed", "invoice.reminded"])
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) return [] as string[];
  for (const row of (data ?? []) as { detail?: { extraRecipients?: unknown } }[]) {
    const extras = Array.isArray(row.detail?.extraRecipients) ? row.detail!.extraRecipients!.map(validEmail).filter(Boolean) : [];
    if (extras.length) return extras.slice(0, MAX_INVOICE_RECIPIENTS - 1);
  }
  return [] as string[];
}

export async function invoiceMailActivity(stableId: string, invoiceId: string) {
  const { data, error } = await supabase
    .from("billing_events")
    .select("event,detail,created_at")
    .eq("stable_id", stableId)
    .eq("invoice_id", invoiceId)
    .in("event", ["invoice.emailed", "invoice.reminded", "invoice.receipt_resent", "invoice.sent"])
    .order("created_at", { ascending: false })
    .limit(30);
  if (error) return [];
  return ((data ?? []) as { event: string; detail?: Record<string, unknown>; created_at: string }[]).map((row) => ({
    event: row.event,
    at: row.created_at,
    recipients: Array.isArray(row.detail?.recipients) ? row.detail?.recipients : row.detail?.recipient ? [row.detail.recipient] : [],
    delivered: row.detail?.delivered === true,
  }));
}

export async function emailActionsFor(stableId: string, invoice: InvoiceMail): Promise<EmailActions> {
  const recipient = (await resolveClientEmail(stableId, invoice)) || null;
  const emailOnFile = !!recipient;
  const due = Number(invoice.due) || 0;
  const open = invoice.status === "open" && due > 0;
  const extras = invoice.id ? await rememberedExtraRecipients(stableId, invoice.id) : [];
  return {
    sendDraft: invoice.status === "draft",
    emailInvoice: open && (emailOnFile || extras.length > 0),
    sendReminder: open && (emailOnFile || extras.length > 0),
    resendReceipt: invoice.status === "paid" && emailOnFile,
    emailOnFile,
    recipient,
    multiRecipientSend: true,
    maxRecipients: MAX_INVOICE_RECIPIENTS,
    extraSms: false,
    extraSmsReason: EXTRA_SMS_REASON,
    extraRecipients: extras,
    prefilledEmail: recipient,
    prefilledPhone: (await resolveClientPhone(stableId, invoice)) || null,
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
  const token = await issuePayToken();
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

async function recentDelivered(stableId: string, invoiceId: string, event: string) {
  const since = new Date(Date.now() - DOUBLE_SEND_MS).toISOString();
  const { data, error } = await supabase
    .from("billing_events")
    .select("id,created_at,detail")
    .eq("stable_id", stableId)
    .eq("invoice_id", invoiceId)
    .eq("event", event)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(10);
  if (error) throw error;
  const delivered = new Set<string>();
  let anySuccess = false;
  for (const row of (data ?? []) as { detail?: { delivered?: boolean; recipient?: string; recipients?: { email?: string; delivered?: boolean }[] } }[]) {
    if (row.detail?.delivered === true) anySuccess = true;
    const one = validEmail(row.detail?.recipient);
    if (one && row.detail?.delivered === true) delivered.add(one);
    for (const item of row.detail?.recipients ?? []) {
      const email = validEmail(item.email);
      if (email && item.delivered === true) delivered.add(email);
    }
  }
  return { delivered, anySuccess };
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

async function prepareOpenInvoice(stableId: string, invoice: InvoiceMail, requirePrimary: boolean) {
  if (invoice.status !== "open" || (Number(invoice.due) || 0) <= 0) {
    throw new BillingError(409, "invoice_not_open", "Only an open invoice with a balance can be emailed.");
  }
  const email = await resolveClientEmail(stableId, invoice);
  if (requirePrimary && !email) throw new BillingError(409, "client_email_missing", "This client has no email address on file. Share the pay link instead.", { delivered: false });
  if (email) invoice.billTo = { ...(invoice.billTo ?? {}), email };
  await ensurePayToken(stableId, invoice);
  return invoice;
}

async function deliverOne(action: InvoiceMailAction, invoice: InvoiceMail, email: string, paidAmount: number): Promise<DeliveryResult> {
  const copy = { ...invoice, billTo: { ...(invoice.billTo ?? {}), email } };
  if (action === "receipt") return deliverReceiptEmail(copy, paidAmount);
  if (action === "remind") return deliverInvoiceReminder(copy, email);
  return deliverInvoiceEmail(copy, email);
}

export async function sendInvoiceMailAction(input: {
  stableId: string;
  actorId: string;
  invoiceId: string;
  action: InvoiceMailAction;
  confirm: unknown;
  body?: unknown;
}): Promise<{
  invoice: InvoiceMail;
  delivered: boolean;
  deliveryNote: string;
  emailActions: EmailActions;
  results?: RecipientResult[];
}> {
  requireConfirm({ confirm: input.confirm });
  const key = `${input.stableId}:${input.invoiceId}:${input.action}`;
  return withSendLock(key, async () => {
    const invoice = await loadInvoice(input.stableId, input.invoiceId);
    const event = EVENT[input.action];
    const primary = await resolveClientEmail(input.stableId, invoice);
    const parsed = input.action === "receipt" ? { emails: primary ? [primary] : [], extras: [] as string[], multi: false } : parseMailRecipients(input.body ?? { confirm: input.confirm }, primary);
    const recent = await recentDelivered(input.stableId, invoice.id, event);

    if (!parsed.multi) {
      if (recent.anySuccess) {
        throw new BillingError(409, "already_sent", "This email was just sent. Wait a couple of minutes before sending it again.", { delivered: false });
      }
    }

    let paidAmount = Number(invoice.paid) || Number(invoice.total) || 0;
    if (input.action === "receipt") {
      if (invoice.status !== "paid") throw new BillingError(409, "invoice_not_paid", "Only a paid invoice can resend a receipt.");
      if (!primary) throw new BillingError(409, "client_email_missing", "This client has no email address on file. The receipt was not sent.", { delivered: false });
      invoice.billTo = { ...(invoice.billTo ?? {}), email: primary };
    } else {
      await prepareOpenInvoice(input.stableId, invoice, !parsed.multi);
      if (!parsed.emails.length) {
        throw new BillingError(409, "client_email_missing", "This client has no email address on file. Share the pay link instead.", { delivered: false });
      }
    }

    const targets = parsed.emails.length ? parsed.emails : primary ? [primary] : [];
    const results: RecipientResult[] = [];
    for (const email of targets) {
      if (parsed.multi && recent.delivered.has(email)) {
        results.push({ email, delivered: true, skipped: true, deliveryNote: "This address already received this email." });
        continue;
      }
      const delivery = await deliverOne(input.action, invoice, email, paidAmount);
      results.push({ email, delivered: delivery.delivered, deliveryNote: delivery.deliveryNote });
    }

    if (parsed.multi && results.length && results.every((row) => row.skipped)) {
      throw new BillingError(409, "already_sent", "This email was just sent. Wait a couple of minutes before sending it again.", { delivered: false, results });
    }

    const deliveredCount = results.filter((row) => row.delivered).length;
    if (!parsed.multi) {
      const only = results[0];
      if (!only?.delivered) failDelivery({ delivered: false, deliveryNote: only?.deliveryNote || "The invoice email could not be sent. Share the pay link instead." }, false);
    } else if (deliveredCount === 0) {
      failDelivery({ delivered: false, deliveryNote: results[0]?.deliveryNote || "The invoice email could not be sent. Share the pay link instead." }, false);
    }

    const extras = parsed.extras;
    await recordEvent({
      stableId: input.stableId,
      actorId: input.actorId,
      invoiceId: invoice.id,
      event,
      detail: {
        delivered: deliveredCount > 0,
        action: input.action,
        number: invoice.number,
        recipient: targets[0] ?? null,
        recipients: results,
        extraRecipients: extras,
      },
    });

    const fresh = await loadInvoice(input.stableId, invoice.id);
    const allDelivered = results.every((row) => row.delivered);
    const deliveryNote = parsed.multi
      ? allDelivered
        ? `Invoice emailed to ${results.length} recipient${results.length === 1 ? "" : "s"}.`
        : `Invoice emailed to ${deliveredCount} of ${results.length} recipients.`
      : results[0]?.deliveryNote || "";
    return {
      invoice: fresh,
      delivered: allDelivered,
      deliveryNote: input.action === "remind" && !parsed.multi ? "Payment reminder emailed to the client." : input.action === "receipt" ? "Receipt emailed to the client." : parsed.multi ? deliveryNote : results[0]?.deliveryNote || deliveryNote,
      emailActions: await emailActionsFor(input.stableId, fresh),
      ...(parsed.multi ? { results } : {}),
    };
  });
}

/** Draft Send can mail extra recipients after the invoice is issued. Confirm is not required, matching the current draft Send. */
export async function deliverIssuedInvoice(invoice: InvoiceMail, body: unknown): Promise<{ delivered: boolean; deliveryNote: string; results?: RecipientResult[] }> {
  const primary = validEmail(invoice.billTo?.email);
  const parsed = parseMailRecipients(body, primary);
  if (!parsed.multi) {
    const delivery = await deliverInvoiceEmail(invoice);
    return delivery;
  }
  if (!parsed.emails.length) return { delivered: false, deliveryNote: "This client has no email address on file. Share the pay link instead." };
  const results: RecipientResult[] = [];
  for (const email of parsed.emails) {
    const delivery = await deliverInvoiceEmail({ ...invoice, billTo: { ...(invoice.billTo ?? {}), email } }, email);
    results.push({ email, delivered: delivery.delivered, deliveryNote: delivery.deliveryNote });
  }
  const deliveredCount = results.filter((row) => row.delivered).length;
  return {
    delivered: results.every((row) => row.delivered),
    deliveryNote:
      deliveredCount === results.length
        ? `Invoice emailed to ${results.length} recipient${results.length === 1 ? "" : "s"}.`
        : deliveredCount
          ? `Invoice emailed to ${deliveredCount} of ${results.length} recipients.`
          : results[0]?.deliveryNote || "The invoice email could not be sent. Share the pay link instead.",
    results,
  };
}
