/**
 * Parses QuickBooks Online report exports, QuickBooks Desktop files, Google Sheets pastes,
 * and barn invoice spreadsheets. CSV, TSV, IIF, and a first-sheet Excel grid are read here.
 */

export type QbClient = { externalId: string; name: string; email: string; phone: string; parentName: string | null };
export type QbHorse = { externalId: string; name: string; ownerName: string | null };
export type QbInvoice = {
  externalId: string;
  number: string;
  clientName: string;
  horseName: string | null;
  issuedOn: string | null;
  dueOn: string | null;
  totalCents: number;
  balanceCents: number;
  status?: "open" | "paid";
  memo?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
};
export type QbItem = { externalId: string; name: string; rateCents: number | null };
export type QbPayment = { externalId: string; clientName: string; invoiceNumber: string | null; amountCents: number; paidOn: string | null };
export type QbSchedule = { externalId: string; name: string; dayOfMonth: number; amountCents: number; category: string };

export type QbReconciliation = {
  fileTotalCents: number | null;
  importTotalCents: number;
  skippedTotalCents: number;
  matches: boolean | null;
};

export type QbPreviewInvoice = {
  clientName: string;
  invoiceNumber: string;
  issueDate: string | null;
  dueDate: string | null;
  openBalanceCents: number;
  status: "open" | "paid";
};

export const PREVIEW_INVOICE_CAP = 100;

/** Column index or header name → canonical field, used by the frontend column mapper. */
export type QbColumnMapping = Record<string, string>;

export type QbCanonicalField =
  | "invoiceNumber"
  | "clientName"
  | "horseName"
  | "issuedOn"
  | "dueOn"
  | "periodStart"
  | "periodEnd"
  | "amount"
  | "openBalance"
  | "status"
  | "memo"
  | "email"
  | "phone"
  | "itemName"
  | "rate"
  | "parentName";

export type QbPreview = {
  clients: QbClient[];
  horses: QbHorse[];
  invoices: QbInvoice[];
  items: QbItem[];
  payments: QbPayment[];
  schedules: QbSchedule[];
  duplicates: string[];
  ambiguous: string[];
  skipped: string[];
  headers?: string[];
  mapping?: Record<string, string>;
  delimiter?: "," | "\t";
  reportName?: string | null;
  reconciliation?: QbReconciliation;
  previewInvoices?: QbPreviewInvoice[];
  fileTotalCents?: number | null;
  skippedTotalCents?: number;
};

type SheetRow = { cells: string[]; line: number };

const CANONICAL_FIELDS = new Set<string>([
  "invoiceNumber",
  "clientName",
  "horseName",
  "issuedOn",
  "dueOn",
  "periodStart",
  "periodEnd",
  "amount",
  "openBalance",
  "status",
  "memo",
  "email",
  "phone",
  "itemName",
  "rate",
  "parentName",
]);

const FIELD_ALIASES: Record<QbCanonicalField, string[]> = {
  invoiceNumber: ["invoicenumber", "invoiceno", "invoicenum", "invoice", "num", "number", "docnum", "no"],
  clientName: ["owner", "ownername", "client", "clientname", "customer", "customerfullname", "customername", "fullname", "name"],
  horseName: ["horse", "horsename", "job"],
  issuedOn: ["invoicedate", "date", "txndate", "issued", "issuedon"],
  dueOn: ["duedate", "due"],
  periodStart: ["serviceperiodstart", "periodstart", "servicestart", "startdate"],
  periodEnd: ["serviceperiodend", "periodend", "serviceend", "enddate"],
  amount: ["amount", "total", "invoiceamount", "originalamount"],
  openBalance: ["openbalance", "balance", "amountdue", "outstanding"],
  status: ["status", "invoicestatus"],
  memo: ["memo", "memodescription", "notes", "note", "description", "salesdescription"],
  email: ["email", "emails", "emailaddress", "mainemail"],
  phone: ["phone", "phonenumbers", "phonenumber", "mainphone", "mobile"],
  itemName: ["productservice", "productservicename", "product", "item", "itemname"],
  rate: ["salesprice", "salespricerate", "price", "rate"],
  parentName: ["parent", "subcustomer", "subitemof"],
};

const HEADER_TOKENS = new Set(Object.values(FIELD_ALIASES).flat().concat([
  "class", "tag", "payment", "received", "recurring", "schedule", "serviceperiod",
  "transactiontype", "txntype", "pastdue", "aging", "company", "billstreet", "billingaddress",
]));

function emptyPreview(): QbPreview {
  return { clients: [], horses: [], invoices: [], items: [], payments: [], schedules: [], duplicates: [], ambiguous: [], skipped: [] };
}

function foldHeader(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function normalizeImportName(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function parseMoney(value: string | undefined) {
  let raw = (value ?? "").trim();
  if (!raw) return null;
  let sign = 1;
  if (/^\(.*\)$/.test(raw)) {
    sign = -1;
    raw = raw.slice(1, -1).trim();
  }
  if (raw.startsWith("-") || raw.startsWith("−")) {
    sign = -1;
    raw = raw.slice(1).trim();
  }
  const n = Number(raw.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? sign * Math.round(n * 100) : null;
}

function cents(value: string) {
  return parseMoney(value) ?? 0;
}

function excelSerialToIso(serial: number) {
  if (!Number.isFinite(serial) || serial < 20000 || serial > 80000) return null;
  const utc = Date.UTC(1899, 11, 30) + Math.round(serial) * 86_400_000;
  return new Date(utc).toISOString().slice(0, 10);
}

export function isoDay(value: string | null | undefined) {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const isoTime = raw.match(/^(\d{4}-\d{2}-\d{2})[T ]/);
  if (isoTime) return isoTime[1];
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  if (/^\d+(\.\d+)?$/.test(raw)) return excelSerialToIso(Number(raw));
  return null;
}

export function detectDelimiter(raw: string): "," | "\t" {
  const sample = raw.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim()).slice(0, 12).join("\n");
  let tabs = 0;
  let commas = 0;
  let quoted = false;
  for (let i = 0; i < sample.length; i++) {
    const ch = sample[i];
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (ch === "\t") tabs += 1;
    if (ch === ",") commas += 1;
  }
  return tabs > 0 && tabs >= commas ? "\t" : ",";
}

/** RFC-4180 records, including quoted cells that contain the delimiter or a line break. */
export function parseDelimitedRecords(raw: string, delimiter: "," | "\t"): SheetRow[] {
  const text = raw.replace(/^\uFEFF/, "");
  const rows: SheetRow[] = [];
  let cells: string[] = [];
  let cur = "";
  let quoted = false;
  let line = 1;
  let rowStart = 1;
  const pushCell = () => {
    cells.push(cur.trim());
    cur = "";
  };
  const pushRow = () => {
    pushCell();
    if (cells.some((cell) => cell)) rows.push({ cells, line: rowStart });
    cells = [];
    rowStart = line;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          quoted = false;
        }
        continue;
      }
      if (ch === "\n") line += 1;
      if (ch === "\r") {
        if (text[i + 1] === "\n") i += 1;
        line += 1;
        cur += "\n";
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === delimiter) {
      pushCell();
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      line += 1;
      pushRow();
      continue;
    }
    cur += ch;
  }
  if (quoted) {
    cells.push(cur.trim());
    if (cells.some((cell) => cell)) rows.push({ cells, line: rowStart });
    return rows;
  }
  if (cur || cells.length) pushRow();
  return rows;
}

function headerScore(cells: string[]) {
  return cells.reduce((score, cell) => score + (HEADER_TOKENS.has(foldHeader(cell)) ? 1 : 0), 0);
}

function findHeaderIndex(rows: SheetRow[]) {
  const limit = Math.min(rows.length, 25);
  for (let i = 0; i < limit; i++) {
    if (headerScore(rows[i].cells) >= 2) return i;
  }
  for (let i = 0; i < limit; i++) {
    const folded = rows[i].cells.map(foldHeader);
    if (folded.some((cell) => FIELD_ALIASES.invoiceNumber.includes(cell)) && headerScore(rows[i].cells) >= 1) return i;
  }
  return 0;
}

function headerIndex(header: string[], names: string[]) {
  const folded = header.map(foldHeader);
  for (const name of names) {
    const at = folded.indexOf(name);
    if (at >= 0) return at;
  }
  return -1;
}

function canonicalField(value: string): QbCanonicalField | null {
  const folded = foldHeader(value);
  if (CANONICAL_FIELDS.has(value)) return value as QbCanonicalField;
  if (folded === "invoicenumber" || folded === "invoiceno") return "invoiceNumber";
  if (folded === "clientname" || folded === "customer" || folded === "owner") return "clientName";
  if (folded === "horsename" || folded === "horse") return "horseName";
  if (folded === "issuedon" || folded === "invoicedate") return "issuedOn";
  if (folded === "dueon" || folded === "duedate") return "dueOn";
  if (folded === "openbalance" || folded === "balance") return "openBalance";
  for (const [field, aliases] of Object.entries(FIELD_ALIASES) as [QbCanonicalField, string[]][]) {
    if (aliases.includes(folded) || foldHeader(field) === folded) return field;
  }
  return null;
}

function detectColumns(header: string[]) {
  const columns: Partial<Record<QbCanonicalField, number>> = {};
  for (const field of Object.keys(FIELD_ALIASES) as QbCanonicalField[]) {
    const at = headerIndex(header, FIELD_ALIASES[field]);
    if (at >= 0) columns[field] = at;
  }
  if (columns.periodStart == null || columns.periodEnd == null) {
    const periodAt = headerIndex(header, ["serviceperiod", "period"]);
    if (periodAt >= 0 && columns.periodStart == null) columns.periodStart = periodAt;
  }
  return columns;
}

function applyMapping(header: string[], mapping: QbColumnMapping | undefined, columns: Partial<Record<QbCanonicalField, number>>) {
  if (!mapping) return columns;
  const next = { ...columns };
  const folded = header.map(foldHeader);
  for (const [key, rawField] of Object.entries(mapping)) {
    const field = canonicalField(String(rawField));
    if (!field) continue;
    let index = -1;
    if (/^\d+$/.test(key.trim())) index = Number(key.trim());
    else {
      index = header.findIndex((cell) => cell === key);
      if (index < 0) index = folded.indexOf(foldHeader(key));
    }
    if (index >= 0 && index < header.length) next[field] = index;
  }
  return next;
}

function appliedMapping(header: string[], columns: Partial<Record<QbCanonicalField, number>>) {
  const mapping: Record<string, string> = {};
  for (const [field, index] of Object.entries(columns) as [QbCanonicalField, number][]) {
    mapping[field] = header[index] || String(index);
  }
  return mapping;
}

function cell(cols: string[], index: number | undefined) {
  return index == null || index < 0 ? "" : (cols[index] ?? "").trim();
}

function paidStatus(value: string) {
  return /^(paid|closed|paid in full|complete)$/i.test(value.trim());
}

function rememberClient(preview: QbPreview, name: string, email = "", phone = "") {
  const key = normalizeImportName(name);
  if (!key) return;
  if (preview.clients.some((client) => normalizeImportName(client.name) === key)) return;
  preview.clients.push({ externalId: `cust:${key}`, name: name.trim(), email, phone, parentName: null });
}

function rememberHorse(preview: QbPreview, name: string, ownerName: string | null) {
  const key = normalizeImportName(name);
  if (!key) return;
  if (preview.horses.some((horse) => normalizeImportName(horse.name) === key)) return;
  preview.horses.push({ externalId: `horse:${key}`, name: name.trim(), ownerName });
}

function skip(preview: QbPreview, line: number, reason: string) {
  preview.skipped.push(`Row ${line}: ${reason}`);
}

function parseServicePeriod(value: string): { start: string | null; end: string | null } {
  const raw = value.trim();
  if (!raw) return { start: null, end: null };
  const parts = raw.split(/\s*(?:-|–|to)\s*/i);
  if (parts.length >= 2) return { start: isoDay(parts[0]), end: isoDay(parts[1]) };
  const day = isoDay(raw);
  return { start: day, end: day };
}

export function categoryForItem(name: string) {
  const folded = name.toLowerCase();
  if (/\bboard/.test(folded)) return "board";
  if (/\btrain/.test(folded)) return "training";
  if (/\bvet/.test(folded)) return "vet";
  if (/\bfarrier|shoe/.test(folded)) return "farrier";
  return "other";
}

type GroupFrame = { name: string; parentName: string | null };

function unlabeledLeadCount(header: string[]) {
  let count = 0;
  while (count < header.length && !header[count]) count += 1;
  return count;
}

function rowText(cols: string[]) {
  return cols.filter(Boolean).join(" ").trim();
}

function firstFilled(cols: string[]) {
  return cols.find((value) => value.trim())?.trim() ?? "";
}

function isFooterRow(cols: string[]) {
  const text = rowText(cols);
  if (!text) return false;
  if (/\b(accrual|cash) basis\b/i.test(text)) return true;
  if (/\b(gmt|utc|pst|pdt|mst|mdt|cst|cdt|est|edt)\b/i.test(text) && /\d{1,2}:\d{2}/.test(text)) return true;
  if (/^(monday|tuesday|wednesday|thursday|friday|saturday|sunday),/i.test(text)) return true;
  return false;
}

function isGrandTotalLabel(value: string) {
  return /^total$/i.test(value.trim());
}

function isSubtotalLabel(value: string) {
  return /^total (for|of)\b/i.test(value.trim());
}

function isAgingBucket(value: string) {
  const folded = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (!folded) return false;
  if (folded === "current") return true;
  return (
    /^\d+\s*[-–]\s*\d+(\s+days?( past due)?)?$/.test(folded) ||
    /^\d+\s+or more days?( past due)?$/.test(folded) ||
    /^\d+\+\s*(days?( past due)?)?$/.test(folded) ||
    /^\d+\s+and over$/.test(folded) ||
    /days past due$/.test(folded)
  );
}

function moneyFromRow(cols: string[], columns: Partial<Record<QbCanonicalField, number>>) {
  const balance = parseMoney(cell(cols, columns.openBalance));
  if (balance != null) return balance;
  const amount = parseMoney(cell(cols, columns.amount));
  if (amount != null) return amount;
  for (let i = cols.length - 1; i >= 0; i--) {
    const value = parseMoney(cols[i]);
    if (value != null) return value;
  }
  return null;
}

function splitClientHorse(raw: string) {
  const value = raw.trim();
  if (!value.includes(":")) return { clientName: value, horseName: "" };
  const [clientName, ...rest] = value.split(":");
  return { clientName: clientName.trim(), horseName: rest.join(":").trim() };
}

function groupNameFromRow(cols: string[], columns: Partial<Record<QbCanonicalField, number>>, unlabeledLead: number) {
  if (columns.clientName != null) {
    const named = cell(cols, columns.clientName);
    if (named) return named;
  }
  for (let i = Math.max(unlabeledLead, 1) - 1; i >= 0; i--) {
    if (cols[i]?.trim()) return cols[i].trim();
  }
  return firstFilled(cols);
}

function labeledCellsEmpty(cols: string[], header: string[], unlabeledLead: number) {
  for (let i = unlabeledLead; i < Math.max(cols.length, header.length); i++) {
    if ((cols[i] ?? "").trim()) return false;
  }
  return true;
}

function transactionTypeOf(cols: string[], typeAt: number) {
  return typeAt >= 0 ? cell(cols, typeAt) : "";
}

function classifyTxn(typeRaw: string): "invoice" | "credit" | "payment" | "receipt" | "journal" | "other" | "unknown" {
  const folded = foldHeader(typeRaw);
  if (!folded) return "unknown";
  if (folded === "invoice" || folded === "statementcharge" || folded === "statement") return "invoice";
  if (folded.includes("credit")) return "credit";
  if (folded.includes("payment")) return "payment";
  if (folded.includes("salesreceipt") || folded === "receipt") return "receipt";
  if (folded.includes("journal")) return "journal";
  return "other";
}

function currentGroupClient(stack: GroupFrame[]) {
  if (!stack.length) return { clientName: "", horseName: "" };
  const root = stack[0]!;
  const leaf = stack[stack.length - 1]!;
  const rootSplit = splitClientHorse(root.name);
  if (stack.length === 1) return { clientName: rootSplit.clientName, horseName: rootSplit.horseName };
  const leafSplit = splitClientHorse(leaf.name);
  return {
    clientName: rootSplit.clientName || leafSplit.clientName,
    horseName: leafSplit.horseName || leafSplit.clientName,
  };
}

function popGroup(stack: GroupFrame[], label: string) {
  const wanted = label.replace(/^total (for|of)\s+/i, "").trim();
  if (!wanted) {
    stack.pop();
    return;
  }
  const at = [...stack].reverse().findIndex((frame) => normalizeImportName(frame.name) === normalizeImportName(wanted) || normalizeImportName(splitClientHorse(frame.name).horseName) === normalizeImportName(wanted) || normalizeImportName(splitClientHorse(frame.name).clientName) === normalizeImportName(wanted));
  if (at < 0) {
    stack.pop();
    return;
  }
  stack.splice(stack.length - 1 - at);
}

function addSkippedTotal(preview: QbPreview, centsValue: number | null) {
  if (centsValue == null) return;
  preview.skippedTotalCents = (preview.skippedTotalCents ?? 0) + centsValue;
}

function detectReportName(records: SheetRow[], headerAt: number) {
  const titles = records.slice(0, headerAt).map((row) => rowText(row.cells)).join(" ").toLowerCase();
  if (/open invoices?/.test(titles)) return "Open Invoices";
  if (/a\/r aging detail|ar aging detail|accounts receivable aging detail/.test(titles)) return "A/R Aging Detail";
  if (/invoice list/.test(titles)) return "Invoice List";
  if (/customer contact list/.test(titles)) return "Customer Contact List";
  if (/product\/service list|products? and services/.test(titles)) return "Product/Service List";
  return null;
}

function parseInvoiceRows(
  preview: QbPreview,
  rows: SheetRow[],
  header: string[],
  columns: Partial<Record<QbCanonicalField, number>>,
  classAt: number,
  parentAt: number,
  typeAt: number,
) {
  const seenNumbers = new Set<string>();
  const unlabeledLead = unlabeledLeadCount(header);
  const stack: GroupFrame[] = [];
  let sawTxnInGroup = false;

  for (const row of rows) {
    const cols = row.cells;
    if (!cols.some((value) => value)) continue;
    if (isFooterRow(cols)) continue;

    const label = firstFilled(cols);
    if (isGrandTotalLabel(label) || cols.some((value) => isGrandTotalLabel(value))) {
      const total = moneyFromRow(cols, columns);
      if (total != null) preview.fileTotalCents = total;
      continue;
    }
    if (isSubtotalLabel(label) || cols.some((value) => isSubtotalLabel(value))) {
      popGroup(stack, label.startsWith("Total") || label.startsWith("total") ? label : cols.find((value) => isSubtotalLabel(value)) || label);
      sawTxnInGroup = false;
      continue;
    }

    const dateRaw = cell(cols, columns.issuedOn);
    const number = columns.invoiceNumber != null ? cell(cols, columns.invoiceNumber) : "";
    const typeRaw = transactionTypeOf(cols, typeAt);
    const amountRaw = cell(cols, columns.amount);
    const balanceRaw = cell(cols, columns.openBalance);
    const hasTxnBits = !!(isoDay(dateRaw) || number || typeRaw || amountRaw || balanceRaw);
    const groupName = groupNameFromRow(cols, columns, unlabeledLead);

    if (!hasTxnBits && groupName && (labeledCellsEmpty(cols, header, unlabeledLead) || isAgingBucket(groupName) || (!number && !typeRaw && !dateRaw))) {
      if (isAgingBucket(groupName) || isAgingBucket(label)) continue;
      const split = splitClientHorse(groupName);
      if (split.horseName) {
        stack.splice(0, stack.length, { name: split.clientName, parentName: null }, { name: split.horseName, parentName: split.clientName });
      } else if (stack.length && !sawTxnInGroup) {
        stack.push({ name: groupName, parentName: stack[0]?.name ?? null });
      } else {
        stack.splice(0, stack.length, { name: groupName, parentName: null });
      }
      sawTxnInGroup = false;
      if (split.horseName) {
        rememberClient(preview, split.clientName);
        rememberHorse(preview, split.horseName, split.clientName);
      } else if (stack.length >= 2) {
        rememberHorse(preview, groupName, stack[0]!.name);
      } else {
        rememberClient(preview, groupName);
      }
      continue;
    }

    const kind = classifyTxn(typeRaw);
    const grouped = currentGroupClient(stack);
    const rawClient =
      (columns.clientName != null ? cell(cols, columns.clientName) : "") ||
      grouped.clientName ||
      (columns.clientName == null && unlabeledLead === 0 ? (cols[0] || "") : "");
    const split = splitClientHorse(rawClient);
    const clientName = split.clientName;
    const horseName =
      cell(cols, columns.horseName) ||
      (parentAt >= 0 ? cols[parentAt] : "") ||
      (classAt >= 0 ? cols[classAt] : "") ||
      split.horseName ||
      grouped.horseName;

    if (kind === "credit" || kind === "payment" || kind === "receipt" || kind === "journal" || kind === "other") {
      const noun = kind === "credit" ? "credit memo" : kind === "payment" ? "payment" : kind === "receipt" ? "sales receipt" : kind === "journal" ? "journal entry" : typeRaw || "non-invoice row";
      const who = clientName || "an unnamed customer";
      const ref = number ? ` ${number}` : "";
      skip(preview, row.line, `${noun}${ref} for ${who} was left out of the invoice import.`);
      addSkippedTotal(preview, moneyFromRow(cols, columns));
      sawTxnInGroup = true;
      continue;
    }

    if (!clientName) {
      skip(preview, row.line, "the owner or client name is missing.");
      addSkippedTotal(preview, moneyFromRow(cols, columns));
      continue;
    }
    if (!number) {
      skip(preview, row.line, "the invoice number is missing.");
      addSkippedTotal(preview, moneyFromRow(cols, columns));
      continue;
    }
    const numberKey = number.trim().toLowerCase();
    if (seenNumbers.has(numberKey)) {
      preview.duplicates.push(number);
      addSkippedTotal(preview, moneyFromRow(cols, columns));
      continue;
    }
    const amount = parseMoney(amountRaw);
    const openBalance = parseMoney(balanceRaw);
    const statusRaw = cell(cols, columns.status);
    if (amountRaw && amount == null) {
      skip(preview, row.line, "the amount could not be read.");
      continue;
    }
    if (balanceRaw && openBalance == null) {
      skip(preview, row.line, "the open balance could not be read.");
      continue;
    }
    if (amount == null && openBalance == null && !paidStatus(statusRaw)) {
      skip(preview, row.line, "the amount or open balance is missing.");
      continue;
    }
    const totalCents = amount ?? openBalance ?? 0;
    let balanceCents = openBalance ?? amount ?? 0;
    const paid = paidStatus(statusRaw) || (openBalance === 0 && (amount != null || statusRaw !== ""));
    if (paid) balanceCents = 0;
    const periodCell = columns.periodStart != null && columns.periodStart === columns.periodEnd ? cell(cols, columns.periodStart) : "";
    const period = periodCell ? parseServicePeriod(periodCell) : { start: isoDay(cell(cols, columns.periodStart)), end: isoDay(cell(cols, columns.periodEnd)) };
    seenNumbers.add(numberKey);
    rememberClient(preview, clientName);
    if (horseName) rememberHorse(preview, horseName, clientName);
    preview.invoices.push({
      externalId: `inv:${number}`,
      number,
      clientName,
      horseName: horseName || null,
      issuedOn: isoDay(dateRaw),
      dueOn: isoDay(cell(cols, columns.dueOn)),
      totalCents,
      balanceCents,
      status: paid || balanceCents === 0 ? "paid" : "open",
      memo: cell(cols, columns.memo) || null,
      periodStart: period.start,
      periodEnd: period.end,
    });
    sawTxnInGroup = true;
  }
}

function skipNoiseRow(cols: string[]) {
  const label = firstFilled(cols);
  return !cols.some((value) => value) || isFooterRow(cols) || isGrandTotalLabel(label) || isSubtotalLabel(label) || isAgingBucket(label);
}

function captureGrandTotal(preview: QbPreview, cols: string[], columns: Partial<Record<QbCanonicalField, number>>) {
  const label = firstFilled(cols);
  if (!isGrandTotalLabel(label) && !cols.some((value) => isGrandTotalLabel(value))) return false;
  const total = moneyFromRow(cols, columns);
  if (total != null) preview.fileTotalCents = total;
  return true;
}

function parseQuickbooksRows(records: SheetRow[], mapping: QbColumnMapping | undefined, delimiter?: "," | "\t"): QbPreview {
  const preview = emptyPreview();
  if (!records.length) return enrichPreview(preview);
  const headerAt = findHeaderIndex(records);
  const header = records[headerAt].cells;
  const data = records.slice(headerAt + 1);
  const columns = applyMapping(header, mapping, detectColumns(header));
  preview.headers = header;
  preview.mapping = appliedMapping(header, columns);
  preview.reportName = detectReportName(records, headerAt);
  if (delimiter) preview.delimiter = delimiter;

  const nameAt = columns.clientName ?? -1;
  const emailAt = columns.email ?? -1;
  const phoneAt = columns.phone ?? -1;
  const parentAt = columns.parentName ?? headerIndex(header, ["parent", "job", "subcustomer"]);
  const classAt = headerIndex(header, ["class", "tag"]);
  const invoiceAt = columns.invoiceNumber ?? -1;
  const amountAt = columns.openBalance ?? columns.amount ?? -1;
  const dueAt = columns.dueOn ?? -1;
  const dateAt = columns.issuedOn ?? -1;
  const itemAt = columns.itemName ?? -1;
  const rateAt = columns.rate ?? -1;
  const typeAt = headerIndex(header, ["transactiontype", "txntype"]);
  const title = (preview.reportName || "").toLowerCase();
  const looksLikeItem = itemAt >= 0 || header.some((value) => /^(item|product\/service|product\/service name)$/i.test(value.trim())) || title.includes("product");
  const looksLikePayment = header.some((value) => /payment|received/i.test(value));
  const looksLikeSchedule = header.some((value) => /recurring|memoriz|schedule/i.test(value));
  const looksLikeContactList = title.includes("customer contact") || (columns.clientName != null && (columns.email != null || columns.phone != null) && invoiceAt < 0 && typeAt < 0);
  const looksLikeInvoice =
    !looksLikeContactList &&
    (invoiceAt >= 0 ||
      typeAt >= 0 ||
      header.some((value) => /invoice|aging/i.test(value)) ||
      title.includes("invoice") ||
      title.includes("aging") ||
      (columns.clientName != null && (columns.amount != null || columns.openBalance != null) && (columns.issuedOn != null || columns.dueOn != null)));

  const seen = new Set<string>();
  if (looksLikeInvoice && !looksLikeSchedule && !looksLikeItem && !looksLikePayment) {
    parseInvoiceRows(preview, data, header, columns, classAt, parentAt, typeAt);
    return enrichPreview(preview);
  }

  for (const row of data) {
    const cols = row.cells;
    if (captureGrandTotal(preview, cols, columns) || skipNoiseRow(cols)) continue;
    if (looksLikeSchedule) {
      const name = cols[itemAt >= 0 ? itemAt : nameAt >= 0 ? nameAt : 0] || "";
      const amount = cents(cols[amountAt >= 0 ? amountAt : rateAt >= 0 ? rateAt : cols.length - 1] || "");
      if (!name || amount <= 0) {
        skip(preview, row.line, "the recurring charge name or amount could not be read.");
        continue;
      }
      preview.schedules.push({
        externalId: `sched:${name.toLowerCase()}`,
        name,
        dayOfMonth: 1,
        amountCents: amount,
        category: categoryForItem(name),
      });
      continue;
    }
    if (looksLikeItem) {
      const name = cols[itemAt >= 0 ? itemAt : 0] || "";
      if (!name) {
        skip(preview, row.line, "the item name is missing.");
        continue;
      }
      if (isSubtotalLabel(name) || isGrandTotalLabel(name)) continue;
      preview.items.push({ externalId: `item:${name.toLowerCase()}`, name, rateCents: rateAt >= 0 ? parseMoney(cols[rateAt] || "") : null });
      continue;
    }
    if (looksLikePayment) {
      const clientName = cols[nameAt >= 0 ? nameAt : 0] || "";
      const amount = cents(cols[amountAt >= 0 ? amountAt : cols.length - 1] || "");
      if (!clientName || amount <= 0) {
        skip(preview, row.line, "the payment client or amount could not be read.");
        continue;
      }
      preview.payments.push({
        externalId: `pay:${clientName.toLowerCase()}:${isoDay(dateAt >= 0 ? cols[dateAt] : "") || preview.payments.length}:${amount}`,
        clientName,
        invoiceNumber: invoiceAt >= 0 ? cols[invoiceAt] || null : null,
        amountCents: amount,
        paidOn: dateAt >= 0 ? isoDay(cols[dateAt]) : null,
      });
      continue;
    }
    const rawName = cols[nameAt >= 0 ? nameAt : 0] || "";
    if (!rawName) {
      skip(preview, row.line, "the client name is missing.");
      continue;
    }
    const split = splitClientHorse(rawName);
    const name = split.clientName || rawName;
    const parent = parentAt >= 0 ? cols[parentAt] || "" : "";
    const klass = classAt >= 0 ? cols[classAt] || "" : "";
    if (split.horseName) {
      rememberHorse(preview, split.horseName, split.clientName);
      rememberClient(preview, split.clientName, emailAt >= 0 ? cols[emailAt] || "" : "", phoneAt >= 0 ? cols[phoneAt] || "" : "");
      continue;
    }
    if (parent) {
      rememberHorse(preview, name, parent);
      rememberClient(preview, parent);
      continue;
    }
    if (klass && klass.toLowerCase() !== name.toLowerCase()) {
      rememberHorse(preview, klass, name);
    }
    const key = normalizeImportName(name);
    if (seen.has(key)) preview.duplicates.push(name);
    seen.add(key);
    preview.clients.push({
      externalId: `cust:${key}`,
      name,
      email: emailAt >= 0 ? cols[emailAt] || "" : "",
      phone: phoneAt >= 0 ? cols[phoneAt] || "" : "",
      parentName: null,
    });
  }
  void dueAt;
  return enrichPreview(preview);
}

export function parseQuickbooksGrid(rows: string[][], mapping?: QbColumnMapping): QbPreview {
  return parseQuickbooksRows(
    rows.map((row, index) => ({ cells: row.map((cell) => String(cell ?? "").trim()), line: index + 1 })).filter((row) => row.cells.some((cell) => cell)),
    mapping,
  );
}

export function parseQuickbooksCsv(raw: string, mapping?: QbColumnMapping): QbPreview {
  const delimiter = detectDelimiter(raw);
  return parseQuickbooksRows(parseDelimitedRecords(raw, delimiter), mapping, delimiter);
}

function iifIndex(header: string[] | null, name: string, fallback: number) {
  if (!header) return fallback;
  const at = header.findIndex((col) => col.replace(/^!/, "").toUpperCase() === name);
  return at >= 0 ? at : fallback;
}

export function parseQuickbooksIif(raw: string) {
  const preview = emptyPreview();
  let trnsHeader: string[] | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const cols = line.split("\t");
    if (cols[0] === "!TRNS") {
      trnsHeader = cols;
      continue;
    }
    if (cols[0] === "TRNS") {
      const type = (cols[iifIndex(trnsHeader, "TRNSTYPE", 2)] || "").trim().toUpperCase();
      const name = (cols[iifIndex(trnsHeader, "NAME", 5)] || "").trim();
      const amount = Math.abs(cents(cols[iifIndex(trnsHeader, "AMOUNT", 6)] || ""));
      const number = (cols[iifIndex(trnsHeader, "DOCNUM", 7)] || "").trim();
      const date = isoDay(cols[iifIndex(trnsHeader, "DATE", 3)] || "");
      const id = (cols[iifIndex(trnsHeader, "TRNSID", 1)] || number || `${type}:${preview.invoices.length + preview.payments.length}`).trim();
      if (type === "INVOICE") {
        if (!name || amount <= 0) {
          preview.skipped.push(`invoice:${id || "missing"}`);
          continue;
        }
        preview.invoices.push({
          externalId: `inv:${id}`,
          number: number || id,
          clientName: name.includes(":") ? name.split(":")[0] : name,
          horseName: name.includes(":") ? name.split(":")[1] : null,
          issuedOn: date,
          dueOn: date,
          totalCents: amount,
          balanceCents: amount,
        });
      } else if (type === "PAYMENT") {
        if (!name || amount <= 0) {
          preview.skipped.push(`payment:${id || "missing"}`);
          continue;
        }
        preview.payments.push({
          externalId: `pay:${id}`,
          clientName: name.includes(":") ? name.split(":")[0] : name,
          invoiceNumber: number || null,
          amountCents: amount,
          paidOn: date,
        });
      } else if (type) {
        preview.skipped.push(`trns:${type}:${id}`);
      }
      continue;
    }
    if (cols[0] === "SPL" || cols[0] === "!SPL" || cols[0] === "ENDTRNS" || cols[0] === "!ENDTRNS") continue;
    if (cols[0] === "CUST") {
      const name = (cols[1] || "").trim();
      if (!name) continue;
      if (name.includes(":")) {
        const [owner, horse] = name.split(":");
        preview.horses.push({ externalId: `horse:${horse.toLowerCase()}`, name: horse, ownerName: owner });
        preview.clients.push({ externalId: `cust:${owner.toLowerCase()}`, name: owner, email: cols[5] || "", phone: cols[4] || "", parentName: null });
      } else {
        preview.clients.push({ externalId: `cust:${name.toLowerCase()}`, name, email: cols[5] || "", phone: cols[4] || "", parentName: null });
      }
    }
    if (cols[0] === "INVITEM") {
      const name = (cols[1] || "").trim();
      if (!name) continue;
      preview.items.push({ externalId: `item:${name.toLowerCase()}`, name, rateCents: cols[6] ? cents(cols[6]) : null });
    }
  }
  return enrichPreview(preview);
}

export function previewCreatesSomething(preview: QbPreview) {
  return (
    (preview.clients?.length ?? 0) +
      (preview.horses?.length ?? 0) +
      (preview.invoices?.length ?? 0) +
      (preview.items?.length ?? 0) +
      (preview.payments?.length ?? 0) +
      (preview.schedules?.length ?? 0) >
    0
  );
}

export function enrichPreview(preview: QbPreview): QbPreview {
  const importTotalCents = (preview.invoices ?? []).reduce((sum, invoice) => sum + invoice.balanceCents, 0);
  const skippedTotalCents = preview.skippedTotalCents ?? 0;
  const fileTotalCents = preview.fileTotalCents ?? preview.reconciliation?.fileTotalCents ?? null;
  preview.previewInvoices = (preview.invoices ?? []).slice(0, PREVIEW_INVOICE_CAP).map((invoice) => ({
    clientName: invoice.clientName,
    invoiceNumber: invoice.number,
    issueDate: invoice.issuedOn,
    dueDate: invoice.dueOn,
    openBalanceCents: invoice.balanceCents,
    status: invoice.status === "paid" || invoice.balanceCents === 0 ? "paid" : "open",
  }));
  preview.reconciliation = {
    fileTotalCents,
    importTotalCents,
    skippedTotalCents,
    matches: fileTotalCents == null ? null : fileTotalCents === importTotalCents || fileTotalCents === importTotalCents + skippedTotalCents,
  };
  return preview;
}

export function previewSummary(preview: QbPreview) {
  const outstanding = preview.invoices.reduce((sum, invoice) => sum + invoice.balanceCents, 0);
  const dollars = (outstanding / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  const skipped = preview.skipped.length ? ` ${preview.skipped.length} unsupported rows were kept in the skipped list.` : "";
  const duplicates = preview.duplicates.length ? ` ${preview.duplicates.length} duplicate invoice numbers were left out of the open balance.` : "";
  return `I found ${preview.clients.length} clients, ${preview.horses.length} horses, ${dollars} outstanding across ${preview.invoices.length} invoices.${skipped}${duplicates}`;
}

export const STAYBLZ_INVOICE_TEMPLATE_CSV = [
  "Invoice #,Owner,Horse,Invoice Date,Due Date,Service Period Start,Service Period End,Amount,Open Balance,Status,Memo",
  "SB-1001,Ada Archer,Golden Gate,2026-11-01,2026-11-15,2026-11-01,2026-11-30,500.00,500.00,Open,November board",
].join("\n") + "\n";
