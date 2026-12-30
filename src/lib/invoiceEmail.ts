/**
 * Invoice and receipt mail for Barn Office. Sending happens only after the barn owner or a manager
 * presses Send. Saving a draft never emails. A missing client email is reported and does not fail the send.
 */
import { money } from "./billing/alerts";
import type { InvoiceJson, PayResult } from "./billing/engine";
import { siteOrigin } from "./site";
import { isPayToken } from "./billing/payToken";
import { escapeHtml, sendTransactionalEmail, stayblzEmailHtml } from "./transactionalEmail";

export type DeliveryResult = { delivered: boolean; deliveryNote: string };

type InvoiceMail = InvoiceJson & {
  payToken?: string;
  from?: { name?: string; email?: string };
  lines?: { description?: string; amount?: number; horseName?: string | null }[];
  memo?: string;
};

function clientEmail(invoice: InvoiceMail) {
  const raw = typeof invoice.billTo?.email === "string" ? invoice.billTo.email.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) && raw.length <= 254 ? raw : "";
}

function barnName(invoice: InvoiceMail) {
  return String(invoice.from?.name || invoice.stableName || "Your barn").trim() || "Your barn";
}

function payUrl(token: string) {
  return `${siteOrigin()}/pay/${token}`;
}

function dueLabel(invoice: InvoiceMail) {
  return invoice.dueOn ? String(invoice.dueOn).slice(0, 10) : "on receipt";
}

const IMPORT_NOTE = /(?:^|\s)Imported from QuickBooks\. Not sent\.(?=\s|$)/gi;

/** Client-facing copy of an invoice memo. The barn still sees the stored import note. */
export function clientFacingMemo(memo: unknown) {
  if (typeof memo !== "string") return "";
  return memo.replace(IMPORT_NOTE, " ").replace(/\s+/g, " ").trim().slice(0, 1000);
}

export function clientFacingInvoice<T extends object>(invoice: T): T {
  if (!invoice || typeof invoice !== "object") return invoice;
  return { ...invoice, memo: clientFacingMemo((invoice as { memo?: unknown }).memo) };
}

function lineRows(invoice: InvoiceMail) {
  const lines = Array.isArray(invoice.lines) ? invoice.lines : [];
  if (!lines.length) return "";
  const rows = lines
    .map((line) => {
      const name = String(line.description || "Charge").slice(0, 200);
      const horse = line.horseName ? ` · ${String(line.horseName).slice(0, 80)}` : "";
      return `<tr><td style="padding:8px 0;border-bottom:1px solid #eef1ef;font:14px/1.5 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">${escapeHtml(name + horse)}</td><td align="right" style="padding:8px 0;border-bottom:1px solid #eef1ef;font:14px/1.5 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#12181a;white-space:nowrap;">${escapeHtml(money(Number(line.amount) || 0))}</td></tr>`;
    })
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px;">${rows}</table>`;
}

export function invoiceEmailContent(invoice: InvoiceMail, token: string) {
  const barn = barnName(invoice);
  const number = invoice.number || "Invoice";
  const amount = money(Number(invoice.due ?? invoice.total) || 0);
  const due = dueLabel(invoice);
  const url = payUrl(token);
  const who = String(invoice.billTo?.name || "there").trim() || "there";
  const memo = clientFacingMemo(invoice.memo);
  const subject = `${barn}: invoice ${number} for ${amount}`;
  const text = [
    `Hi ${who},`,
    "",
    `${barn} sent invoice ${number} for ${amount}, due ${due}.`,
    memo ? `Note: ${memo}` : "",
    "",
    `Pay this invoice: ${url}`,
    "",
    "If you already paid, you can ignore this email.",
  ]
    .filter((line, i, all) => line !== "" || all[i - 1] !== "")
    .join("\n");
  const bodyHtml =
    `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">Hi ${escapeHtml(who)}, ${escapeHtml(barn)} sent invoice ${escapeHtml(number)} for <strong>${escapeHtml(amount)}</strong>, due ${escapeHtml(due)}.</p>` +
    lineRows(invoice) +
    (memo
      ? `<p style="margin:0 0 18px;font:14px/1.6 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">${escapeHtml(memo)}</p>`
      : "") +
    `<p style="margin:0 0 8px;font:700 22px/1.2 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#12181a;">${escapeHtml(amount)}</p>`;
  const html = stayblzEmailHtml({
    preview: `${barn} sent invoice ${number} for ${amount}.`,
    kicker: "Invoice",
    title: `Invoice ${number}`,
    bodyHtml,
    buttonLabel: "Pay this invoice",
    buttonUrl: url,
    footer: "If you already paid, you can ignore this email. Questions go to the barn that sent the bill.",
  });
  return { subject, text, html, url };
}

export function reminderEmailContent(invoice: InvoiceMail, token: string) {
  const barn = barnName(invoice);
  const number = invoice.number || "Invoice";
  const amount = money(Number(invoice.due ?? invoice.total) || 0);
  const due = dueLabel(invoice);
  const url = payUrl(token);
  const who = String(invoice.billTo?.name || "there").trim() || "there";
  const subject = `${barn}: reminder for invoice ${number} — ${amount} still open`;
  const text = [
    `Hi ${who},`,
    "",
    `${barn} is reminding you that invoice ${number} still has ${amount} open, due ${due}.`,
    "",
    `Pay this invoice: ${url}`,
    "",
    "If you already paid, you can ignore this email.",
  ].join("\n");
  const html = stayblzEmailHtml({
    preview: `${barn}: ${amount} is still open on invoice ${number}.`,
    kicker: "Payment reminder",
    title: `Invoice ${number}`,
    bodyHtml:
      `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">Hi ${escapeHtml(who)}, ${escapeHtml(barn)} is reminding you that invoice ${escapeHtml(number)} still has <strong>${escapeHtml(amount)}</strong> open, due ${escapeHtml(due)}.</p>` +
      lineRows(invoice) +
      `<p style="margin:0 0 8px;font:700 22px/1.2 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#12181a;">${escapeHtml(amount)}</p>`,
    buttonLabel: "Pay this invoice",
    buttonUrl: url,
    footer: "If you already paid, you can ignore this email. Questions go to the barn that sent the bill.",
  });
  return { subject, text, html, url };
}

export function receiptEmailContent(invoice: InvoiceMail, amountCents: number, fees?: { serviceFeeCents?: number; cardSurchargeCents?: number }) {
  const barn = barnName(invoice);
  const number = invoice.number || "Invoice";
  const amount = money(amountCents);
  const who = String(invoice.billTo?.name || "there").trim() || "there";
  const paidInFull = invoice.status === "paid" || Number(invoice.due) === 0;
  const subject = paidInFull ? `Receipt: ${barn} invoice ${number} is paid` : `Receipt: ${amount} paid to ${barn}`;
  const receiptUrl = `${siteOrigin()}/billing`;
  const text = [
    `Hi ${who},`,
    "",
    paidInFull
      ? `${barn} received ${amount} for invoice ${number}. This invoice is paid.`
      : `${barn} received ${amount} for invoice ${number}.`,
    "",
    ...(fees?.serviceFeeCents ? [`Service fee: ${money(fees.serviceFeeCents)}`] : []),
    ...(fees?.cardSurchargeCents ? [`Credit card surcharge: ${money(fees.cardSurchargeCents)}`] : []),
    `Stayblz: ${receiptUrl}`,
  ].join("\n");
  const html = stayblzEmailHtml({
    preview: `${barn} received ${amount} for invoice ${number}.`,
    kicker: "Receipt",
    title: paidInFull ? "Invoice paid" : "Payment received",
    bodyHtml: `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">Hi ${escapeHtml(who)}, ${escapeHtml(barn)} received <strong>${escapeHtml(amount)}</strong> for invoice ${escapeHtml(number)}${paidInFull ? ". This invoice is paid." : "."}</p>${fees?.serviceFeeCents ? `<p style="margin:0 0 8px;">Service fee: ${escapeHtml(money(fees.serviceFeeCents))}</p>` : ""}${fees?.cardSurchargeCents ? `<p style="margin:0 0 8px;">Credit card surcharge: ${escapeHtml(money(fees.cardSurchargeCents))}</p>` : ""}`,
    buttonLabel: "Open Stayblz",
    buttonUrl: receiptUrl,
    footer: "Keep this email as your receipt. Questions go to the barn that sent the bill.",
  });
  return { subject, text, html };
}

function mailFailure(kind: "invoice" | "reminder" | "receipt", reason?: string): DeliveryResult {
  if (reason === "off" || reason === "test") {
    if (kind === "receipt") return { delivered: false, deliveryNote: "Email isn't set up. The receipt was not sent." };
    if (kind === "reminder") return { delivered: false, deliveryNote: "Email isn't set up. The reminder was not sent." };
    return { delivered: false, deliveryNote: "Email isn't set up. Share the pay link instead." };
  }
  if (kind === "receipt") return { delivered: false, deliveryNote: "The receipt email could not be sent." };
  if (kind === "reminder") return { delivered: false, deliveryNote: "The reminder email could not be sent." };
  return { delivered: false, deliveryNote: "The invoice email could not be sent. Share the pay link instead." };
}

export async function deliverInvoiceEmail(invoice: InvoiceMail): Promise<DeliveryResult> {
  const to = clientEmail(invoice);
  if (!to) return { delivered: false, deliveryNote: "This client has no email address on file. Share the pay link instead." };
  const token = isPayToken(invoice.payToken) ? invoice.payToken : "";
  if (!token) return { delivered: false, deliveryNote: "This invoice has no pay link yet. Send it first, then share the link." };
  const content = invoiceEmailContent(invoice, token);
  const result = await sendTransactionalEmail({ to, subject: content.subject, text: content.text, html: content.html });
  if (result.sent) return { delivered: true, deliveryNote: "Invoice emailed to the client." };
  return mailFailure("invoice", result.reason);
}

export async function deliverInvoiceReminder(invoice: InvoiceMail): Promise<DeliveryResult> {
  const to = clientEmail(invoice);
  if (!to) return { delivered: false, deliveryNote: "This client has no email address on file. Share the pay link instead." };
  const token = isPayToken(invoice.payToken) ? invoice.payToken : "";
  if (!token) return { delivered: false, deliveryNote: "This invoice has no pay link yet. Email the invoice first, then send a reminder." };
  const content = reminderEmailContent(invoice, token);
  const result = await sendTransactionalEmail({ to, subject: content.subject, text: content.text, html: content.html });
  if (result.sent) return { delivered: true, deliveryNote: "Payment reminder emailed to the client." };
  return mailFailure("reminder", result.reason);
}

export async function deliverReceiptEmail(invoice: InvoiceMail, amountCents: number): Promise<DeliveryResult> {
  const to = clientEmail(invoice);
  if (!to) return { delivered: false, deliveryNote: "This client has no email address on file. The receipt was not sent." };
  const content = receiptEmailContent(invoice, amountCents);
  const result = await sendTransactionalEmail({ to, subject: content.subject, text: content.text, html: content.html });
  if (result.sent) return { delivered: true, deliveryNote: "Receipt emailed to the client." };
  return mailFailure("receipt", result.reason);
}

/** Receipt after a successful payment. A missing email or a mailer that is off is ignored. */
export async function deliverInvoiceReceipt(result: PayResult) {
  const invoice = result.invoice as InvoiceMail;
  if (invoice.issuer !== "stable") return;
  if (result.payment.status !== "succeeded") return;
  const to = clientEmail(invoice);
  if (!to) return;
  const paid = result.payment as { amount: number; serviceFee?: number; cardSurcharge?: number };
  const content = receiptEmailContent(invoice, paid.amount, { serviceFeeCents: paid.serviceFee, cardSurchargeCents: paid.cardSurcharge });
  await sendTransactionalEmail({ to, subject: content.subject, text: content.text, html: content.html });
}
