/**
 * Accounts-receivable aging for one barn. Read-only. Reuses collections aging math
 * and America/Denver "today". Open invoices with a balance are grouped by client.
 */
import {
  aging,
  balanceCents,
  bucketOf,
  daysOverdue,
  denverToday,
  openBalance,
  type AgingBucket,
  type CollectionInvoice,
} from "./collectionsMath";
import { loadStableInvoices } from "./collectionsStore";

export const AGING_BUCKETS: { id: AgingBucket; label: string }[] = [
  { id: "current", label: "Current" },
  { id: "d1_30", label: "1–30" },
  { id: "d31_60", label: "31–60" },
  { id: "d61_90", label: "61–90" },
  { id: "d90", label: "90+" },
];

export type AgingInvoiceRow = {
  id: string;
  number: string | null;
  dueOn: string | null;
  daysOverdue: number;
  bucket: AgingBucket;
  bucketLabel: string;
  balanceCents: number;
  totalCents: number;
  paidCents: number;
  status: string;
};

export type AgingClientRow = {
  clientId: string;
  clientName: string;
  outstandingCents: number;
  oldestDays: number;
  invoiceCount: number;
  buckets: Record<AgingBucket, number>;
  invoices: AgingInvoiceRow[];
};

export type AgingReport = {
  asOf: string;
  timeZone: "America/Denver";
  outstandingCents: number;
  invoiceCount: number;
  clientCount: number;
  buckets: Record<AgingBucket, number>;
  clients: AgingClientRow[];
};

const emptyBuckets = (): Record<AgingBucket, number> => ({ current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90: 0 });

const bucketLabel = (bucket: AgingBucket) => AGING_BUCKETS.find((row) => row.id === bucket)?.label ?? bucket;

function invoiceRow(invoice: CollectionInvoice, today: string): AgingInvoiceRow {
  const days = daysOverdue(invoice.dueOn, today);
  const bucket = bucketOf(days);
  return {
    id: invoice.id,
    number: invoice.number,
    dueOn: invoice.dueOn ? invoice.dueOn.slice(0, 10) : null,
    daysOverdue: Math.max(0, days),
    bucket,
    bucketLabel: bucketLabel(bucket),
    balanceCents: balanceCents(invoice),
    totalCents: Math.round(invoice.totalCents),
    paidCents: Math.round(invoice.paidCents),
    status: invoice.status,
  };
}

/** Group open balances by client. Oldest past-due first, then the larger balance. */
export function agingReportFrom(invoices: CollectionInvoice[], today: string): AgingReport {
  const totals = aging(invoices, today);
  const groups = new Map<string, CollectionInvoice[]>();
  for (const invoice of invoices) {
    if (!openBalance(invoice)) continue;
    const list = groups.get(invoice.clientId) ?? [];
    list.push(invoice);
    groups.set(invoice.clientId, list);
  }
  const clients: AgingClientRow[] = [];
  for (const [clientId, list] of groups) {
    const rows = list.map((invoice) => invoiceRow(invoice, today)).sort((a, b) => b.daysOverdue - a.daysOverdue || b.balanceCents - a.balanceCents || String(a.number ?? "").localeCompare(String(b.number ?? "")));
    const buckets = emptyBuckets();
    for (const row of rows) buckets[row.bucket] += row.balanceCents;
    clients.push({
      clientId,
      clientName: list[0]?.clientName || "Client",
      outstandingCents: rows.reduce((sum, row) => sum + row.balanceCents, 0),
      oldestDays: rows.reduce((max, row) => Math.max(max, row.daysOverdue), 0),
      invoiceCount: rows.length,
      buckets,
      invoices: rows,
    });
  }
  clients.sort((a, b) => b.oldestDays - a.oldestDays || b.outstandingCents - a.outstandingCents || a.clientName.localeCompare(b.clientName));
  return {
    asOf: today,
    timeZone: "America/Denver",
    outstandingCents: totals.outstanding,
    invoiceCount: totals.invoiceCount,
    clientCount: totals.clients,
    buckets: totals.buckets,
    clients,
  };
}

export async function agingReport(stableId: string, now = new Date()) {
  const today = denverToday(now);
  const invoices = await loadStableInvoices(stableId);
  return agingReportFrom(invoices, today);
}
