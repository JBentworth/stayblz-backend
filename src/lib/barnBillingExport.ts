/**
 * Barn Office invoice, payment, and aging exports. CSV stays as it was.
 * Excel uses the same invoice and payment filters, with currency and date cells.
 */
import { supabase } from "./supabase";
import { rpc } from "./billing/errors";
import type { InvoiceJson } from "./billing/engine";
import * as input from "./billing/input";
import { denverToday } from "./collectionsMath";
import { agingReport, AGING_BUCKETS, type AgingReport } from "./barnAging";
import { buildXlsx, type Cell, type Sheet } from "./simpleXlsx";

export type PaymentExportRow = {
  createdAt: string;
  invoiceNumber: string;
  client: string;
  clientEmail: string;
  channel: string;
  method: { brand?: string; last4?: string; bankName?: string };
  offlineKind: string | null;
  reference: string;
  amount: number;
  fee: number;
  net: number;
  refunded: number;
  status: string;
  test: boolean;
};

export type ExportKind = "payments" | "invoices" | "aging";

const INVOICE_HEAD = ["Invoice", "Status", "Client", "Client email", "Issued", "Due", "Total", "Paid", "Refunded", "Balance"];
const PAYMENT_HEAD = ["Date", "Invoice", "Client", "Client email", "Paid by", "Reference", "Amount", "Stayblz fee", "Net", "Refunded", "Status", "Test"];

export function paidBy(payment: PaymentExportRow) {
  return payment.channel === "offline"
    ? (payment.offlineKind ?? "offline")
    : `${payment.channel}${payment.method.last4 ? ` ${payment.method.brand || payment.method.bankName || ""} •${payment.method.last4}` : ""}`;
}

export function dayOf(value: unknown) {
  const text = String(value ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

export async function barnName(stableId: string) {
  const { data } = await supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle();
  return String(data?.name ?? "").trim() || "Barn";
}

export function exportFileName(barn: string, kind: string, day: string, ext: "csv" | "xlsx") {
  const slug = barn.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "barn";
  return `${slug}-${kind}-${day}.${ext}`;
}

export async function loadInvoiceExport(stableId: string, from: string | null, to: string | null) {
  const list = await rpc<InvoiceJson[]>(supabase, "billing_stable_invoices", { p_stable: stableId, p_status: null, p_client: null, p_limit: 200, p_before: null });
  return list
    .filter((invoice) => invoice.status !== "draft")
    .filter((invoice) => (!from || String(invoice.issuedAt ?? "").slice(0, 10) >= from) && (!to || String(invoice.issuedAt ?? "").slice(0, 10) <= to));
}

export async function loadPaymentExport(stableId: string, from: string | null, to: string | null) {
  return rpc<PaymentExportRow[]>(supabase, "billing_stable_payments", { p_stable: stableId, p_limit: 5000, p_from: from, p_to: to });
}

export function invoiceCsvRows(list: InvoiceJson[]) {
  return list.map((invoice) => [
    invoice.number,
    invoice.status,
    invoice.billTo?.name,
    invoice.billTo?.email,
    String(invoice.issuedAt ?? "").slice(0, 10),
    invoice.dueOn,
    input.dollars(invoice.total),
    input.dollars(invoice.paid),
    input.dollars(Number(invoice.refunded ?? 0)),
    input.dollars(Math.max(0, invoice.total - invoice.paid)),
  ]);
}

export function paymentCsvRows(list: PaymentExportRow[]) {
  return list.map((payment) => [
    payment.createdAt.slice(0, 10),
    payment.invoiceNumber,
    payment.client,
    payment.clientEmail,
    paidBy(payment),
    payment.reference,
    input.dollars(payment.amount),
    input.dollars(payment.fee),
    input.dollars(payment.net),
    input.dollars(payment.refunded),
    payment.status,
    payment.test ? "yes" : "no",
  ]);
}

export function csvBody(head: string[], rows: unknown[][]) {
  return [head.join(","), ...rows.map((row) => row.map(input.csvCell).join(","))].join("\r\n") + "\r\n";
}

function dateCell(value: unknown): Cell {
  const day = dayOf(value);
  return day ? { date: day } : "";
}

function moneyCell(cents: number): Cell {
  return { currencyCents: cents };
}

export function invoiceSheet(list: InvoiceJson[]): Sheet {
  return {
    name: "Invoices",
    columns: [14, 12, 22, 26, 12, 12, 12, 12, 12, 12],
    freeze: { row: 1, col: 0 },
    boldHeader: true,
    rows: [
      INVOICE_HEAD,
      ...list.map((invoice) => [
        invoice.number ?? "",
        invoice.status,
        invoice.billTo?.name ?? "",
        invoice.billTo?.email ?? "",
        dateCell(invoice.issuedAt),
        dateCell(invoice.dueOn),
        moneyCell(invoice.total),
        moneyCell(invoice.paid),
        moneyCell(Number(invoice.refunded ?? 0)),
        moneyCell(Math.max(0, invoice.total - invoice.paid)),
      ]),
    ],
  };
}

export function paymentSheet(list: PaymentExportRow[]): Sheet {
  return {
    name: "Payments",
    columns: [12, 14, 22, 26, 22, 16, 12, 12, 12, 12, 12, 8],
    freeze: { row: 1, col: 0 },
    boldHeader: true,
    rows: [
      PAYMENT_HEAD,
      ...list.map((payment) => [
        dateCell(payment.createdAt),
        payment.invoiceNumber,
        payment.client,
        payment.clientEmail,
        paidBy(payment),
        payment.reference,
        moneyCell(payment.amount),
        moneyCell(payment.fee),
        moneyCell(payment.net),
        moneyCell(payment.refunded),
        payment.status,
        payment.test ? "yes" : "no",
      ]),
    ],
  };
}

export function agingSheets(report: AgingReport): Sheet[] {
  const summary: Sheet = {
    name: "Summary",
    columns: [22, 16, 16],
    freeze: { row: 1, col: 0 },
    boldHeader: true,
    rows: [
      ["Aging", "Amount", "As of"],
      ["Outstanding", { currencyCents: report.outstandingCents }, { date: report.asOf }],
      ["Open invoices", report.invoiceCount, ""],
      ["Clients", report.clientCount, ""],
      ...AGING_BUCKETS.map((bucket) => [bucket.label, { currencyCents: report.buckets[bucket.id] }, ""]),
    ],
  };
  const clients: Sheet = {
    name: "Clients",
    columns: [24, 12, 12, 12, 12, 12, 12, 12, 12],
    freeze: { row: 1, col: 0 },
    boldHeader: true,
    rows: [
      ["Client", "Current", "1-30", "31-60", "61-90", "90+", "Total", "Oldest days", "Invoices"],
      ...report.clients.map((client) => [
        client.clientName,
        { currencyCents: client.buckets.current },
        { currencyCents: client.buckets.d1_30 },
        { currencyCents: client.buckets.d31_60 },
        { currencyCents: client.buckets.d61_90 },
        { currencyCents: client.buckets.d90 },
        { currencyCents: client.outstandingCents },
        client.oldestDays,
        client.invoiceCount,
      ]),
    ],
  };
  const invoices: Sheet = {
    name: "Invoices",
    columns: [24, 14, 12, 14, 12, 12, 12, 12],
    freeze: { row: 1, col: 0 },
    boldHeader: true,
    rows: [
      ["Client", "Invoice", "Due", "Days past due", "Bucket", "Balance", "Total", "Paid"],
      ...report.clients.flatMap((client) =>
        client.invoices.map((invoice) => [
          client.clientName,
          invoice.number ?? "",
          dateCell(invoice.dueOn),
          invoice.daysOverdue,
          invoice.bucketLabel,
          { currencyCents: invoice.balanceCents },
          { currencyCents: invoice.totalCents },
          { currencyCents: invoice.paidCents },
        ]),
      ),
    ],
  };
  return [summary, clients, invoices];
}

export async function invoicesXlsx(stableId: string, from: string | null, to: string | null) {
  return buildXlsx([invoiceSheet(await loadInvoiceExport(stableId, from, to))]);
}

export async function paymentsXlsx(stableId: string, from: string | null, to: string | null) {
  return buildXlsx([paymentSheet(await loadPaymentExport(stableId, from, to))]);
}

export async function agingXlsx(stableId: string, now = new Date()) {
  return buildXlsx(agingSheets(await agingReport(stableId, now)));
}

export function bankSheet(rows: { bookedOn: string; name: string; amountCents: number; category: string; horseName: string; personal: boolean; excluded: boolean }[]): Sheet {
  return {
    name: "Bank",
    columns: [12, 28, 12, 18, 18, 10, 10],
    freeze: { row: 1, col: 0 },
    boldHeader: true,
    rows: [
      ["Date", "Name", "Amount", "Category", "Horse", "Personal", "Excluded"],
      ...rows.map((row) => [
        dateCell(row.bookedOn),
        row.name,
        { currencyCents: row.amountCents },
        row.category,
        row.horseName,
        row.personal ? "yes" : "no",
        row.excluded ? "yes" : "no",
      ]),
    ],
  };
}

export function bankXlsx(rows: { bookedOn: string; name: string; amountCents: number; category: string; horseName: string; personal: boolean; excluded: boolean }[]) {
  return buildXlsx([bankSheet(rows)]);
}

export { INVOICE_HEAD, PAYMENT_HEAD, denverToday };
