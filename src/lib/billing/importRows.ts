/**
 * Plans a client or invoice import before anything is written.
 * Fields match the add-client form and a stable invoice: name, email, phone,
 * company, notes, and invoice lines with dates and amounts. Nothing here invents a column.
 */

export const CLIENT_FIELDS = ["name", "email", "phone", "company", "notes"] as const;
export type ClientField = (typeof CLIENT_FIELDS)[number];

export const INVOICE_FIELDS = [
  "clientName",
  "clientEmail",
  "clientPhone",
  "externalNumber",
  "issuedOn",
  "dueOn",
  "description",
  "amount",
  "paid",
  "balance",
  "notes",
] as const;
export type InvoiceField = (typeof INVOICE_FIELDS)[number];

export const MAX_IMPORT_ROWS = 5000;
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const IMPORT_BATCH = 500;

const CLIENT_ALIASES: Record<ClientField, string[]> = {
  name: ["name", "client", "client name", "customer", "customer name", "owner", "bill to"],
  email: ["email", "e-mail", "client email", "customer email", "email address"],
  phone: ["phone", "telephone", "mobile", "cell", "client phone", "phone number"],
  company: ["company", "partnership", "company or partnership", "business", "farm"],
  notes: ["notes", "note", "private notes", "memo", "comments"],
};

const INVOICE_ALIASES: Record<InvoiceField, string[]> = {
  clientName: ["client name", "client", "customer", "customer name", "bill to", "name"],
  clientEmail: ["client email", "email", "e-mail", "customer email"],
  clientPhone: ["client phone", "phone", "telephone", "mobile"],
  externalNumber: ["invoice number", "original invoice number", "number", "inv no", "invoice #", "invoice no"],
  issuedOn: ["issue date", "invoice date", "issued", "date", "issued on"],
  dueOn: ["due date", "due", "due on"],
  description: ["description", "line", "line item", "item", "memo line"],
  amount: ["amount", "line amount", "total", "invoice amount"],
  paid: ["amount paid", "amount already paid", "paid", "payments"],
  balance: ["balance", "balance due", "amount due", "outstanding", "open balance"],
  notes: ["notes", "note", "memo", "private notes"],
};

export interface ExistingClient {
  id: string;
  name: string;
  email: string;
  phone: string;
  archived?: boolean;
}

export interface ClientDraft {
  name: string;
  email: string;
  phone: string;
  company: string;
  notes: string;
}

export type RowStatus = "ready" | "error" | "duplicate";

export interface ClientPlanRow {
  index: number;
  status: RowStatus;
  reason: string;
  client?: ClientDraft;
  matchId?: string;
}

export interface InvoiceLineDraft {
  description: string;
  amountCents: number;
}

export interface InvoiceDraft {
  key: string;
  externalNumber: string;
  clientName: string;
  clientEmail: string;
  clientPhone: string;
  clientId: string | null;
  newClient: ClientDraft | null;
  issuedOn: string;
  dueOn: string;
  notes: string;
  lines: InvoiceLineDraft[];
  totalCents: number;
  paidCents: number;
  balanceCents: number;
}

export interface InvoicePlanRow {
  key: string;
  status: RowStatus;
  reason: string;
  externalNumber: string;
  invoice?: InvoiceDraft;
  rows: number[];
}

const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function digits(value: string) {
  const n = value.replace(/\D/g, "");
  return n.length > 10 ? n.slice(-10) : n;
}

export function suggestField<T extends string>(header: string, aliases: Record<T, string[]>): T | "" {
  const key = fold(header);
  if (!key) return "";
  for (const field of Object.keys(aliases) as T[]) {
    if (aliases[field].some((alias) => fold(alias) === key)) return field;
  }
  return "";
}

export const suggestClientField = (header: string) => suggestField(header, CLIENT_ALIASES);
export const suggestInvoiceField = (header: string) => suggestField(header, INVOICE_ALIASES);

function cleanText(value: unknown, max: number) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, max);
}

export function parseMoney(value: unknown): number | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const neg = /^\(.*\)$/.test(raw) || raw.startsWith("-");
  const n = Number(raw.replace(/[$,\s]/g, "").replace(/[()]/g, ""));
  if (!Number.isFinite(n)) return null;
  const cents = Math.round((neg ? -Math.abs(n) : n) * 100);
  if (Math.abs(cents) > 100_000_000) return null;
  return cents;
}

export function parseDate(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  let y: number;
  let m: number;
  let d: number;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(raw);
  if (iso) {
    y = Number(iso[1]);
    m = Number(iso[2]);
    d = Number(iso[3]);
  } else if (us) {
    m = Number(us[1]);
    d = Number(us[2]);
    y = Number(us[3]);
    if (y < 100) y += 2000;
  } else return null;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const isoDay = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const check = new Date(`${isoDay}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== isoDay) return null;
  return isoDay;
}

function emailOk(value: string) {
  return !value || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function clientKey(email: string, name: string, phone: string) {
  if (email) return `e:${email}`;
  return `n:${fold(name)}|${digits(phone)}`;
}

export function planClients(rows: Record<string, unknown>[], existing: ExistingClient[]): { rows: ClientPlanRow[]; counts: { ready: number; error: number; duplicate: number } } {
  const known = new Map<string, string>();
  for (const client of existing) {
    if (client.archived) continue;
    const email = cleanText(client.email, 254).toLowerCase();
    const name = cleanText(client.name, 120);
    const phone = cleanText(client.phone, 40);
    if (email) known.set(clientKey(email, name, phone), client.id);
    if (name) known.set(clientKey("", name, phone), client.id);
  }
  const seen = new Set<string>();
  const planned: ClientPlanRow[] = rows.map((row, index) => {
    const name = cleanText(row.name, 200);
    const email = cleanText(row.email, 300).toLowerCase();
    const phone = cleanText(row.phone, 80);
    const company = cleanText(row.company, 200);
    const notes = cleanText(row.notes, 1200);
    if (!name) return { index, status: "error", reason: "Name is missing." };
    if (name.length > 120) return { index, status: "error", reason: "Name can be up to 120 characters." };
    if (!emailOk(email)) return { index, status: "error", reason: "Email isn't valid." };
    if (email.length > 254) return { index, status: "error", reason: "Email can be up to 254 characters." };
    if (phone.length > 40) return { index, status: "error", reason: "Phone can be up to 40 characters." };
    if (company.length > 120) return { index, status: "error", reason: "Company can be up to 120 characters." };
    if (notes.length > 1000) return { index, status: "error", reason: "Notes can be up to 1,000 characters." };
    const key = clientKey(email, name, phone);
    const nameKey = clientKey("", name, phone);
    if (known.has(email ? key : nameKey) || seen.has(key) || (!email && seen.has(nameKey))) {
      return { index, status: "duplicate", reason: known.has(email ? key : nameKey) ? "This client is already on the list." : "This client is repeated in the file.", matchId: known.get(email ? key : nameKey) };
    }
    seen.add(key);
    if (!email) seen.add(nameKey);
    if (email) known.set(key, "new");
    known.set(nameKey, known.get(nameKey) ?? "new");
    return { index, status: "ready", reason: "", client: { name, email, phone, company, notes } };
  });
  return { rows: planned, counts: countsOf(planned) };
}

function countsOf(rows: { status: RowStatus }[]) {
  return {
    ready: rows.filter((row) => row.status === "ready").length,
    error: rows.filter((row) => row.status === "error").length,
    duplicate: rows.filter((row) => row.status === "duplicate").length,
  };
}

interface RawInvoice {
  index: number;
  clientName: string;
  clientEmail: string;
  clientPhone: string;
  externalNumber: string;
  issuedOn: string;
  dueOn: string;
  description: string;
  amount: number | null;
  paid: number | null;
  balance: number | null;
  notes: string;
  error: string;
}

function rawInvoice(row: Record<string, unknown>, index: number): RawInvoice {
  const amountRaw = String(row.amount ?? "").trim();
  const paidRaw = String(row.paid ?? "").trim();
  const balanceRaw = String(row.balance ?? "").trim();
  const item: RawInvoice = {
    index,
    clientName: cleanText(row.clientName, 120),
    clientEmail: cleanText(row.clientEmail, 254).toLowerCase(),
    clientPhone: cleanText(row.clientPhone, 40),
    externalNumber: cleanText(row.externalNumber, 40),
    issuedOn: parseDate(row.issuedOn) ?? "",
    dueOn: parseDate(row.dueOn) ?? "",
    description: cleanText(row.description, 200),
    amount: amountRaw ? parseMoney(row.amount) : null,
    paid: paidRaw ? parseMoney(row.paid) : 0,
    balance: balanceRaw ? parseMoney(row.balance) : null,
    notes: cleanText(row.notes, 1000),
    error: "",
  };
  if (!item.clientName) item.error = "Client name is missing.";
  else if (!emailOk(item.clientEmail)) item.error = "Client email isn't valid.";
  else if (String(row.issuedOn ?? "").trim() && !item.issuedOn) item.error = "Issue date isn't a real date.";
  else if (!String(row.issuedOn ?? "").trim()) item.error = "Issue date is missing.";
  else if (String(row.dueOn ?? "").trim() && !item.dueOn) item.error = "Due date isn't a real date.";
  else if (!String(row.dueOn ?? "").trim()) item.error = "Due date is missing.";
  else if (!amountRaw) item.error = "Amount is missing.";
  else if (item.amount == null || item.amount <= 0) item.error = "Amount must be more than zero.";
  else if (paidRaw && item.paid == null) item.error = "Amount already paid isn't a number.";
  else if ((item.paid ?? 0) < 0) item.error = "Amount already paid can't be negative.";
  else if (balanceRaw && item.balance == null) item.error = "Balance due isn't a number.";
  return item;
}

export function planInvoices(
  rows: Record<string, unknown>[],
  existingClients: ExistingClient[],
  existingNumbers: string[],
  createClients: boolean,
): { invoices: InvoicePlanRow[]; counts: { ready: number; error: number; duplicate: number }; totals: { invoices: number; outstandingCents: number } } {
  const byEmail = new Map<string, ExistingClient>();
  const byNamePhone = new Map<string, ExistingClient>();
  for (const client of existingClients) {
    if (client.archived) continue;
    const email = cleanText(client.email, 254).toLowerCase();
    if (email) byEmail.set(email, client);
    byNamePhone.set(`${fold(client.name)}|${digits(client.phone)}`, client);
  }
  const taken = new Set(existingNumbers.map((n) => fold(n)).filter(Boolean));
  const parsed = rows.map(rawInvoice);
  const groups = new Map<string, RawInvoice[]>();
  parsed.forEach((row, index) => {
    const key = row.externalNumber ? `n:${fold(row.externalNumber)}` : `row:${index}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  });
  const seenNumbers = new Set<string>();
  const invoices: InvoicePlanRow[] = [];
  for (const [key, group] of groups) {
    const bad = group.find((row) => row.error);
    const indexes = group.map((row) => row.index);
    const first = group[0];
    if (bad) {
      invoices.push({ key, status: "error", reason: bad.error, externalNumber: first.externalNumber, rows: indexes });
      continue;
    }
    const numberKey = fold(first.externalNumber);
    if (numberKey && (taken.has(numberKey) || seenNumbers.has(numberKey))) {
      invoices.push({
        key,
        status: "duplicate",
        externalNumber: first.externalNumber,
        reason: taken.has(numberKey) ? "This invoice number was already imported." : "This invoice number is repeated as a separate bill.",
        rows: indexes,
      });
      continue;
    }
    const mismatch = group.find(
      (row) =>
        fold(row.clientName) !== fold(first.clientName) ||
        row.clientEmail !== first.clientEmail ||
        digits(row.clientPhone) !== digits(first.clientPhone) ||
        row.issuedOn !== first.issuedOn ||
        row.dueOn !== first.dueOn ||
        (row.paid ?? 0) !== (first.paid ?? 0),
    );
    if (mismatch) {
      invoices.push({ key, status: "error", externalNumber: first.externalNumber, reason: "Rows for this invoice number don't agree on the client, dates, or amount paid.", rows: indexes });
      continue;
    }
    const lines = group.map((row) => ({ description: row.description || "Imported charge", amountCents: row.amount ?? 0 }));
    const total = lines.reduce((sum, line) => sum + line.amountCents, 0);
    const paid = first.paid ?? 0;
    if (paid > total) {
      invoices.push({ key, status: "error", externalNumber: first.externalNumber, reason: "Amount already paid is more than the invoice.", rows: indexes });
      continue;
    }
    const balance = total - paid;
    const stated = group.map((row) => row.balance).find((value) => value != null);
    if (stated != null && stated !== balance) {
      invoices.push({ key, status: "error", externalNumber: first.externalNumber, reason: "Balance due doesn't match the amount minus what's already paid.", rows: indexes });
      continue;
    }
    const match = first.clientEmail ? byEmail.get(first.clientEmail) : byNamePhone.get(`${fold(first.clientName)}|${digits(first.clientPhone)}`);
    if (!match && !createClients) {
      invoices.push({ key, status: "error", externalNumber: first.externalNumber, reason: "No matching client, and new clients are turned off.", rows: indexes });
      continue;
    }
    if (numberKey) seenNumbers.add(numberKey);
    const newClient = match
      ? null
      : { name: first.clientName, email: first.clientEmail, phone: first.clientPhone, company: "", notes: "" };
    invoices.push({
      key,
      status: "ready",
      externalNumber: first.externalNumber,
      reason: newClient ? "New client" : "",
      rows: indexes,
      invoice: {
        key,
        externalNumber: first.externalNumber,
        clientName: first.clientName,
        clientEmail: first.clientEmail,
        clientPhone: first.clientPhone,
        clientId: match?.id ?? null,
        newClient,
        issuedOn: first.issuedOn,
        dueOn: first.dueOn,
        notes: first.notes,
        lines,
        totalCents: total,
        paidCents: paid,
        balanceCents: balance,
      },
    });
  }
  const ready = invoices.filter((row) => row.status === "ready" && row.invoice);
  return {
    invoices,
    counts: countsOf(invoices),
    totals: {
      invoices: ready.length,
      outstandingCents: ready.reduce((sum, row) => sum + (row.invoice?.balanceCents ?? 0), 0),
    },
  };
}
